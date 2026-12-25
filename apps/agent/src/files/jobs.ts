import { FILE_LIMITS } from "@talorys/shared";
import { type Database, newId } from "../db/database";
import type { SettingsService } from "../services/settings";
import type { FileRepository } from "../db/repositories/files";
import type { FileLinkRepository } from "../db/repositories/file-links";
import type { FileJobRepository } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";
import type { FileStorage } from "./storage";
import type { DocumentProcessor } from "./processing";
import type { FileUploadService } from "./uploads";
import type { FileBackupService } from "./backup";

export interface FileJobScheduler {
  schedule(at: Date): Promise<string>;
  cancel(id: string): Promise<void>;
  exists(id: string): Promise<boolean>;
}

const FILE_JOB_SCHEDULE_KEY = "files.job_dispatcher_schedule";
const FILE_RECONCILE_INTERVAL_MS = 24 * 60 * 60_000;
const MIN_DELAY_MS = 250;
const STORAGE_UNAVAILABLE_BACKOFF_MS = 60_000;

interface StoredSchedule {
  id: string | null;
  at: number;
  generation: number;
  needsRepair?: boolean;
}

/**
 * Coalesced Agents SDK schedule coordinator for file jobs, cleanup retries,
 * running job lease expirations, upload/restore expirations, export pins, and periodic maintenance.
 * Never touches Durable Object `setAlarm()` / `deleteAlarm()` directly.
 */
export class FileJobSchedule {
  private chain: Promise<void> = Promise.resolve();
  private readonly nowMs: () => number;

  constructor(
    private readonly settings: SettingsService,
    private readonly scheduler: FileJobScheduler,
    private readonly jobs: FileJobRepository,
    private readonly getPeriodicDeadlineMs?: () => number | null,
    nowMs: () => number = () => Date.now(),
  ) {
    this.nowMs = nowMs;
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(op, op);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Ensures a schedule is armed at or before `at`.
   * Later deadlines NEVER replace an earlier alive schedule.
   */
  ensureScheduled(at = new Date(this.nowMs() + 400)): Promise<string | null> {
    return this.enqueue(() => this.arm(at.getTime(), { replaceEarlier: false }));
  }

  private async arm(at: number, opts: { replaceEarlier: boolean }): Promise<string | null> {
    const nowTime = this.nowMs();
    const target = Math.max(nowTime + MIN_DELAY_MS, at);
    const stored = this.settings.getJson<StoredSchedule>(FILE_JOB_SCHEDULE_KEY);
    const alive = stored?.id ? await this.scheduler.exists(stored.id).catch(() => false) : false;

    if (alive && stored?.id && !stored.needsRepair) {
      if (!opts.replaceEarlier && stored.at <= target + 250) {
        return stored.id;
      }
      if (opts.replaceEarlier && Math.abs(stored.at - target) <= 1000) {
        return stored.id;
      }
    }

    const nextGen = (stored?.generation ?? 0) + 1;
    try {
      const id = await this.scheduler.schedule(new Date(target));
      this.settings.setJson(FILE_JOB_SCHEDULE_KEY, {
        id,
        at: target,
        generation: nextGen,
        needsRepair: false,
      } satisfies StoredSchedule);
      if (alive && stored?.id && stored.id !== id) {
        await this.scheduler.cancel(stored.id).catch(() => undefined);
      }
      return id;
    } catch {
      // Persist durable repair intent so startup/subsequent reconcile repairs the missed schedule.
      this.settings.setJson(FILE_JOB_SCHEDULE_KEY, {
        id: alive ? (stored?.id ?? null) : null,
        at: target,
        generation: nextGen,
        needsRepair: true,
      } satisfies StoredSchedule);
      return null;
    }
  }

  /**
   * Computes the authoritative next wake-up across ALL queues, future cleanup retries,
   * running job lease expirations, active upload/restore expirations, export pins, and
   * periodic maintenance — replacing obsolete/later schedules and preventing busy loops.
   */
  reconcile(opts: { firedScheduleId?: string; keepPeriodic?: boolean; storageUnavailable?: boolean } = {}): Promise<boolean> {
    return this.enqueue(async () => {
      const stored = this.settings.getJson<StoredSchedule>(FILE_JOB_SCHEDULE_KEY);
      if (stored?.id && opts.firedScheduleId === stored.id) {
        this.settings.delete(FILE_JOB_SCHEDULE_KEY);
      }

      const nowTime = this.nowMs();
      const workIso = this.jobs.nextWorkDeadline();
      const workMs = workIso ? Date.parse(workIso) : null;
      const periodicMs = opts.keepPeriodic
        ? (this.getPeriodicDeadlineMs?.() ?? nowTime + FILE_RECONCILE_INTERVAL_MS)
        : null;

      let desiredMs: number | null = null;
      if (workMs !== null && Number.isFinite(workMs)) {
        desiredMs = workMs;
      }
      if (periodicMs !== null && Number.isFinite(periodicMs)) {
        desiredMs = desiredMs === null ? periodicMs : Math.min(desiredMs, periodicMs);
      }

      if (desiredMs !== null) {
        if (opts.storageUnavailable && desiredMs < nowTime + STORAGE_UNAVAILABLE_BACKOFF_MS) {
          desiredMs = nowTime + STORAGE_UNAVAILABLE_BACKOFF_MS;
        }
        const armedId = await this.arm(desiredMs, { replaceEarlier: true });
        return armedId !== null;
      }

      if (stored?.id && stored.id !== opts.firedScheduleId) {
        await this.scheduler.cancel(stored.id).catch(() => undefined);
        this.settings.delete(FILE_JOB_SCHEDULE_KEY);
      } else if (stored?.needsRepair) {
        this.settings.delete(FILE_JOB_SCHEDULE_KEY);
      }
      return false;
    });
  }
}

export interface FileJobsDeps {
  db: Database;
  settings: SettingsService;
  files: FileRepository;
  links: FileLinkRepository;
  jobs: FileJobRepository;
  quota: FileQuotaService;
  processor: DocumentProcessor;
  uploads: FileUploadService;
  getBackup?: () => FileBackupService | null;
  activity: ActivityLog;
  getStorage: () => FileStorage | null;
  scheduler: FileJobScheduler;
  background?: (work: Promise<unknown>) => void;
  nowMs?: () => number;
}

/**
 * Durable background worker for file extraction, bounded purge cleanup, orphan reclamation,
 * trash expiration, stale upload/restore expiration, and two-directional cursor-based reconciliation.
 */
export class FileJobsService {
  readonly schedule: FileJobSchedule;
  private readonly nowMs: () => number;

