import type { FileJob, FileJobKind, FileJobStatus } from "@talorys/shared";
import { type Database, newId, now } from "../database";

interface JobRow {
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
  constructor(private readonly db: Database) {}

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
    const ts = now();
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
    return this.db.run(
      `UPDATE tal_file_jobs SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
       WHERE kind = 'extract' AND target_id IN (SELECT id FROM tal_file_versions WHERE file_id = ?)
         AND status IN ('queued','running','retry_scheduled')`,
      now(),
      now(),
      fileId,
    ).changes;
  }

  /** Recovers jobs whose lease expired (after DO restart or worker abort). */
  recoverExpiredLeases(atIso = now()): number {
    return this.db.run(
      `UPDATE tal_file_jobs
       SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'retry_scheduled' END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           next_attempt_at = ?,
           error_code = CASE WHEN attempts >= max_attempts THEN 'LEASE_EXHAUSTED' ELSE error_code END,
           error_message = CASE WHEN attempts >= max_attempts THEN 'Job exceeded maximum retry attempts after interruption.' ELSE 'Recovered after interruption' END,
           updated_at = ?,
           finished_at = CASE WHEN attempts >= max_attempts THEN ? ELSE NULL END
       WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
      atIso,
      atIso,
      atIso,
      atIso,
    ).changes;
  }

  /** Claims up to `limit` due jobs atomically. Enforces at most 1 concurrent `extract` job. */
  claimDue(leaseOwner: string, opts: { limit?: number; leaseMs?: number; atIso?: string } = {}): JobRow[] {
    const atIso = opts.atIso ?? now();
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

  complete(id: string, leaseOwner: string, result?: unknown): boolean {
    const ts = now();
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

  fail(id: string, leaseOwner: string, opts: { code: string; message: string; retryable: boolean }): boolean {
    const row = this.getRow(id);
    if (row?.status !== "running" || row.lease_owner !== leaseOwner) return false;
    const ts = now();
    const canRetry = opts.retryable && row.attempts < row.max_attempts;
    const backoffMs = Math.min(30_000 * 2 ** Math.max(0, row.attempts - 1), 30 * 60_000);
    const nextAt = new Date(Date.parse(ts) + backoffMs).toISOString();
    return (
      this.db.run(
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
      ).changes > 0
    );
  }

  retryFailed(id: string): FileJob | null {
    const row = this.getRow(id);
    if (row?.status !== "failed") return null;
    const ts = now();
    this.db.run(
      `UPDATE tal_file_jobs
       SET status = 'queued', attempts = 0, next_attempt_at = ?, lease_owner = NULL, lease_expires_at = NULL,
           error_code = NULL, error_message = NULL, updated_at = ?, finished_at = NULL
       WHERE id = ? AND status = 'failed'`,
      ts,
      ts,
      id,
    );
    return this.get(id);
  }

  nextDueAt(): string | null {
    const row = this.db.one<{ next_at: string | null }>(
      `SELECT min(next_attempt_at) AS next_at FROM tal_file_jobs WHERE status IN ('queued','retry_scheduled')`,
    );
    return row?.next_at ?? null;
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

  enqueueCleanup(objectKey: string, reason: string, sizeBytes = 0): void {
    const ts = now();
    this.db.run(
      `INSERT INTO tal_file_cleanup_queue (object_key, reason, size_bytes, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(object_key) DO UPDATE SET size_bytes = max(tal_file_cleanup_queue.size_bytes, excluded.size_bytes), updated_at = excluded.updated_at`,
      objectKey,
      reason,
      Math.max(0, Math.floor(sizeBytes)),
      ts,
      ts,
      ts,
    );
  }

  dueCleanup(limit = 20, atIso = now()): CleanupQueueRow[] {
    return this.db.all<CleanupQueueRow>(
      `SELECT * FROM tal_file_cleanup_queue WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?`,
      atIso,
      limit,
    );
  }

  completeCleanup(objectKey: string): CleanupQueueRow | null {
    const row = this.db.one<CleanupQueueRow>(`SELECT * FROM tal_file_cleanup_queue WHERE object_key = ?`, objectKey);
    if (!row) return null;
    this.db.run(`DELETE FROM tal_file_cleanup_queue WHERE object_key = ?`, objectKey);
    return row;
  }

  deferCleanup(objectKey: string, error: string): void {
    const row = this.db.one<CleanupQueueRow>(`SELECT * FROM tal_file_cleanup_queue WHERE object_key = ?`, objectKey);
    if (!row) return;
    const attempts = row.attempts + 1;
    const backoffMs = Math.min(60_000 * 2 ** Math.min(attempts - 1, 8), 6 * 60 * 60_000);
    const ts = now();
    this.db.run(
      `UPDATE tal_file_cleanup_queue SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE object_key = ?`,
      attempts,
      new Date(Date.parse(ts) + backoffMs).toISOString(),
      error.slice(0, 200),
      ts,
      objectKey,
    );
  }

  pendingCleanupStats(): { count: number; bytes: number } {
    const row = this.db.one<{ n: number; b: number | null }>(
      `SELECT count(*) AS n, sum(size_bytes) AS b FROM tal_file_cleanup_queue`,
    );
    return { count: row?.n ?? 0, bytes: row?.b ?? 0 };
  }

  /** Returns true if `objectKey` is currently referenced by any live version or active derivative (never delete a winner!). */
  isKeyLive(objectKey: string): boolean {
    return !!(
      this.db.one(`SELECT 1 AS x FROM tal_file_versions WHERE object_key = ? AND state != 'purging' LIMIT 1`, objectKey)
      || this.db.one(`SELECT 1 AS x FROM tal_file_derivatives WHERE object_key = ? AND state IN ('staging','active') LIMIT 1`, objectKey)
      || this.db.one(
        `SELECT 1 AS x FROM tal_file_upload_attempts WHERE object_key = ? AND state IN ('receiving','stored') LIMIT 1`,
        objectKey,
      )
    );
  }

  // ---------- Export pins ----------

  createExportPins(snapshotId: string, versionIds: readonly string[], ttlMs: number): string {
    const ts = now();
    const expiresAt = new Date(Date.parse(ts) + ttlMs).toISOString();
    this.db.transaction(() => {
      for (const vid of versionIds) {
        this.db.run(
          `INSERT INTO tal_file_export_pins (id, snapshot_id, version_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
          newId(),
          snapshotId,
          vid,
          expiresAt,
          ts,
        );
      }
    });
    return snapshotId;
  }

  releaseExportPin(snapshotId: string): number {
    return this.db.run(`DELETE FROM tal_file_export_pins WHERE snapshot_id = ?`, snapshotId).changes;
  }

  expireExportPins(atIso = now()): number {
    return this.db.run(`DELETE FROM tal_file_export_pins WHERE expires_at <= ?`, atIso).changes;
  }

  hasActiveExportPinForFile(fileId: string, atIso = now()): boolean {
    return !!this.db.one(
      `SELECT 1 AS x FROM tal_file_export_pins p
       JOIN tal_file_versions v ON v.id = p.version_id
       WHERE v.file_id = ? AND p.expires_at > ? LIMIT 1`,
      fileId,
      atIso,
    );
  }

  hasActiveExportPin(snapshotId: string, versionId: string, atIso = now()): boolean {
    return !!this.db.one(
      `SELECT 1 AS x FROM tal_file_export_pins WHERE snapshot_id = ? AND version_id = ? AND expires_at > ? LIMIT 1`,
      snapshotId,
      versionId,
      atIso,
    );
  }
}
