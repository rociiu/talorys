import { FILE_LIMITS } from "@talorys/shared";
import { type Database, newId, now } from "../db/database";
import type { SettingsService } from "../services/settings";
import type { FileRepository } from "../db/repositories/files";
import type { FileLinkRepository } from "../db/repositories/file-links";
import type { FileJobRepository } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";
import type { FileStorage } from "./storage";
import type { DocumentProcessor } from "./processing";
import type { FileUploadService } from "./uploads";

export interface FileJobScheduler {
  schedule(at: Date): Promise<string>;
  cancel(id: string): Promise<void>;
  exists(id: string): Promise<boolean>;
}

const FILE_JOB_SCHEDULE_KEY = "files.job_dispatcher_schedule";
const FILE_RECONCILE_INTERVAL_MS = 24 * 60 * 60_000;
const MIN_DELAY_MS = 250;

interface StoredSchedule {
  id: string;
  at: number;
  generation: number;
}

/**
 * Coalesced Agents SDK schedule coordinator for file jobs.
 * Never touches Durable Object `setAlarm()` / `deleteAlarm()` directly.
 */
export class FileJobSchedule {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly settings: SettingsService,
    private readonly scheduler: FileJobScheduler,
    private readonly jobs: FileJobRepository,
  ) {}

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(op, op);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  ensureScheduled(at = new Date(Date.now() + 400)): Promise<string> {
    return this.enqueue(() => this.arm(at.getTime()));
  }

  private async arm(at: number): Promise<string> {
    const target = Math.max(Date.now() + MIN_DELAY_MS, at);
    const stored = this.settings.getJson<StoredSchedule>(FILE_JOB_SCHEDULE_KEY);
    const alive = stored ? await this.scheduler.exists(stored.id).catch(() => false) : false;
    if (alive && stored && stored.at <= target + 250) return stored.id;

    const id = await this.scheduler.schedule(new Date(target));
    this.settings.setJson(FILE_JOB_SCHEDULE_KEY, {
      id,
      at: target,
      generation: (stored?.generation ?? 0) + 1,
    } satisfies StoredSchedule);
    if (alive && stored && stored.id !== id) {
      await this.scheduler.cancel(stored.id).catch(() => undefined);
    }
    return id;
  }

  reconcile(opts: { firedScheduleId?: string; keepPeriodic?: boolean } = {}): Promise<boolean> {
    return this.enqueue(async () => {
      const stored = this.settings.getJson<StoredSchedule>(FILE_JOB_SCHEDULE_KEY);
      if (stored && opts.firedScheduleId === stored.id) {
        this.settings.delete(FILE_JOB_SCHEDULE_KEY);
      }
      const nextDue = this.jobs.nextDueAt();
      const cleanup = this.jobs.dueCleanup(1)[0]?.next_attempt_at ?? null;
      const earliest = [nextDue, cleanup].filter((x): x is string => Boolean(x)).sort()[0] ?? null;

      if (earliest) {
        await this.arm(Date.parse(earliest));
        return true;
      }
      if (opts.keepPeriodic) {
        await this.arm(Date.now() + FILE_RECONCILE_INTERVAL_MS);
        return true;
      }
      if (stored && stored.id !== opts.firedScheduleId) {
        await this.scheduler.cancel(stored.id).catch(() => undefined);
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
  activity: ActivityLog;
  getStorage: () => FileStorage | null;
  scheduler: FileJobScheduler;
}

/**
 * Durable background worker for file extraction, purge cleanup, orphan reclamation,
 * trash expiration, and daily bounded prefix reconciliation.
 */
export class FileJobsService {
  readonly schedule: FileJobSchedule;

  constructor(private readonly deps: FileJobsDeps) {
    this.schedule = new FileJobSchedule(deps.settings, deps.scheduler, deps.jobs);
  }

  wakeSoon(): void {
    void this.schedule.ensureScheduled(new Date(Date.now() + 300)).catch(() => undefined);
  }

  /** Called in `TalorysAgent.onStart()` to recover interrupted claims and re-arm only if Files is configured or cleanup remains. */
  async reconcileOnStart(): Promise<{ recovered: number }> {
    const recovered = this.deps.jobs.recoverExpiredLeases();
    this.deps.jobs.expireExportPins();
    const hasWork = this.hasRemainingWork();
    const configured = !!this.deps.getStorage();
    if (configured || hasWork) {
      await this.schedule.reconcile({ keepPeriodic: configured });
    }
    return { recovered };
  }

  private hasRemainingWork(): boolean {
    const counts = this.deps.jobs.counts();
    const cleanup = this.deps.jobs.pendingCleanupStats();
    return counts.pending > 0 || cleanup.count > 0;
  }

  /** Runs one bounded batch of due file jobs, cleanup deletes, and expired upload/trash sweeps. */
  async processBatch(opts: { firedScheduleId?: string; maxJobs?: number; maxDeletes?: number } = {}): Promise<{
    processedJobs: number;
    cleanedObjects: number;
  }> {
    const leaseOwner = `worker-${newId().slice(0, 8)}`;
    this.deps.jobs.expireExportPins();
    this.deps.uploads.expireStale();

    const claimed = this.deps.jobs.claimDue(leaseOwner, { limit: opts.maxJobs ?? 4 });
    let processedJobs = 0;

    for (const job of claimed) {
      try {
        if (job.kind === "extract") {
          const outcome = await this.deps.processor.executeJob(job);
          if (outcome.status === "completed") {
            this.deps.jobs.complete(job.id, leaseOwner, { ok: true });
          } else if (outcome.status === "cancelled") {
            this.deps.db.run(
              `UPDATE tal_file_jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ?`,
              now(),
              now(),
              job.id,
            );
          } else {
            this.deps.jobs.fail(job.id, leaseOwner, {
              code: outcome.code ?? "EXTRACT_FAILED",
              message: outcome.message ?? "Extraction failed",
              retryable: outcome.retryable ?? false,
            });
          }
        } else if (job.kind === "purge_file") {
          const outcome = await this.executePurgeJob(job.target_id);
          if (outcome.done) {
            this.deps.jobs.complete(job.id, leaseOwner, outcome);
          } else {
            this.deps.jobs.fail(job.id, leaseOwner, {
              code: outcome.code ?? "PURGE_RETRY",
              message: outcome.message ?? "Physical cleanup deferred",
              retryable: true,
            });
          }
        } else if (job.kind === "cleanup_upload") {
          await this.drainCleanupQueue(opts.maxDeletes ?? 15);
          this.deps.jobs.complete(job.id, leaseOwner, { cleaned: true });
        } else if (job.kind === "expire_trash") {
          const expired = this.expireOldTrash();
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

    const cleanedObjects = await this.drainCleanupQueue(opts.maxDeletes ?? 15);

    // Run periodic trash expiration & bounded daily reconciliation if due (>24h since last).
    const ledger = this.deps.quota.ledger();
    const storage = this.deps.getStorage();
    if (storage) {
      const lastRec = ledger.last_reconcile_at ? Date.parse(ledger.last_reconcile_at) : 0;
      if (Date.now() - lastRec >= FILE_RECONCILE_INTERVAL_MS) {
        this.expireOldTrash();
        await this.runReconciliationSweep({ maxPages: 1 }).catch(() => undefined);
      }
    }

    await this.schedule.reconcile({
      firedScheduleId: opts.firedScheduleId,
      keepPeriodic: !!storage,
    });

    return { processedJobs, cleanedObjects };
  }

  /**
   * Executes physical deletion for a file already marked `purging`, removing R2 originals
   * and derivatives first, and finalizing SQLite deletion ONLY once all objects are verified deleted.
   */
  async executePurgeJob(fileId: string): Promise<{ done: boolean; deletedObjects: number; code?: string; message?: string }> {
    const file = this.deps.files.getRow(fileId);
    if (!file) return { done: true, deletedObjects: 0 };
    if (file.state !== "purging") {
      return { done: true, deletedObjects: 0 };
    }
    const storage = this.deps.getStorage();
    if (!storage) {
      return { done: false, deletedObjects: 0, code: "STORAGE_UNAVAILABLE", message: "Storage binding unavailable; purge will retry later." };
    }

    const versions = this.deps.files.listVersionRows(fileId, 500);
    const derivatives = this.deps.db.all<{ id: string; object_key: string; size_bytes: number }>(
      `SELECT d.id, d.object_key, d.size_bytes
       FROM tal_file_derivatives d
       JOIN tal_file_versions v ON v.id = d.version_id
       WHERE v.file_id = ?`,
      fileId,
    );

    let deletedObjects = 0;
    for (const d of derivatives) {
      try {
        this.deps.quota.recordOp("class_a", 1, { isCleanup: true });
        await storage.delete(d.object_key);
        this.deps.jobs.completeCleanup(d.object_key);
        this.deps.quota.releaseCleanupBytes(d.size_bytes);
        deletedObjects++;
      } catch (error) {
        this.deps.quota.recordStorageDegraded();
        return {
          done: false,
          deletedObjects,
          code: "R2_DELETE_FAILED",
          message: error instanceof Error ? error.message : "Failed to delete derivative",
        };
      }
    }

    for (const v of versions) {
      try {
        this.deps.quota.recordOp("class_a", 1, { isCleanup: true });
        await storage.delete(v.object_key);
        this.deps.jobs.completeCleanup(v.object_key);
        this.deps.quota.releaseCleanupBytes(v.size_bytes);
        deletedObjects++;
      } catch (error) {
        this.deps.quota.recordStorageDegraded();
        return {
          done: false,
          deletedObjects,
          code: "R2_DELETE_FAILED",
          message: error instanceof Error ? error.message : "Failed to delete original object",
        };
      }
    }

    this.deps.quota.recordStorageOk();

    // Finalize metadata cleanup ONLY after physical deletion succeeded.
    this.deps.db.transaction(() => {
      let indexedFreed = 0;
      for (const v of versions) {
        const doc = this.deps.files.getDocument(v.id);
        if (doc) indexedFreed += doc.indexed_bytes;
        this.deps.db.run(`DELETE FROM tal_file_chunks WHERE version_id = ?`, v.id);
        this.deps.db.run(`DELETE FROM tal_file_documents WHERE version_id = ?`, v.id);
        this.deps.db.run(`DELETE FROM tal_file_derivatives WHERE version_id = ?`, v.id);
      }
      if (indexedFreed > 0) this.deps.quota.adjustIndexedBytes(-indexedFreed);
      this.deps.links.unlinkForPurge(fileId);
      this.deps.db.run(`UPDATE tal_files SET current_version_id = NULL WHERE id = ?`, fileId);
      this.deps.db.run(`DELETE FROM tal_file_versions WHERE file_id = ?`, fileId);
      this.deps.db.run(`DELETE FROM tal_files WHERE id = ?`, fileId);
      this.deps.quota.recomputeLedger(true);
      this.deps.activity.record("file.purged", `Permanently deleted file ${fileId}`);
    });

    return { done: true, deletedObjects };
  }

  /** Drains bounded entries from `tal_file_cleanup_queue`, refusing to ever delete a live winner key. */
  async drainCleanupQueue(limit = 20): Promise<number> {
    const storage = this.deps.getStorage();
    if (!storage) return 0;
    const due = this.deps.jobs.dueCleanup(limit);
    let cleaned = 0;
    for (const item of due) {
      if (this.deps.jobs.isKeyLive(item.object_key)) {
        // Safety invariant: never delete a live winner object!
        this.deps.jobs.completeCleanup(item.object_key);
        this.deps.quota.releaseCleanupBytes(item.size_bytes);
        continue;
      }
      try {
        this.deps.quota.recordOp("class_a", 1, { isCleanup: true });
        await storage.delete(item.object_key);
        this.deps.jobs.completeCleanup(item.object_key);
        this.deps.quota.releaseCleanupBytes(item.size_bytes);
        cleaned++;
      } catch (error) {
        this.deps.quota.recordStorageDegraded();
        this.deps.jobs.deferCleanup(item.object_key, error instanceof Error ? error.message : "Delete failed");
      }
    }
    if (cleaned > 0) this.deps.quota.recordStorageOk();
    return cleaned;
  }

  /** Schedules permanent purge for trashed files past `trashRetentionDays` (never deleting active files or pinned versions of active files). */
  expireOldTrash(at = new Date()): number {
    const cutoff = new Date(at.getTime() - FILE_LIMITS.trashRetentionDays * 86_400_000).toISOString();
    const ids = this.deps.files.expiredTrashIds(cutoff, 20);
    let scheduled = 0;
    for (const id of ids) {
      if (this.deps.jobs.hasActiveExportPinForFile(id)) continue;
      this.deps.db.transaction(() => {
        const row = this.deps.files.getRow(id);
        if (!row || row.state !== "trashed") return;
        const versions = this.deps.files.listVersionRows(id, 500);
        const derivBytes =
          this.deps.db.one<{ b: number | null }>(
            `SELECT sum(d.size_bytes) AS b FROM tal_file_derivatives d JOIN tal_file_versions v ON v.id = d.version_id WHERE v.file_id = ? AND d.state IN ('staging','active')`,
            id,
          )?.b ?? 0;
        const origBytes = versions.reduce((s, v) => s + v.size_bytes, 0);
        this.deps.links.unlinkForPurge(id);
        this.deps.db.run(`UPDATE tal_files SET state = 'purging', updated_at = ? WHERE id = ?`, now(), id);
        this.deps.db.run(`UPDATE tal_file_versions SET state = 'purging' WHERE file_id = ?`, id);
        this.deps.quota.moveCommittedToCleanup(origBytes, {
          filesRemoved: 1,
          versionsRemoved: versions.length,
          derivativeBytes: derivBytes,
        });
        this.deps.jobs.enqueue({ kind: "purge_file", target_id: id, generation: 1, max_attempts: 6 });
        scheduled++;
      });
    }
    return scheduled;
  }

  /**
   * Bounded cursor-paginated reconciliation sweep over ONLY the installation-owned prefix.
   * Flags unknown orphan objects and missing versions without blindly adopting unknown keys
   * or deleting foreign prefixes.
   */
  async runReconciliationSweep(opts: { maxPages?: number; pageLimit?: number; enqueueOrphans?: boolean } = {}): Promise<{
    scannedObjects: number;
    orphanObjects: number;
    missingVersions: number;
    cursor: string | null;
  }> {
    const storage = this.deps.getStorage();
    if (!storage) {
      return { scannedObjects: 0, orphanObjects: 0, missingVersions: 0, cursor: null };
    }
    const maxPages = opts.maxPages ?? 3;
    const pageLimit = opts.pageLimit ?? 100;
    let cursor: string | undefined = this.deps.quota.ledger().reconcile_cursor ?? undefined;
    let scannedObjects = 0;
    let orphanObjects = 0;

    const knownKeys = new Set<string>();
    for (const r of this.deps.db.iterate<{ object_key: string }>(`SELECT object_key FROM tal_file_versions`)) knownKeys.add(r.object_key);
    for (const r of this.deps.db.iterate<{ object_key: string }>(`SELECT object_key FROM tal_file_derivatives WHERE state IN ('staging','active')`)) knownKeys.add(r.object_key);
    for (const r of this.deps.db.iterate<{ object_key: string }>(`SELECT object_key FROM tal_file_upload_attempts WHERE state IN ('receiving','stored')`)) knownKeys.add(r.object_key);

    for (let p = 0; p < maxPages; p++) {
      this.deps.quota.recordOp("class_a", 1, { isCleanup: true });
      const page = await storage.list({ cursor, limit: pageLimit });
      scannedObjects += page.objects.length;
      for (const obj of page.objects) {
        if (!knownKeys.has(obj.key)) {
          orphanObjects++;
          if (opts.enqueueOrphans) {
            this.deps.jobs.enqueueCleanup(obj.key, "reconcile_orphan", obj.size);
          }
        }
      }
      if (!page.truncated || !page.cursor) {
        cursor = undefined;
        break;
      }
      cursor = page.cursor;
    }

    // Spot-check up to 25 ready versions for missing R2 objects.
    const versionsToCheck = this.deps.db.all<{ id: string; file_id: string; object_key: string }>(
      `SELECT id, file_id, object_key FROM tal_file_versions WHERE state = 'ready' ORDER BY created_at DESC LIMIT 25`,
    );
    for (const v of versionsToCheck) {
      this.deps.quota.recordOp("class_b", 1, { isCleanup: true });
      const head = await storage.head(v.object_key);
      if (!head) {
        this.deps.db.transaction(() => {
          this.deps.db.run(`UPDATE tal_file_versions SET state = 'missing' WHERE id = ?`, v.id);
          this.deps.db.run(`UPDATE tal_files SET state = 'missing', updated_at = ? WHERE id = ? AND current_version_id = ? AND state = 'active'`, now(), v.file_id, v.id);
        });
      }
    }

    this.deps.quota.recordStorageOk();
    this.deps.quota.recomputeLedger();
    const ts = now();
    const totalMissing = this.deps.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_versions WHERE state = 'missing'`)?.c ?? 0;
    this.deps.quota.updateReconcileState({
      last_reconcile_at: ts,
      reconcile_cursor: cursor ?? null,
      orphan_count: orphanObjects,
      missing_count: totalMissing,
    });
    return { scannedObjects, orphanObjects, missingVersions: totalMissing, cursor: cursor ?? null };
  }
}