  constructor(private readonly deps: FileJobsDeps) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.schedule = new FileJobSchedule(
      deps.settings,
      deps.scheduler,
      deps.jobs,
      () => this.nextPeriodicDeadlineMs(),
      this.nowMs,
    );
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private trackBackground(work: Promise<unknown>): void {
    const safe = work.catch(() => undefined);
    this.deps.background?.(safe);
  }

  /** Requests an immediate wake-up, registering the schedule promise with the Durable Object lifetime. */
  wakeSoon(): void {
    this.trackBackground(this.schedule.ensureScheduled(new Date(this.nowMs() + 300)));
  }

  /** Schedules wake-up for a specific future deadline (e.g. upload reservation, restore lease, or export pin expiry). */
  scheduleDeadline(atIso?: string | null): void {
    if (atIso) {
      const ms = Date.parse(atIso);
      if (Number.isFinite(ms)) {
        this.trackBackground(this.schedule.ensureScheduled(new Date(ms)));
        return;
      }
    }
    const next = this.deps.jobs.nextWorkDeadline();
    if (next) {
      this.trackBackground(this.schedule.ensureScheduled(new Date(Date.parse(next))));
    }
  }

  private nextPeriodicDeadlineMs(): number {
    const nowTime = this.nowMs();
    const ledger = this.deps.quota.ledger();
    const lastRec = ledger.last_reconcile_at ? Date.parse(ledger.last_reconcile_at) : 0;
    const nextReconcile = lastRec > 0 ? lastRec + FILE_RECONCILE_INTERVAL_MS : nowTime + FILE_RECONCILE_INTERVAL_MS;
    const oldestTrash = this.deps.files.oldestUnpinnedTrash(new Date(nowTime).toISOString());
    if (oldestTrash) {
      const trashExpireMs = Date.parse(oldestTrash) + FILE_LIMITS.trashRetentionDays * 86_400_000;
      if (Number.isFinite(trashExpireMs)) {
        return Math.min(nextReconcile, trashExpireMs);
      }
    }
    return nextReconcile;
  }

