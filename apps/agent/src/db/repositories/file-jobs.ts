import type { FileJob, FileJobKind, FileJobStatus } from "@talorys/shared";
import { type Database, newId } from "../database";

export interface JobRow {
  id: string;
  kind: FileJobKind;
  target_id: string;
  version_id: string | null;
  generation: number;
  status: FileJobStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  payload: string;
  result: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface CleanupQueueRow {
  object_key: string;
  reason: string;
  size_bytes: number;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface CleanupEnqueueResult {
  inserted: boolean;
  previousBytes: number;
  sizeBytes: number;
  deltaBytes: number;
}

function present(row: JobRow): FileJob {
  return {
    id: row.id,
    kind: row.kind,
    target_id: row.target_id,
    version_id: row.version_id,
    generation: row.generation,
    status: row.status,
    attempts: row.attempts,
    max_attempts: row.max_attempts,
    next_attempt_at: row.status === "queued" || row.status === "retry_scheduled" ? row.next_attempt_at : null,
    error_code: row.error_code,
    error_message: row.error_message,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at,
  };
}

export class FileJobRepository {
  constructor(
    private readonly db: Database,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  get(id: string): FileJob | null {
    const row = this.db.one<JobRow>(`SELECT * FROM tal_file_jobs WHERE id = ?`, id);
    return row ? present(row) : null;
  }

  getRow(id: string): JobRow | null {
    return this.db.one<JobRow>(`SELECT * FROM tal_file_jobs WHERE id = ?`, id);
  }

  /** Enqueues a job idempotently per active `(kind, target_id, generation)`. */
  enqueue(input: {
    kind: FileJobKind;
    target_id: string;
    version_id?: string | null;
    generation?: number;
    max_attempts?: number;
    next_attempt_at?: string;
    payload?: unknown;
  }): FileJob {
    const generation = input.generation ?? 1;
    const existing = this.db.one<JobRow>(
      `SELECT * FROM tal_file_jobs
       WHERE kind = ? AND target_id = ? AND generation = ? AND status IN ('queued','running','retry_scheduled')`,
      input.kind,
      input.target_id,
      generation,
    );
    if (existing) return present(existing);
    const id = newId();
    const ts = this.nowIso();
    this.db.run(
      `INSERT INTO tal_file_jobs (
        id, kind, target_id, version_id, generation, status, attempts, max_attempts,
        next_attempt_at, payload, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)`,
      id,
      input.kind,
      input.target_id,
      input.version_id ?? null,
      generation,
      input.max_attempts ?? 5,
      input.next_attempt_at ?? ts,
      JSON.stringify(input.payload ?? {}),
      ts,
      ts,
    );
    return this.get(id)!;
  }

  /** Cancels active jobs for a target (e.g. pending extraction invalidated by file trash/purge). */
  cancelExtractionsForFile(fileId: string): number {
    const ts = this.nowIso();
    return this.db.run(
      `UPDATE tal_file_jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
       WHERE kind = 'extract' AND target_id IN (SELECT id FROM tal_file_versions WHERE file_id = ?)
         AND status IN ('queued','running','retry_scheduled')`,
      ts,
      ts,
      fileId,
    ).changes;
  }

  /**
   * Recovers jobs whose lease expired (after DO restart or worker abort).
   * Synchronizes `tal_file_documents` so document processing status agrees with job retry/terminal state
   * and preserves `pending_generation` across retries while clearing `active_attempt_token`.
   */
  recoverExpiredLeases(atIso = this.nowIso()): number {
    return this.db.transaction(() => {
      const expired = this.db.all<JobRow>(
        `SELECT * FROM tal_file_jobs
         WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
        atIso,
      );
      if (expired.length === 0) return 0;

      for (const job of expired) {
        const exhausted = job.attempts >= job.max_attempts;
        this.db.run(
          `UPDATE tal_file_jobs
           SET status = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               next_attempt_at = ?,
               error_code = ?,
               error_message = ?,
               updated_at = ?,
               finished_at = ?
           WHERE id = ? AND status = 'running'`,
          exhausted ? "failed" : "retry_scheduled",
          atIso,
          exhausted ? "LEASE_EXHAUSTED" : job.error_code,
          exhausted ? "Job exceeded maximum retry attempts after interruption." : "Recovered after interruption",
          atIso,
          exhausted ? atIso : null,
          job.id,
        );

        if (job.kind === "extract") {
          const versionId = job.version_id ?? job.target_id;
          // Discard any unpublished chunks staged by the expired lease attempt.
          if (job.lease_owner) {
            this.db.run(
              `DELETE FROM tal_file_chunks WHERE version_id = ? AND generation = ? AND attempt_token = ? AND published = 0`,
              versionId,
              job.generation,
              job.lease_owner,
            );
          }
          if (exhausted) {
            this.db.run(
              `UPDATE tal_file_documents
               SET status = CASE
                     WHEN active_generation > 0 THEN (CASE WHEN truncated = 1 THEN 'ready_partial' ELSE 'ready' END)
                     ELSE 'failed'
                   END,
                   pending_generation = NULL,
                   active_attempt_token = NULL,
                   diagnostic = 'Extraction interrupted repeatedly and exceeded retry budget.',
                   updated_at = ?
               WHERE version_id = ? AND pending_generation = ?`,
              atIso,
              versionId,
              job.generation,
            );
          } else {
            this.db.run(
              `UPDATE tal_file_documents
               SET status = 'retry_scheduled',
                   active_attempt_token = NULL,
                   diagnostic = 'Recovered after interruption; retry scheduled.',
                   updated_at = ?
               WHERE version_id = ? AND pending_generation = ?`,
              atIso,
              versionId,
              job.generation,
            );
          }
        }
      }
      return expired.length;
    });
  }

  /** Claims up to `limit` due jobs atomically. Enforces at most 1 concurrent `extract` job. */
  claimDue(leaseOwner: string, opts: { limit?: number; leaseMs?: number; atIso?: string } = {}): JobRow[] {
    const atIso = opts.atIso ?? this.nowIso();
    const limit = opts.limit ?? 5;
    const leaseExpiresAt = new Date(Date.parse(atIso) + (opts.leaseMs ?? 120_000)).toISOString();
    return this.db.transaction(() => {
      this.recoverExpiredLeases(atIso);
      const runningExtract =
        (this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_jobs WHERE kind = 'extract' AND status = 'running'`)?.n ?? 0) > 0;
      const candidates = this.db.all<JobRow>(
        `SELECT * FROM tal_file_jobs
         WHERE status IN ('queued','retry_scheduled') AND next_attempt_at <= ?
         ORDER BY CASE kind WHEN 'purge_file' THEN 0 WHEN 'cleanup_upload' THEN 1 WHEN 'extract' THEN 2 ELSE 3 END,
                  next_attempt_at ASC, created_at ASC
         LIMIT ?`,
        atIso,
        limit * 2,
      );
      const claimed: JobRow[] = [];
      let extractTaken = runningExtract;
      for (const row of candidates) {
        if (claimed.length >= limit) break;
        if (row.kind === "extract") {
          if (extractTaken) continue;
          extractTaken = true;
        }
        const { changes } = this.db.run(
          `UPDATE tal_file_jobs
           SET status = 'running', attempts = attempts + 1, lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND status IN ('queued','retry_scheduled')`,
          leaseOwner,
          leaseExpiresAt,
          atIso,
          row.id,
        );
        if (changes > 0) {
          claimed.push(this.getRow(row.id)!);
        }
      }
      return claimed;
    });
  }

  /** Verifies that `leaseOwner` still holds an unexpired running lease for `id`. */
  holdsLease(id: string, leaseOwner: string, atIso = this.nowIso()): boolean {
    const row = this.db.one<{ ok: number }>(
      `SELECT 1 AS ok FROM tal_file_jobs
       WHERE id = ? AND status = 'running' AND lease_owner = ?
         AND (lease_expires_at IS NULL OR lease_expires_at > ?)`,
      id,
      leaseOwner,
      atIso,
    );
    return !!row;
  }

  complete(id: string, leaseOwner: string, result?: unknown): boolean {
    const ts = this.nowIso();
    return (
      this.db.run(
        `UPDATE tal_file_jobs
         SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL, result = ?, error_code = NULL, error_message = NULL, updated_at = ?, finished_at = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ?`,
        result === undefined ? null : JSON.stringify(result),
        ts,
        ts,
        id,
        leaseOwner,
      ).changes > 0
    );
  }

  cancelClaimed(id: string, leaseOwner: string): boolean {
    const ts = this.nowIso();
    return (
      this.db.run(
        `UPDATE tal_file_jobs
         SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ?`,
        ts,
        ts,
        id,
        leaseOwner,
      ).changes > 0
    );
  }

  /** Re-queues a job that made bounded incremental progress (e.g. large purge batch) without charging a retry failure. */
  requeueProgress(id: string, leaseOwner: string, delayMs = 250): boolean {
    const ts = this.nowIso();
    const nextAt = new Date(Date.parse(ts) + Math.max(0, delayMs)).toISOString();
    return (
      this.db.run(
        `UPDATE tal_file_jobs
         SET status = 'queued',
             attempts = max(0, attempts - 1),
             lease_owner = NULL,
             lease_expires_at = NULL,
             next_attempt_at = ?,
             updated_at = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ?`,
        nextAt,
        ts,
        id,
        leaseOwner,
      ).changes > 0
    );
  }

  fail(id: string, leaseOwner: string, opts: { code: string; message: string; retryable: boolean }): { updated: boolean; retryScheduled: boolean; nextAttemptAt: string | null } {
    const row = this.getRow(id);
    if (row?.status !== "running" || row.lease_owner !== leaseOwner) {
      return { updated: false, retryScheduled: false, nextAttemptAt: null };
    }
    const ts = this.nowIso();
    const canRetry = opts.retryable && row.attempts < row.max_attempts;
    const backoffMs = Math.min(30_000 * 2 ** Math.max(0, row.attempts - 1), 30 * 60_000);
    const nextAt = new Date(Date.parse(ts) + backoffMs).toISOString();
    const { changes } = this.db.run(
      `UPDATE tal_file_jobs
       SET status = ?, lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = ?,
           error_code = ?, error_message = ?, updated_at = ?, finished_at = ?
       WHERE id = ? AND status = 'running' AND lease_owner = ?`,
      canRetry ? "retry_scheduled" : "failed",
      nextAt,
      opts.code.slice(0, 64),
      opts.message.slice(0, 240),
      ts,
      canRetry ? null : ts,
      id,
      leaseOwner,
    );
    return { updated: changes > 0, retryScheduled: changes > 0 && canRetry, nextAttemptAt: canRetry ? nextAt : null };
  }

  retryFailed(id: string, opts: { nextGeneration?: number } = {}): FileJob | null {
    const row = this.getRow(id);
    if (row?.status !== "failed") return null;
    const ts = this.nowIso();
    const nextGen = opts.nextGeneration ?? row.generation;
    this.db.run(
      `UPDATE tal_file_jobs
       SET status = 'queued', attempts = 0, generation = ?, next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL,
           error_code = NULL, error_message = NULL, updated_at = ?, finished_at = NULL
       WHERE id = ? AND status = 'failed'`,
      nextGen,
      ts,
      ts,
      id,
    );
    return this.get(id);
  }

  // ---------- Future deadline queries for durable scheduling ----------

  /** Earliest queued or retry-scheduled job execution time. */
  nextDueAt(): string | null {
    const row = this.db.one<{ next_at: string | null }>(
      `SELECT min(next_attempt_at) AS next_at FROM tal_file_jobs WHERE status IN ('queued','retry_scheduled')`,
    );
    return row?.next_at ?? null;
  }

  /** Earliest cleanup entry time, INCLUDING future retry entries. */
  nextCleanupAt(): string | null {
    const row = this.db.one<{ next_at: string | null }>(
      `SELECT min(next_attempt_at) AS next_at FROM tal_file_cleanup_queue`,
    );
    return row?.next_at ?? null;
  }

  /** Earliest lease expiration among currently running jobs. */
  nextRunningLeaseExpiryAt(): string | null {
    const row = this.db.one<{ next_at: string | null }>(
      `SELECT min(lease_expires_at) AS next_at FROM tal_file_jobs WHERE status = 'running' AND lease_expires_at IS NOT NULL`,
    );
    return row?.next_at ?? null;
  }

  /** Earliest expiration among active upload reservations and active receiving attempt leases. */
  nextUploadExpiryAt(): string | null {
    const uploadExp = this.db.one<{ next_at: string | null }>(
      `SELECT min(expires_at) AS next_at FROM tal_file_uploads WHERE state IN ('reserved','receiving','stored')`,
    )?.next_at ?? null;
    const attemptExp = this.db.one<{ next_at: string | null }>(
      `SELECT min(lease_expires_at) AS next_at FROM tal_file_upload_attempts WHERE state = 'receiving'`,
    )?.next_at ?? null;
    return earliestIso([uploadExp, attemptExp]);
  }

  /** Earliest lease expiration among active backup restore attempts. */
  nextRestoreExpiryAt(): string | null {
    const row = this.db.one<{ next_at: string | null }>(
      `SELECT min(lease_expires_at) AS next_at FROM tal_file_restore_attempts WHERE state IN ('reserved','receiving','stored')`,
    );
    return row?.next_at ?? null;
  }

  /** Earliest expiration among active export pins. */
  nextExportPinExpiryAt(): string | null {
    const row = this.db.one<{ next_at: string | null }>(
      `SELECT min(expires_at) AS next_at FROM tal_file_export_pins`,
    );
    return row?.next_at ?? null;
  }

  /** Terminal exports stay queryable until their original deadline, then need cleanup too. */
  nextBackupSessionExpiryAt(): string | null {
    const expRow = this.db.one<{ next_at: string | null }>(
      `SELECT min(expires_at) AS next_at FROM tal_file_export_sessions WHERE status IN ('active','completed','cancelled','expired','invalidated')`,
    );
    const impRow = this.db.one<{ next_at: string | null }>(
      `SELECT min(expires_at) AS next_at FROM tal_file_import_sessions WHERE status IN ('staging','committed')`,
    );
    return earliestIso([expRow?.next_at ?? null, impRow?.next_at ?? null]);
  }

  /** Minimum non-periodic background deadline across all file queues, leases, reservations, restores, pins, and backup sessions. */
  nextWorkDeadline(): string | null {
    return earliestIso([
      this.nextDueAt(),
      this.nextCleanupAt(),
      this.nextRunningLeaseExpiryAt(),
      this.nextUploadExpiryAt(),
      this.nextRestoreExpiryAt(),
      this.nextExportPinExpiryAt(),
      this.nextBackupSessionExpiryAt(),
    ]);
  }

  counts(): { pending: number; failed: number } {
    const pending =
      this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_jobs WHERE status IN ('queued','running','retry_scheduled')`)?.n ?? 0;
    const failed = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_jobs WHERE status = 'failed'`)?.n ?? 0;
    return { pending, failed };
  }

  listRecent(limit = 30): FileJob[] {
    return this.db
      .all<JobRow>(`SELECT * FROM tal_file_jobs ORDER BY updated_at DESC LIMIT ?`, Math.min(limit, 100))
      .map(present);
  }

  // ---------- Cleanup queue (physical R2 tombstones) ----------

  /**
   * Idempotently inserts or grows a cleanup queue record and returns the exact byte delta
   * so the caller can adjust `tal_file_usage.cleanup_bytes` atomically in the same transaction.
   */
  enqueueCleanup(objectKey: string, reason: string, sizeBytes = 0): CleanupEnqueueResult {
    const ts = this.nowIso();
    const normalized = Math.max(0, Math.floor(sizeBytes));
    const existing = this.db.one<{ size_bytes: number }>(
      `SELECT size_bytes FROM tal_file_cleanup_queue WHERE object_key = ?`,
      objectKey,
    );
    if (!existing) {
      this.db.run(
        `INSERT INTO tal_file_cleanup_queue (object_key, reason, size_bytes, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?, ?)`,
        objectKey,
        reason,
        normalized,
        ts,
        ts,
        ts,
      );
      return { inserted: true, previousBytes: 0, sizeBytes: normalized, deltaBytes: normalized };
    }
    const nextSize = Math.max(existing.size_bytes, normalized);
    const deltaBytes = nextSize - existing.size_bytes;
    this.db.run(
      `UPDATE tal_file_cleanup_queue SET size_bytes = ?, updated_at = ? WHERE object_key = ?`,
      nextSize,
      ts,
      objectKey,
    );
    return { inserted: false, previousBytes: existing.size_bytes, sizeBytes: nextSize, deltaBytes };
  }

  dueCleanup(limit = 20, atIso = this.nowIso()): CleanupQueueRow[] {
    return this.db.all<CleanupQueueRow>(
      `SELECT * FROM tal_file_cleanup_queue WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?`,
      atIso,
      limit,
    );
  }

  completeCleanup(objectKey: string): CleanupQueueRow | null {
    const row = this.db.one<CleanupQueueRow>(`SELECT * FROM tal_file_cleanup_queue WHERE object_key = ?`, objectKey);
    if (!row) return null;
    const { changes } = this.db.run(`DELETE FROM tal_file_cleanup_queue WHERE object_key = ?`, objectKey);
    return changes > 0 ? row : null;
  }

  deferCleanup(objectKey: string, error: string): string | null {
    const row = this.db.one<CleanupQueueRow>(`SELECT * FROM tal_file_cleanup_queue WHERE object_key = ?`, objectKey);
    if (!row) return null;
    const attempts = row.attempts + 1;
    const backoffMs = Math.min(60_000 * 2 ** Math.min(attempts - 1, 8), 6 * 60 * 60_000);
    const ts = this.nowIso();
    const nextAt = new Date(Date.parse(ts) + backoffMs).toISOString();
    this.db.run(
      `UPDATE tal_file_cleanup_queue SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE object_key = ?`,
      attempts,
      nextAt,
      error.slice(0, 200),
      ts,
      objectKey,
    );
    return nextAt;
  }

  pendingCleanupStats(): { count: number; bytes: number } {
    const row = this.db.one<{ n: number; b: number | null }>(
      `SELECT count(*) AS n, sum(size_bytes) AS b FROM tal_file_cleanup_queue`,
    );
    return { count: row?.n ?? 0, bytes: row?.b ?? 0 };
  }

  /** Returns true if `objectKey` is currently referenced by any live version, derivative, upload, or restore attempt. */
  isKeyLive(objectKey: string): boolean {
    return !!(
      this.db.one(`SELECT 1 AS x FROM tal_file_versions WHERE object_key = ? AND state != 'purging' LIMIT 1`, objectKey)
      || this.db.one(`SELECT 1 AS x FROM tal_file_derivatives WHERE object_key = ? AND state IN ('staging','active') LIMIT 1`, objectKey)
      || this.db.one(
        `SELECT 1 AS x FROM tal_file_upload_attempts WHERE object_key = ? AND state IN ('receiving','stored') LIMIT 1`,
        objectKey,
      )
      || this.db.one(
        `SELECT 1 AS x FROM tal_file_restore_attempts WHERE object_key = ? AND state IN ('reserved','receiving','stored') LIMIT 1`,
        objectKey,
      )
    );
  }

  // ---------- Export pins ----------

  createExportPins(snapshotId: string, versionIds: readonly string[], ttlMs: number): string {
    const ts = this.nowIso();
    const expiresAt = new Date(Date.parse(ts) + ttlMs).toISOString();
    this.db.transaction(() => {
      for (const vid of versionIds) {
        this.db.run(
          `INSERT INTO tal_file_export_pins (id, snapshot_id, version_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
          `${snapshotId}:${vid}`,
          snapshotId,
          vid,
          expiresAt,
          ts,
        );
      }
    });
    return snapshotId;
  }

  /**
   * Bulk-pins all currently ready versions in a single SQLite statement without loading version IDs
   * into Worker memory (supports up to 20,000+ versions with only 4 SQLite bindings).
   */
  createExportPinsForAllReady(snapshotId: string, ttlMs: number): number {
    const ts = this.nowIso();
    const expiresAt = new Date(Date.parse(ts) + ttlMs).toISOString();
    return this.db.run(
      `INSERT INTO tal_file_export_pins (id, snapshot_id, version_id, expires_at, created_at)
       SELECT ? || ':' || v.id, ?, v.id, ?, ?
       FROM tal_file_versions v
       JOIN tal_files f ON f.id = v.file_id
       WHERE f.state IN ('active','trashed','missing') AND v.state = 'ready'`,
      snapshotId,
      snapshotId,
      expiresAt,
      ts,
    ).changes;
  }

  /**
   * Extends an active, unexpired export pin (and any matching export session) up to `maxLifetimeMs`
   * from original creation. Never resurrects an already-expired pin.
   */
  renewExportPin(snapshotId: string, ttlMs: number, maxLifetimeMs: number): string | null {
    const ts = this.nowIso();
    const nowTime = Date.parse(ts);
    const active = this.db.one<{ created_at: string }>(
      `SELECT min(created_at) AS created_at FROM tal_file_export_pins WHERE snapshot_id = ? AND expires_at > ?`,
      snapshotId,
      ts,
    );
    const session = this.db.one<{ created_at: string }>(
      `SELECT created_at FROM tal_file_export_sessions WHERE snapshot_id = ? AND status = 'active' AND expires_at > ?`,
      snapshotId,
      ts,
    );
    const originIso = active?.created_at ?? session?.created_at ?? null;
    if (!originIso) return null;
    const hardDeadline = Date.parse(originIso) + maxLifetimeMs;
    const nextMs = Math.min(nowTime + ttlMs, hardDeadline);
    if (nextMs <= nowTime) return null;
    const nextIso = new Date(nextMs).toISOString();
    this.db.run(
      `UPDATE tal_file_export_pins SET expires_at = ? WHERE snapshot_id = ? AND expires_at > ?`,
      nextIso,
      snapshotId,
      ts,
    );
    this.db.run(
      `UPDATE tal_file_export_sessions SET expires_at = ?, updated_at = ? WHERE snapshot_id = ? AND status = 'active' AND expires_at > ?`,
      nextIso,
      ts,
      snapshotId,
      ts,
    );
    return nextIso;
  }

  releaseExportPin(snapshotId: string): number {
    const ts = this.nowIso();
    const released = this.db.run(`DELETE FROM tal_file_export_pins WHERE snapshot_id = ?`, snapshotId).changes;
    this.db.run(
      `UPDATE tal_file_export_sessions SET status = 'completed', updated_at = ? WHERE snapshot_id = ? AND status = 'active'`,
      ts,
      snapshotId,
    );
    return released;
  }

  expireExportPins(atIso = this.nowIso()): number {
    return this.db.run(`DELETE FROM tal_file_export_pins WHERE expires_at <= ?`, atIso).changes;
  }

  hasActiveExportPinForFile(fileId: string, atIso = this.nowIso()): boolean {
    return !!this.db.one(
      `SELECT 1 AS x FROM tal_file_export_pins p
       JOIN tal_file_versions v ON v.id = p.version_id
       WHERE v.file_id = ? AND p.expires_at > ? LIMIT 1`,
      fileId,
      atIso,
    );
  }

  hasActiveExportPin(snapshotId: string, versionId: string, atIso = this.nowIso()): boolean {
    return !!this.db.one(
      `SELECT 1 AS x FROM tal_file_export_pins WHERE snapshot_id = ? AND version_id = ? AND expires_at > ? LIMIT 1`,
      snapshotId,
      versionId,
      atIso,
    );
  }
}

export function earliestIso(candidates: readonly (string | null | undefined)[]): string | null {
  let bestMs = Infinity;
  let bestIso: string | null = null;
  for (const c of candidates) {
    if (!c) continue;
    const ms = Date.parse(c);
    if (!Number.isFinite(ms)) continue;
    if (ms < bestMs) {
      bestMs = ms;
      bestIso = c;
    }
  }
  return bestIso;
}