  /**
   * Called in `TalorysAgent.onStart()` to recover interrupted claims, abandoned staging artifacts,
   * expired uploads/restores/pins, and repair any missing schedule.
   */
  async reconcileOnStart(): Promise<{ recovered: number }> {
    const atIso = this.nowIso();
    const recovered = this.deps.jobs.recoverExpiredLeases(atIso);
    this.deps.processor.recoverAbandonedStaging();
    this.deps.jobs.expireExportPins(atIso);
    this.deps.uploads.expireStale(atIso);
    this.deps.getBackup?.()?.expireStaleRestoreAttempts(atIso);
    this.deps.getBackup?.()?.expireStaleBackupSessions(atIso);

    const hasWork = this.hasRemainingWork();
    const configured = !!this.deps.getStorage();
    if (configured || hasWork) {
      await this.schedule.reconcile({
        keepPeriodic: configured,
        storageUnavailable: !configured && hasWork,
      });
    }
    return { recovered };
  }

  private hasRemainingWork(): boolean {
    return this.deps.jobs.nextWorkDeadline() !== null;
  }

  /** Runs one bounded batch of due file jobs, cleanup deletes, expired transfer sweeps, and periodic maintenance. */
  async processBatch(opts: { firedScheduleId?: string; maxJobs?: number; maxDeletes?: number } = {}): Promise<{
    processedJobs: number;
    cleanedObjects: number;
  }> {
    const atIso = this.nowIso();
    const leaseOwner = `worker-${newId().slice(0, 8)}`;

    // 1. Recover expired leases, abandoned staging artifacts, and expired pins/uploads/restores.
    this.deps.jobs.recoverExpiredLeases(atIso);
    this.deps.processor.recoverAbandonedStaging();
    this.deps.jobs.expireExportPins(atIso);
    this.deps.uploads.expireStale(atIso);
    this.deps.getBackup?.()?.expireStaleRestoreAttempts(atIso);
    this.deps.getBackup?.()?.expireStaleBackupSessions(atIso);

    const claimed = this.deps.jobs.claimDue(leaseOwner, { limit: opts.maxJobs ?? 4, atIso });
    let processedJobs = 0;
    let storageHadFailure = !this.deps.getStorage();

    for (const job of claimed) {
      try {
        if (job.kind === "extract") {
          const outcome = await this.deps.processor.executeJob(job, leaseOwner);
          // executeJob atomically settles tal_file_jobs & tal_file_documents for completed/settled/stale.
          if (outcome.status === "cancelled") {
            this.deps.jobs.cancelClaimed(job.id, leaseOwner);
          }
          if (outcome.status === "settled" && outcome.jobStatus === "retry_scheduled" && !this.deps.getStorage()) {
            storageHadFailure = true;
          }
        } else if (job.kind === "purge_file") {
          const outcome = await this.executePurgeJob(job.target_id, { maxDeletes: opts.maxDeletes ?? 200 });
          if (outcome.done) {
            this.deps.jobs.complete(job.id, leaseOwner, outcome);
          } else if (outcome.progress && !outcome.failed) {
            this.deps.jobs.requeueProgress(job.id, leaseOwner, 250);
          } else {
            if (outcome.code === "STORAGE_UNAVAILABLE" || outcome.code === "R2_DELETE_FAILED") {
              storageHadFailure = true;
            }
            this.deps.jobs.fail(job.id, leaseOwner, {
              code: outcome.code ?? "PURGE_RETRY",
              message: outcome.message ?? "Physical cleanup deferred",
              retryable: true,
            });
          }
        } else if (job.kind === "cleanup_upload") {
          const res = await this.drainCleanupQueue(opts.maxDeletes ?? 15);
          if (res.failed > 0) storageHadFailure = true;
          this.deps.jobs.complete(job.id, leaseOwner, { cleaned: res.cleaned });
        } else if (job.kind === "expire_trash") {
          const expired = this.expireOldTrash(new Date(this.nowMs()));
          this.deps.jobs.complete(job.id, leaseOwner, { expired });
        } else if (job.kind === "reconcile") {
          const report = await this.runReconciliationSweep({ maxPages: 2 });
          this.deps.jobs.complete(job.id, leaseOwner, report);
        }
        processedJobs++;
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Job execution error";
        this.deps.jobs.fail(job.id, leaseOwner, { code: "JOB_ERROR", message: msg, retryable: true });
      }
    }

    const cleanupRes = await this.drainCleanupQueue(opts.maxDeletes ?? 15);
    if (cleanupRes.failed > 0) storageHadFailure = true;

    // Run periodic trash expiration & bounded daily reconciliation if due (>=24h since last).
    const ledger = this.deps.quota.ledger();
    const storage = this.deps.getStorage();
    if (storage) {
      const lastRec = ledger.last_reconcile_at ? Date.parse(ledger.last_reconcile_at) : 0;
      // Retention deadlines are independent of the daily R2 scan.
      this.expireOldTrash(new Date(this.nowMs()));
      if (this.nowMs() - lastRec >= FILE_RECONCILE_INTERVAL_MS) {
        await this.runReconciliationSweep({ maxPages: 1 }).catch(() => {
          storageHadFailure = true;
        });
      }
    }

    await this.schedule.reconcile({
      firedScheduleId: opts.firedScheduleId,
      keepPeriodic: !!storage,
      storageUnavailable: storageHadFailure && cleanupRes.cleaned === 0 && processedJobs === 0,
    });

    return { processedJobs, cleanedObjects: cleanupRes.cleaned };
  }

  /**
   * Called inside the same transaction as pin, revision, and impact checks.
   * Cancels pending extractions and active restore attempts, stages every physical R2 key
   * into the cleanup queue with exact delta accounting, marks rows `purging`, and enqueues `purge_file`.
   */
  stagePurge(fileId: string) {
    const { db, jobs, links, quota } = this.deps;
    const ts = this.nowIso();

    this.deps.processor.cancelForFile(fileId, { preserveActiveStatus: false });
    this.deps.getBackup?.()?.cancelRestoresForFile(fileId);

    // Stage every physical R2 object belonging to this file (skipping non-R2 `missing/` placeholders).
    const versionRows = db.all<{ object_key: string; size_bytes: number; state: string }>(
      `SELECT object_key, size_bytes, state FROM tal_file_versions WHERE file_id = ?`,
      fileId,
    );
    for (const v of versionRows) {
      if (v.object_key.startsWith("talorys/") && v.state === "ready") {
        quota.enqueueCleanup(v.object_key, "purge_file", v.size_bytes);
      }
    }
    const derivRows = db.all<{ object_key: string; size_bytes: number; state: string }>(
      `SELECT d.object_key, d.size_bytes, d.state
       FROM tal_file_derivatives d
       JOIN tal_file_versions v ON v.id = d.version_id
       WHERE v.file_id = ?`,
      fileId,
    );
    for (const d of derivRows) {
      if (d.object_key.startsWith("talorys/") && d.state !== "deleted") {
        quota.enqueueCleanup(d.object_key, "purge_file_derivative", d.size_bytes);
      }
    }

    links.unlinkForPurge(fileId);
    db.run(`UPDATE tal_files SET state = 'purging', updated_at = ? WHERE id = ?`, ts, fileId);
    db.run(
      `UPDATE tal_file_derivatives SET state = 'purging', updated_at = ? WHERE version_id IN (SELECT id FROM tal_file_versions WHERE file_id = ?)`,
      ts,
      fileId,
    );
    db.run(`UPDATE tal_file_versions SET state = 'purging' WHERE file_id = ?`, fileId);
    // Unpublish chunks immediately so purged file text is never returned by search while physical delete runs.
    db.run(
      `DELETE FROM tal_file_chunks WHERE version_id IN (SELECT id FROM tal_file_versions WHERE file_id = ?)`,
      fileId,
    );
    quota.recomputeLedger(true);
    return jobs.enqueue({ kind: "purge_file", target_id: fileId, generation: 1, max_attempts: 6 });
  }

  /**
   * Executes bounded physical deletion for a file marked `purging`:
   * deletes at most `maxDeletes` (default 200, well below R2's 1000-key deleteMany limit) objects
   * per run, checkpointing each deleted batch via `quota.completeCleanup`, and finalizes SQLite
   * deletion ONLY once zero objects remain.
   */
  async executePurgeJob(
    fileId: string,
    opts: { maxDeletes?: number } = {},
  ): Promise<{ done: boolean; progress: boolean; deletedObjects: number; failed?: boolean; code?: string; message?: string }> {
    const file = this.deps.files.getRow(fileId);
    if (file?.state !== "purging") {
      return { done: true, progress: false, deletedObjects: 0 };
    }
    const storage = this.deps.getStorage();
    if (!storage) {
      return {
        done: false,
        progress: false,
        deletedObjects: 0,
        failed: true,
        code: "STORAGE_UNAVAILABLE",
        message: "Storage binding unavailable; purge will retry later.",
      };
    }

    const maxDeletes = Math.max(1, Math.min(opts.maxDeletes ?? 200, 1000));
    const pendingKeys = this.deps.db.all<{ object_key: string }>(
      `SELECT q.object_key
       FROM tal_file_cleanup_queue q
       WHERE q.object_key IN (
         SELECT object_key FROM tal_file_versions WHERE file_id = ?
         UNION
         SELECT d.object_key FROM tal_file_derivatives d JOIN tal_file_versions v ON v.id = d.version_id WHERE v.file_id = ?
       )
       ORDER BY q.created_at ASC
       LIMIT ?`,
      fileId,
      fileId,
      maxDeletes,
    );

    const toDelete: string[] = [];
    for (const row of pendingKeys) {
      if (this.deps.jobs.isKeyLive(row.object_key) || !row.object_key.startsWith("talorys/")) {
        // Safety invariant: never delete an object referenced by a live record or placeholder key!
        this.deps.quota.completeCleanup(row.object_key);
      } else {
        toDelete.push(row.object_key);
      }
    }

    let deletedObjects = 0;
    if (toDelete.length > 0) {
      try {
        this.deps.quota.recordOp("class_a", toDelete.length, { isCleanup: true });
        await storage.deleteMany(toDelete);
      } catch (error) {
        this.deps.quota.recordStorageDegraded();
        const msg = error instanceof Error ? error.message : "Failed to delete file objects";
        for (const key of toDelete) {
          this.deps.jobs.deferCleanup(key, msg);
        }
        return {
          done: false,
          progress: false,
          deletedObjects: 0,
          failed: true,
          code: "R2_DELETE_FAILED",
          message: msg,
        };
      }
      this.deps.quota.recordStorageOk();
      this.deps.db.transaction(() => {
        for (const key of toDelete) {
          this.deps.quota.completeCleanup(key, true);
        }
      });
      deletedObjects = toDelete.length;
    }

    const remaining =
      this.deps.db.one<{ n: number }>(
        `SELECT count(*) AS n
         FROM tal_file_cleanup_queue q
         WHERE q.object_key IN (
           SELECT object_key FROM tal_file_versions WHERE file_id = ?
           UNION
           SELECT d.object_key FROM tal_file_derivatives d JOIN tal_file_versions v ON v.id = d.version_id WHERE v.file_id = ?
         )`,
        fileId,
        fileId,
      )?.n ?? 0;

    if (remaining > 0) {
      // Bounded batch succeeded; more versions/derivatives remain for the next turn.
      return { done: false, progress: true, deletedObjects };
    }

    this.deps.db.transaction(() => {
      this.deps.links.unlinkForPurge(fileId);
      this.deps.db.run(`UPDATE tal_files SET current_version_id = NULL WHERE id = ?`, fileId);
      this.deps.db.run(`DELETE FROM tal_file_versions WHERE file_id = ?`, fileId);
      this.deps.db.run(`DELETE FROM tal_files WHERE id = ?`, fileId);
      this.deps.quota.recomputeLedger(true);
      this.deps.activity.record("file.purged", `Permanently deleted file ${fileId}`);
    });

    return { done: true, progress: true, deletedObjects };
  }

  /** Drains bounded due entries from `tal_file_cleanup_queue`, releasing accounting strictly once per key. */
  async drainCleanupQueue(limit = 20): Promise<{ cleaned: number; failed: number }> {
    const storage = this.deps.getStorage();
    if (!storage) return { cleaned: 0, failed: 0 };
    const due = this.deps.jobs.dueCleanup(limit, this.nowIso());
    let cleaned = 0;
    let failed = 0;
    for (const item of due) {
      if (this.deps.jobs.isKeyLive(item.object_key) || !item.object_key.startsWith("talorys/")) {
        // Safety invariant: never delete a live winner object or non-managed placeholder key!
        this.deps.quota.completeCleanup(item.object_key);
        continue;
      }
      try {
        this.deps.quota.recordOp("class_a", 1, { isCleanup: true });
        await storage.delete(item.object_key);
        const res = this.deps.quota.completeCleanup(item.object_key);
        if (res.completed) cleaned++;
      } catch (error) {
        failed++;
        this.deps.quota.recordStorageDegraded();
        this.deps.jobs.deferCleanup(item.object_key, error instanceof Error ? error.message : "Delete failed");
      }
    }
    if (cleaned > 0) this.deps.quota.recordStorageOk();
    return { cleaned, failed };
  }

  /** Schedules permanent purge for trashed files past `trashRetentionDays` (never deleting active or pinned files). */
  expireOldTrash(at = new Date(this.nowMs())): number {
    const cutoff = new Date(at.getTime() - FILE_LIMITS.trashRetentionDays * 86_400_000).toISOString();
    const ids = this.deps.files.expiredTrashIds(cutoff, at.toISOString(), 20);
    let scheduled = 0;
    for (const id of ids) {
      this.deps.db.transaction(() => {
        const row = this.deps.files.getRow(id);
        if (row?.state !== "trashed") return;
        this.stagePurge(id);
        scheduled++;
      });
    }
    return scheduled;
  }

  private isKeyOwnedOrQueued(objectKey: string): boolean {
    return (
      this.deps.jobs.isKeyLive(objectKey)
      || !!this.deps.db.one(`SELECT 1 AS x FROM tal_file_versions WHERE object_key = ? LIMIT 1`, objectKey)
      || !!this.deps.db.one(`SELECT 1 AS x FROM tal_file_cleanup_queue WHERE object_key = ? LIMIT 1`, objectKey)
    );
  }

  /**
   * Two-directional bounded cursor-based reconciliation over ONLY the installation-owned prefix:
   * 1. R2 -> SQLite: cursor-paginated listing of `talorys/<installationId>/`, revalidating ownership
   *    immediately before flagging/enqueueing any orphan (never silently adopting unknown objects).
   * 2. SQLite -> R2: cursor-paginated checks of `tal_file_versions` AND `tal_file_derivatives` so
   *    successive runs eventually cover the entire managed library instead of re-checking only newest files.
   */
  async runReconciliationSweep(
    opts: {
      maxPages?: number;
      pageLimit?: number;
      versionLimit?: number;
      derivativeLimit?: number;
      enqueueOrphans?: boolean;
    } = {},
  ): Promise<{
    scannedObjects: number;
    orphanObjects: number;
    checkedVersions: number;
    checkedDerivatives: number;
    missingVersions: number;
    missingDerivatives: number;
    cursor: string | null;
    versionCursor: string | null;
    derivativeCursor: string | null;
  }> {
    const storage = this.deps.getStorage();
    if (!storage) {
      return {
        scannedObjects: 0,
        orphanObjects: 0,
        checkedVersions: 0,
        checkedDerivatives: 0,
        missingVersions: 0,
        missingDerivatives: 0,
        cursor: null,
        versionCursor: null,
        derivativeCursor: null,
      };
    }

    const ledger = this.deps.quota.ledger();
    const maxPages = opts.maxPages ?? 3;
    const pageLimit = opts.pageLimit ?? 100;
    const versionLimit = opts.versionLimit ?? 25;
    const derivativeLimit = opts.derivativeLimit ?? 15;

    // Recover abandoned staging artifacts before scanning so in-flight vs stale is clear.
    this.deps.processor.recoverAbandonedStaging();

    // Direction 1: R2 -> SQLite (installation-owned prefix only)
    let cursor: string | undefined = ledger.reconcile_cursor ?? undefined;
    let scannedObjects = 0;
    let orphanObjects = 0;

    for (let p = 0; p < maxPages; p++) {
      this.deps.quota.recordOp("class_a", 1, { isCleanup: true });
      const page = await storage.list({ cursor, limit: pageLimit });
      scannedObjects += page.objects.length;
      for (const obj of page.objects) {
        if (!this.isKeyOwnedOrQueued(obj.key)) {
          orphanObjects++;
          if (opts.enqueueOrphans) {
            this.deps.db.transaction(() => {
              // Revalidate immediately inside the write transaction before scheduling cleanup!
              if (!this.isKeyOwnedOrQueued(obj.key)) {
                this.deps.quota.enqueueCleanup(obj.key, "reconcile_orphan", obj.size);
              }
            });
          }
        }
      }
      if (!page.truncated || !page.cursor) {
        cursor = undefined;
        break;
      }
      cursor = page.cursor;
    }

    // Direction 2a: SQLite versions -> R2 (persistent cursor over all ready versions)
    const startVersionCursor = ledger.reconcile_version_cursor ?? "";
    const versionsToCheck = this.deps.db.all<{ id: string; file_id: string; object_key: string }>(
      `SELECT id, file_id, object_key FROM tal_file_versions
       WHERE state = 'ready' AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
      startVersionCursor,
      versionLimit,
    );
    for (const v of versionsToCheck) {
      this.deps.quota.recordOp("class_b", 1, { isCleanup: true });
      const head = await storage.head(v.object_key);
      if (!head) {
        this.deps.quota.markVersionMissing(v.file_id, v.id);
      }
    }
    const nextVersionCursor =
      versionsToCheck.length >= versionLimit ? (versionsToCheck[versionsToCheck.length - 1]?.id ?? null) : null;

    // Direction 2b: SQLite active derivatives -> R2 (persistent cursor over all active derivatives)
    const startDerivCursor = ledger.reconcile_derivative_cursor ?? "";
    const derivsToCheck = this.deps.db.all<{ id: string; object_key: string }>(
      `SELECT id, object_key FROM tal_file_derivatives
       WHERE state = 'active' AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
      startDerivCursor,
      derivativeLimit,
    );
    let missingDerivatives = 0;
    for (const d of derivsToCheck) {
      this.deps.quota.recordOp("class_b", 1, { isCleanup: true });
      const head = await storage.head(d.object_key);
      if (!head) {
        if (this.deps.quota.markDerivativeDeleted(d.id)) {
          missingDerivatives++;
        }
      }
    }
    const nextDerivCursor =
      derivsToCheck.length >= derivativeLimit ? (derivsToCheck[derivsToCheck.length - 1]?.id ?? null) : null;

    this.deps.quota.recordStorageOk();
    const consistency = this.deps.quota.checkLedgerConsistency();
    if (!consistency.ok) {
      console.warn("files.reconcile.ledger_drift_repaired", consistency.mismatches);
      this.deps.quota.recomputeLedger();
    }
    const ts = this.nowIso();
    const totalMissing = this.deps.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_versions WHERE state = 'missing'`)?.c ?? 0;
    this.deps.quota.updateReconcileState({
      last_reconcile_at: ts,
      reconcile_cursor: cursor ?? null,
      reconcile_version_cursor: nextVersionCursor,
      reconcile_derivative_cursor: nextDerivCursor,
      orphan_count: orphanObjects,
      missing_count: totalMissing,
    });
    if (opts.enqueueOrphans && orphanObjects > 0) {
      this.wakeSoon();
    }
    return {
      scannedObjects,
      orphanObjects,
      checkedVersions: versionsToCheck.length,
      checkedDerivatives: derivsToCheck.length,
      missingVersions: totalMissing,
      missingDerivatives,
      cursor: cursor ?? null,
      versionCursor: nextVersionCursor,
      derivativeCursor: nextDerivCursor,
    };
  }
}
