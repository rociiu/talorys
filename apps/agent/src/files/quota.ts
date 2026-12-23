import { FILE_LIMITS, type FileSettings, type FileUsageReport } from "@talorys/shared";
import type { Database } from "../db/database";
import { AppError, ValidationError } from "../api/errors";
import type { SettingsService } from "../services/settings";
import type { CleanupEnqueueResult, FileJobRepository } from "../db/repositories/file-jobs";

export interface UsageLedgerRow {
  committed_bytes: number;
  reserved_bytes: number;
  reserved_files: number;
  reserved_versions: number;
  cleanup_bytes: number;
  derivative_bytes: number;
  indexed_bytes: number;
  file_count: number;
  version_count: number;
  last_storage_ok_at: string | null;
  last_reconcile_at: string | null;
  reconcile_cursor: string | null;
  reconcile_version_cursor: string | null;
  reconcile_derivative_cursor: string | null;
  orphan_count: number;
  missing_count: number;
  degraded: number;
}

export interface DailyOpsRow {
  day: string;
  upload_bytes: number;
  class_a_ops: number;
  class_b_ops: number;
  processing_jobs: number;
}

export interface LedgerSnapshot {
  committed_bytes: number;
  reserved_bytes: number;
  reserved_files: number;
  reserved_versions: number;
  cleanup_bytes: number;
  derivative_bytes: number;
  indexed_bytes: number;
  file_count: number;
  version_count: number;
  missing_count: number;
}

export interface LedgerConsistencyReport {
  ok: boolean;
  actual: LedgerSnapshot;
  expected: LedgerSnapshot;
  mismatches: string[];
}

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Exact, idempotent storage, upload/restore reservation, derivative, cleanup, index, and daily R2 op accounting.
 *
 * Core invariant:
 *   total_managed_bytes = committed_bytes + reserved_bytes + derivative_bytes + cleanup_bytes
 *
 * Every incremental lifecycle transition must agree identically with `computeExpectedLedger()`.
 * Cleanup operations retain reserved headroom so garbage collection is never permanently stranded.
 */
export class FileQuotaService {
  constructor(
    private readonly db: Database,
    private readonly settings: SettingsService,
    private readonly jobs: FileJobRepository,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private todayUtc(): string {
    return utcDay(new Date(this.nowMs()));
  }

  private ensureRow(): UsageLedgerRow {
    const row = this.db.one<UsageLedgerRow>(`SELECT * FROM tal_file_usage WHERE id = 1`);
    if (row) return row;
    this.db.run(`INSERT OR IGNORE INTO tal_file_usage (id) VALUES (1)`);
    return this.db.one<UsageLedgerRow>(`SELECT * FROM tal_file_usage WHERE id = 1`)!;
  }

  ledger(): UsageLedgerRow {
    return this.ensureRow();
  }

  daily(day = this.todayUtc()): DailyOpsRow {
    return (
      this.db.one<DailyOpsRow>(`SELECT * FROM tal_file_ops_daily WHERE day = ?`, day) ?? {
        day,
        upload_bytes: 0,
        class_a_ops: 0,
        class_b_ops: 0,
        processing_jobs: 0,
      }
    );
  }

  fileSettings(): FileSettings {
    return this.settings.get().files;
  }

  activeUploadCount(atIso = this.nowIso()): number {
    return (
      this.db.one<{ n: number }>(
        `SELECT count(*) AS n FROM tal_file_uploads WHERE state IN ('reserved','receiving','stored') AND expires_at > ?`,
        atIso,
      )?.n ?? 0
    );
  }

  activeRestoreCount(atIso = this.nowIso()): number {
    return (
      this.db.one<{ n: number }>(
        `SELECT count(*) AS n FROM tal_file_restore_attempts WHERE state IN ('reserved','receiving','stored') AND lease_expires_at > ?`,
        atIso,
      )?.n ?? 0
    );
  }

  activeTransferCount(atIso = this.nowIso()): number {
    return this.activeUploadCount(atIso) + this.activeRestoreCount(atIso);
  }

  totalManagedBytes(row = this.ensureRow()): number {
    return row.committed_bytes + row.reserved_bytes + row.cleanup_bytes + row.derivative_bytes;
  }

  indexingAvailable(additionalBytes = 0): boolean {
    const row = this.ensureRow();
    return row.indexed_bytes + additionalBytes <= FILE_LIMITS.maxAggregateIndexBytes;
  }

  private assertNonNegativeDecrement(field: keyof LedgerSnapshot, current: number, delta: number): number {
    const cleanDelta = Math.max(0, Math.floor(delta));
    if (current < cleanDelta) {
      console.warn("files.quota.underflow_detected", { field, current, delta: cleanDelta });
    }
    return Math.max(0, current - cleanDelta);
  }

  /**
   * Atomically validates and reserves upload capacity (storage quota, file/version count caps,
   * active transfer cap, daily upload volume, and daily Class A op budget).
   */
  reserveUpload(bytes: number, opts: { isReplacement: boolean }): void {
    const cfg = this.fileSettings();
    const row = this.ensureRow();
    const day = this.todayUtc();
    const ops = this.daily(day);

    if (!Number.isInteger(bytes) || bytes < 1) {
      throw new ValidationError("Empty files (0 bytes) are not supported.", { min_bytes: 1 }, "FILES_EMPTY_NOT_SUPPORTED");
    }
    if (bytes > FILE_LIMITS.maxOriginalBytes) {
      throw new AppError("PAYLOAD_TOO_LARGE", `File exceeds maximum size of ${FILE_LIMITS.maxOriginalBytes} bytes.`, { max_bytes: FILE_LIMITS.maxOriginalBytes }, undefined, "FILES_FILE_TOO_LARGE");
    }
    if (!opts.isReplacement && row.file_count + row.reserved_files + 1 > FILE_LIMITS.maxFiles) {
      throw new AppError("CONFLICT", `Maximum file limit (${FILE_LIMITS.maxFiles}) reached.`, { max: FILE_LIMITS.maxFiles }, undefined, "FILES_COUNT_LIMIT");
    }
    if (row.version_count + row.reserved_versions + 1 > FILE_LIMITS.maxVersions) {
      throw new AppError("CONFLICT", `Maximum retained version limit (${FILE_LIMITS.maxVersions}) reached.`, { max: FILE_LIMITS.maxVersions }, undefined, "FILES_COUNT_LIMIT");
    }
    if (this.activeTransferCount() >= FILE_LIMITS.maxActiveUploads) {
      throw new AppError("RATE_LIMITED", `At most ${FILE_LIMITS.maxActiveUploads} transfers can be active at once.`, { max: FILE_LIMITS.maxActiveUploads }, undefined, "FILES_UPLOAD_LIMIT");
    }
    if (this.totalManagedBytes(row) + bytes > cfg.maxStorageBytes) {
      throw new AppError(
        "CONFLICT",
        "Storage quota would be exceeded. Empty Trash or purge unused files first.",
        { used_bytes: this.totalManagedBytes(row), limit_bytes: cfg.maxStorageBytes },
        undefined,
        "FILES_QUOTA_EXCEEDED",
      );
    }
    if (ops.upload_bytes + bytes > FILE_LIMITS.maxUploadBytesPerDay) {
      throw new AppError(
        "RATE_LIMITED",
        "Daily upload transfer limit reached. Try again tomorrow (UTC).",
        { used_bytes: ops.upload_bytes, limit_bytes: FILE_LIMITS.maxUploadBytesPerDay },
        undefined,
        "FILES_DAILY_UPLOAD_LIMIT",
      );
    }
    const userClassACap = Math.max(0, cfg.maxClassAOpsPerDay - FILE_LIMITS.cleanupOpReserve);
    if (ops.class_a_ops + 2 > userClassACap) {
      throw new AppError("RATE_LIMITED", "Daily storage write operation budget reached.", undefined, undefined, "FILES_DAILY_OPS_LIMIT");
    }

    this.db.run(
      `UPDATE tal_file_usage
       SET reserved_bytes = reserved_bytes + ?,
           reserved_files = reserved_files + ?,
           reserved_versions = reserved_versions + 1
       WHERE id = 1`,
      bytes,
      opts.isReplacement ? 0 : 1,
    );
    this.incrementDaily({ upload_bytes: bytes }, day);
  }

  /** Atomically converts an active upload reservation into committed storage. */
  commitUpload(reservedBytes: number, actualBytes: number, opts: { isNewFile: boolean }): void {
    const row = this.ensureRow();
    const nextReserved = this.assertNonNegativeDecrement("reserved_bytes", row.reserved_bytes, reservedBytes);
    const nextReservedFiles = opts.isNewFile
      ? this.assertNonNegativeDecrement("reserved_files", row.reserved_files, 1)
      : row.reserved_files;
    const nextReservedVersions = this.assertNonNegativeDecrement("reserved_versions", row.reserved_versions, 1);
    this.db.run(
      `UPDATE tal_file_usage
       SET reserved_bytes = ?,
           reserved_files = ?,
           reserved_versions = ?,
           committed_bytes = committed_bytes + ?,
           file_count = file_count + ?,
           version_count = version_count + 1
       WHERE id = 1`,
      nextReserved,
      nextReservedFiles,
      nextReservedVersions,
      Math.max(0, Math.floor(actualBytes)),
      opts.isNewFile ? 1 : 0,
    );
  }

  /** Releases an active upload's byte and count reservations. Cleanup accounting is handled separately by `enqueueCleanup`. */
  releaseUploadReservation(reservedBytes: number, opts: { isNewFile: boolean }): void {
    const row = this.ensureRow();
    const nextReserved = this.assertNonNegativeDecrement("reserved_bytes", row.reserved_bytes, reservedBytes);
    const nextReservedFiles = opts.isNewFile
      ? this.assertNonNegativeDecrement("reserved_files", row.reserved_files, 1)
      : row.reserved_files;
    const nextReservedVersions = this.assertNonNegativeDecrement("reserved_versions", row.reserved_versions, 1);
    this.db.run(
      `UPDATE tal_file_usage
       SET reserved_bytes = ?,
           reserved_files = ?,
           reserved_versions = ?
       WHERE id = 1`,
      nextReserved,
      nextReservedFiles,
      nextReservedVersions,
    );
  }

  /**
   * Atomically validates and reserves capacity for restoring a staged `missing` backup version.
   * Shares storage quota, active transfer cap, daily transfer cap, and daily Class A op cap with uploads.
   */
  reserveRestore(bytes: number): void {
    const cfg = this.fileSettings();
    const row = this.ensureRow();
    const day = this.todayUtc();
    const ops = this.daily(day);

    if (!Number.isInteger(bytes) || bytes < 1) {
      throw new ValidationError("Empty files (0 bytes) are not supported.", { min_bytes: 1 }, "FILES_EMPTY_NOT_SUPPORTED");
    }
    if (bytes > FILE_LIMITS.maxOriginalBytes) {
      throw new AppError("PAYLOAD_TOO_LARGE", `File exceeds maximum size of ${FILE_LIMITS.maxOriginalBytes} bytes.`, { max_bytes: FILE_LIMITS.maxOriginalBytes }, undefined, "FILES_FILE_TOO_LARGE");
    }
    if (this.activeTransferCount() >= FILE_LIMITS.maxActiveUploads) {
      throw new AppError("RATE_LIMITED", `At most ${FILE_LIMITS.maxActiveUploads} transfers can be active at once.`, { max: FILE_LIMITS.maxActiveUploads }, undefined, "FILES_UPLOAD_LIMIT");
    }
    if (this.totalManagedBytes(row) + bytes > cfg.maxStorageBytes) {
      throw new AppError(
        "CONFLICT",
        "Storage quota would be exceeded. Empty Trash or purge unused files first.",
        { used_bytes: this.totalManagedBytes(row), limit_bytes: cfg.maxStorageBytes },
        undefined,
        "FILES_QUOTA_EXCEEDED",
      );
    }
    if (ops.upload_bytes + bytes > FILE_LIMITS.maxUploadBytesPerDay) {
      throw new AppError(
        "RATE_LIMITED",
        "Daily upload transfer limit reached. Try again tomorrow (UTC).",
        { used_bytes: ops.upload_bytes, limit_bytes: FILE_LIMITS.maxUploadBytesPerDay },
        undefined,
        "FILES_DAILY_UPLOAD_LIMIT",
      );
    }
    const userClassACap = Math.max(0, cfg.maxClassAOpsPerDay - FILE_LIMITS.cleanupOpReserve);
    if (ops.class_a_ops + 1 > userClassACap) {
      throw new AppError("RATE_LIMITED", "Daily storage write operation budget reached.", undefined, undefined, "FILES_DAILY_OPS_LIMIT");
    }

    this.db.run(`UPDATE tal_file_usage SET reserved_bytes = reserved_bytes + ? WHERE id = 1`, bytes);
    this.incrementDaily({ upload_bytes: bytes }, day);
  }

  /** Atomically converts a restore attempt reservation into committed storage for a previously `missing` version. */
  commitRestore(reservedBytes: number, actualBytes: number): void {
    const row = this.ensureRow();
    const nextReserved = this.assertNonNegativeDecrement("reserved_bytes", row.reserved_bytes, reservedBytes);
    const nextMissing = this.assertNonNegativeDecrement("missing_count", row.missing_count, 1);
    this.db.run(
      `UPDATE tal_file_usage
       SET reserved_bytes = ?,
           committed_bytes = committed_bytes + ?,
           missing_count = ?
       WHERE id = 1`,
      nextReserved,
      Math.max(0, Math.floor(actualBytes)),
      nextMissing,
    );
  }

  /** Releases a failed/expired restore attempt's reserved bytes. Cleanup accounting is handled separately by `enqueueCleanup`. */
  releaseRestoreReservation(reservedBytes: number): void {
    const row = this.ensureRow();
    const nextReserved = this.assertNonNegativeDecrement("reserved_bytes", row.reserved_bytes, reservedBytes);
    this.db.run(`UPDATE tal_file_usage SET reserved_bytes = ? WHERE id = 1`, nextReserved);
  }

  /**
   * Atomically inserts/updates `tal_file_cleanup_queue` and adds ONLY the byte delta to `cleanup_bytes`.
   * Calling this multiple times for the same key with equal or smaller size produces delta 0;
   * growing an entry from 10 MiB to 20 MiB accounts for exactly +10 MiB.
   */
  enqueueCleanup(objectKey: string, reason: string, sizeBytes: number): CleanupEnqueueResult {
    this.ensureRow();
    const res = this.jobs.enqueueCleanup(objectKey, reason, sizeBytes);
    if (res.deltaBytes > 0) {
      this.db.run(`UPDATE tal_file_usage SET cleanup_bytes = cleanup_bytes + ? WHERE id = 1`, res.deltaBytes);
    }
    return res;
  }

  /**
   * Atomically removes `objectKey` from `tal_file_cleanup_queue` and releases its recorded bytes
   * strictly ONCE. Concurrent or duplicate completions become safe no-ops.
   */
  completeCleanup(objectKey: string, inTransaction = false): { completed: boolean; releasedBytes: number } {
    const run = () => {
      const removed = this.jobs.completeCleanup(objectKey);
      if (!removed) return { completed: false, releasedBytes: 0 };
      const row = this.ensureRow();
      const nextCleanup = this.assertNonNegativeDecrement("cleanup_bytes", row.cleanup_bytes, removed.size_bytes);
      this.db.run(`UPDATE tal_file_usage SET cleanup_bytes = ? WHERE id = 1`, nextCleanup);
      return { completed: true, releasedBytes: removed.size_bytes };
    };
    return inTransaction ? run() : this.db.transaction(run);
  }

  /** Reserves derivative capacity BEFORE writing a staging derivative row. Throws without mutating if over quota. */
  reserveDerivative(bytes: number): void {
    const clean = Math.max(0, Math.floor(bytes));
    const cfg = this.fileSettings();
    const row = this.ensureRow();
    if (this.totalManagedBytes(row) + clean > cfg.maxStorageBytes) {
      throw new AppError("CONFLICT", "Storage quota would be exceeded by extracted derivative.", undefined, undefined, "FILES_QUOTA_EXCEEDED");
    }
    if (clean > 0) {
      this.db.run(`UPDATE tal_file_usage SET derivative_bytes = derivative_bytes + ? WHERE id = 1`, clean);
    }
  }

  /** Releases a staging derivative row that failed BEFORE any R2 write began (no cleanup entry needed). */
  discardUnwrittenDerivative(derivativeId: string): boolean {
    const deriv = this.db.one<{ size_bytes: number; state: string }>(
      `SELECT size_bytes, state FROM tal_file_derivatives WHERE id = ?`,
      derivativeId,
    );
    if (deriv?.state !== "staging") return false;
    const { changes } = this.db.run(`DELETE FROM tal_file_derivatives WHERE id = ? AND state = 'staging'`, derivativeId);
    if (changes === 0) return false;
    const row = this.ensureRow();
    const nextDeriv = this.assertNonNegativeDecrement("derivative_bytes", row.derivative_bytes, deriv.size_bytes);
    this.db.run(`UPDATE tal_file_usage SET derivative_bytes = ? WHERE id = 1`, nextDeriv);
    return true;
  }

  /**
   * Atomically transitions a live derivative (`staging` or `active`) to `purging`,
   * decrements `derivative_bytes` strictly once, and enqueues its object key into cleanup with delta accounting.
   */
  moveDerivativeToCleanup(derivativeId: string, reason: string): boolean {
    const deriv = this.db.one<{ object_key: string; size_bytes: number; state: string }>(
      `SELECT object_key, size_bytes, state FROM tal_file_derivatives WHERE id = ?`,
      derivativeId,
    );
    if (!deriv || (deriv.state !== "staging" && deriv.state !== "active")) return false;
    const { changes } = this.db.run(
      `UPDATE tal_file_derivatives SET state = 'purging', updated_at = ? WHERE id = ? AND state IN ('staging','active')`,
      this.nowIso(),
      derivativeId,
    );
    if (changes === 0) return false;
    const row = this.ensureRow();
    const nextDeriv = this.assertNonNegativeDecrement("derivative_bytes", row.derivative_bytes, deriv.size_bytes);
    this.db.run(`UPDATE tal_file_usage SET derivative_bytes = ? WHERE id = 1`, nextDeriv);
    this.enqueueCleanup(deriv.object_key, reason, deriv.size_bytes);
    return true;
  }

  /** Marks an active derivative deleted (e.g. missing from R2 during reconciliation) and releases its bytes once. */
  markDerivativeDeleted(derivativeId: string): boolean {
    const deriv = this.db.one<{ size_bytes: number; state: string }>(
      `SELECT size_bytes, state FROM tal_file_derivatives WHERE id = ?`,
      derivativeId,
    );
    if (!deriv || (deriv.state !== "staging" && deriv.state !== "active")) return false;
    const { changes } = this.db.run(
      `UPDATE tal_file_derivatives SET state = 'deleted', updated_at = ? WHERE id = ? AND state IN ('staging','active')`,
      this.nowIso(),
      derivativeId,
    );
    if (changes === 0) return false;
    const row = this.ensureRow();
    const nextDeriv = this.assertNonNegativeDecrement("derivative_bytes", row.derivative_bytes, deriv.size_bytes);
    this.db.run(`UPDATE tal_file_usage SET derivative_bytes = ? WHERE id = 1`, nextDeriv);
    return true;
  }

  /** Transitions a `ready` version to `missing` atomically, updating `committed_bytes` and `missing_count`. */
  markVersionMissing(fileId: string, versionId: string, inTransaction = false): boolean {
    const run = () => {
      const ver = this.db.one<{ size_bytes: number; state: string }>(
        `SELECT size_bytes, state FROM tal_file_versions WHERE id = ? AND file_id = ?`,
        versionId,
        fileId,
      );
      if (ver?.state !== "ready") return false;
      const { changes } = this.db.run(
        `UPDATE tal_file_versions SET state = 'missing' WHERE id = ? AND state = 'ready'`,
        versionId,
      );
      if (changes === 0) return false;
      this.db.run(
        `UPDATE tal_files SET state = 'missing', updated_at = ? WHERE id = ? AND current_version_id = ? AND state = 'active'`,
        this.nowIso(),
        fileId,
        versionId,
      );
      const row = this.ensureRow();
      const nextCommitted = this.assertNonNegativeDecrement("committed_bytes", row.committed_bytes, ver.size_bytes);
      this.db.run(
        `UPDATE tal_file_usage SET committed_bytes = ?, missing_count = missing_count + 1 WHERE id = 1`,
        nextCommitted,
      );
      return true;
    };
    return inTransaction ? run() : this.db.transaction(run);
  }

  adjustIndexedBytes(delta: number): void {
    const row = this.ensureRow();
    const next = delta < 0 ? this.assertNonNegativeDecrement("indexed_bytes", row.indexed_bytes, -delta) : row.indexed_bytes + delta;
    this.db.run(`UPDATE tal_file_usage SET indexed_bytes = ? WHERE id = 1`, next);
  }

  canProcessJob(): boolean {
    const cfg = this.fileSettings();
    const ops = this.daily();
    return ops.processing_jobs < cfg.maxProcessingJobsPerDay;
  }

  checkProcessingBudget(): void {
    const cfg = this.fileSettings();
    const ops = this.daily();
    if (ops.processing_jobs >= cfg.maxProcessingJobsPerDay) {
      throw new AppError(
        "RATE_LIMITED",
        `Daily document processing limit (${cfg.maxProcessingJobsPerDay}) reached.`,
        { limit: cfg.maxProcessingJobsPerDay },
        undefined,
        "FILES_PROCESSING_LIMIT",
      );
    }
  }

  checkAndChargeProcessingJob(): void {
    this.checkProcessingBudget();
    this.incrementDaily({ processing_jobs: 1 });
  }

  /** Checks daily Class A/B ops for user requests. Cleanup operations bypass the user cap. */
  recordOp(kind: "class_a" | "class_b", count = 1, opts: { isCleanup?: boolean } = {}): void {
    const cfg = this.fileSettings();
    const day = this.todayUtc();
    if (!opts.isCleanup) {
      const ops = this.daily(day);
      if (kind === "class_a") {
        const cap = Math.max(0, cfg.maxClassAOpsPerDay - FILE_LIMITS.cleanupOpReserve);
        if (ops.class_a_ops + count > cap) {
          throw new AppError("RATE_LIMITED", "Daily storage write operation limit reached.", undefined, undefined, "FILES_DAILY_OPS_LIMIT");
        }
      } else {
        if (ops.class_b_ops + count > cfg.maxClassBOpsPerDay) {
          throw new AppError("RATE_LIMITED", "Daily storage read operation limit reached.", undefined, undefined, "FILES_DAILY_OPS_LIMIT");
        }
      }
    }
    this.incrementDaily(kind === "class_a" ? { class_a_ops: count } : { class_b_ops: count }, day);
  }

  private incrementDaily(delta: Partial<Omit<DailyOpsRow, "day">>, day = this.todayUtc()): void {
    this.db.run(
      `INSERT INTO tal_file_ops_daily (day, upload_bytes, class_a_ops, class_b_ops, processing_jobs)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET
         upload_bytes = tal_file_ops_daily.upload_bytes + excluded.upload_bytes,
         class_a_ops = tal_file_ops_daily.class_a_ops + excluded.class_a_ops,
         class_b_ops = tal_file_ops_daily.class_b_ops + excluded.class_b_ops,
         processing_jobs = tal_file_ops_daily.processing_jobs + excluded.processing_jobs`,
      day,
      delta.upload_bytes ?? 0,
      delta.class_a_ops ?? 0,
      delta.class_b_ops ?? 0,
      delta.processing_jobs ?? 0,
    );
  }

  recordStorageOk(atIso = this.nowIso()): void {
    this.ensureRow();
    this.db.run(`UPDATE tal_file_usage SET last_storage_ok_at = ?, degraded = 0 WHERE id = 1`, atIso);
  }

  recordStorageDegraded(): void {
    this.ensureRow();
    this.db.run(`UPDATE tal_file_usage SET degraded = 1 WHERE id = 1`);
  }

  updateReconcileState(patch: {
    last_reconcile_at?: string;
    reconcile_cursor?: string | null;
    reconcile_version_cursor?: string | null;
    reconcile_derivative_cursor?: string | null;
    orphan_count?: number;
    missing_count?: number;
  }): void {
    const current = this.ensureRow();
    this.db.run(
      `UPDATE tal_file_usage
       SET last_reconcile_at = ?,
           reconcile_cursor = ?,
           reconcile_version_cursor = ?,
           reconcile_derivative_cursor = ?,
           orphan_count = ?,
           missing_count = ?
       WHERE id = 1`,
      patch.last_reconcile_at ?? current.last_reconcile_at,
      patch.reconcile_cursor !== undefined ? patch.reconcile_cursor : current.reconcile_cursor,
      patch.reconcile_version_cursor !== undefined ? patch.reconcile_version_cursor : current.reconcile_version_cursor,
      patch.reconcile_derivative_cursor !== undefined ? patch.reconcile_derivative_cursor : current.reconcile_derivative_cursor,
      patch.orphan_count ?? current.orphan_count,
      patch.missing_count ?? current.missing_count,
    );
  }

  /** Computes the authoritative ledger snapshot directly from durable SQLite tables. */
  computeExpectedLedger(): LedgerSnapshot {
    const committedBytes =
      this.db.one<{ b: number | null }>(`SELECT sum(size_bytes) AS b FROM tal_file_versions WHERE state = 'ready'`)?.b ?? 0;
    const versionCount =
      this.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_versions WHERE state IN ('ready','missing')`)?.c ?? 0;
    const fileCount =
      this.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_files WHERE state IN ('active','trashed','missing')`)?.c ?? 0;
    const uploadRes =
      this.db.one<{ b: number | null; f: number | null; v: number }>(
        `SELECT sum(reservation_bytes) AS b,
                sum(CASE WHEN replace_file_id IS NULL THEN 1 ELSE 0 END) AS f,
                count(*) AS v
         FROM tal_file_uploads WHERE state IN ('reserved','receiving','stored')`,
      ) ?? { b: 0, f: 0, v: 0 };
    const restoreRes =
      this.db.one<{ b: number | null }>(
        `SELECT sum(reserved_bytes) AS b FROM tal_file_restore_attempts WHERE state IN ('reserved','receiving','stored')`,
      )?.b ?? 0;
    const cleanupBytes =
      this.db.one<{ b: number | null }>(`SELECT sum(size_bytes) AS b FROM tal_file_cleanup_queue`)?.b ?? 0;
    const derivativeBytes =
      this.db.one<{ b: number | null }>(
        `SELECT sum(size_bytes) AS b FROM tal_file_derivatives WHERE state IN ('staging','active')`,
      )?.b ?? 0;
    const indexedBytes =
      this.db.one<{ b: number | null }>(`SELECT sum(byte_length) AS b FROM tal_file_chunks WHERE published = 1`)?.b ?? 0;
    const missingCount =
      this.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_versions WHERE state = 'missing'`)?.c ?? 0;

    return {
      committed_bytes: committedBytes,
      reserved_bytes: (uploadRes.b ?? 0) + restoreRes,
      reserved_files: uploadRes.f ?? 0,
      reserved_versions: uploadRes.v ?? 0,
      cleanup_bytes: cleanupBytes,
      derivative_bytes: derivativeBytes,
      indexed_bytes: indexedBytes,
      file_count: fileCount,
      version_count: versionCount,
      missing_count: missingCount,
    };
  }

  /** Checks whether incremental accounting matches deterministic recomputation exactly. */
  checkLedgerConsistency(): LedgerConsistencyReport {
    const row = this.ensureRow();
    const actual: LedgerSnapshot = {
      committed_bytes: row.committed_bytes,
      reserved_bytes: row.reserved_bytes,
      reserved_files: row.reserved_files,
      reserved_versions: row.reserved_versions,
      cleanup_bytes: row.cleanup_bytes,
      derivative_bytes: row.derivative_bytes,
      indexed_bytes: row.indexed_bytes,
      file_count: row.file_count,
      version_count: row.version_count,
      missing_count: row.missing_count,
    };
    const expected = this.computeExpectedLedger();
    const mismatches: string[] = [];
    for (const key of Object.keys(expected) as (keyof LedgerSnapshot)[]) {
      if (actual[key] < 0) mismatches.push(`${key}: negative (${actual[key]})`);
      if (actual[key] !== expected[key]) {
        mismatches.push(`${key}: actual=${actual[key]} expected=${expected[key]}`);
      }
    }
    return { ok: mismatches.length === 0, actual, expected, mismatches };
  }

  /** Recomputes all counters from durable SQLite tables for deterministic repair. */
  recomputeLedger(inTransaction = false): UsageLedgerRow {
    const run = (): UsageLedgerRow => {
      this.ensureRow();
      const expected = this.computeExpectedLedger();
      this.db.run(
        `UPDATE tal_file_usage
         SET committed_bytes = ?,
             reserved_bytes = ?,
             reserved_files = ?,
             reserved_versions = ?,
             cleanup_bytes = ?,
             derivative_bytes = ?,
             indexed_bytes = ?,
             file_count = ?,
             version_count = ?,
             missing_count = ?
         WHERE id = 1`,
        expected.committed_bytes,
        expected.reserved_bytes,
        expected.reserved_files,
        expected.reserved_versions,
        expected.cleanup_bytes,
        expected.derivative_bytes,
        expected.indexed_bytes,
        expected.file_count,
        expected.version_count,
        expected.missing_count,
      );
      return this.ensureRow();
    };
    return inTransaction ? run() : this.db.transaction(run);
  }

  report(configured: boolean): FileUsageReport {
    const cfg = this.fileSettings();
    const row = this.ensureRow();
    const day = this.todayUtc();
    const ops = this.daily(day);
    const jobCounts = this.jobs.counts();
    const cleanupStats = this.jobs.pendingCleanupStats();
    const totalManaged = this.totalManagedBytes(row);
    const warnings: string[] = [];

    if (!configured) warnings.push("r2_not_configured");
    if (configured && !cfg.enabled) warnings.push("files_disabled");
    if (row.degraded === 1) warnings.push("storage_degraded");
    if (totalManaged >= cfg.maxStorageBytes * 0.85) warnings.push("storage_near_limit");
    if (row.indexed_bytes >= FILE_LIMITS.maxAggregateIndexBytes * 0.85) warnings.push("index_near_limit");
    if (row.missing_count > 0) warnings.push("missing_content");
    if (row.orphan_count > 0) warnings.push("orphan_objects");
    if (jobCounts.failed > 0) warnings.push("failed_jobs");

    return {
      day,
      configured,
      enabled: cfg.enabled,
      degraded: row.degraded === 1,
      storage: {
        committed_bytes: row.committed_bytes,
        reserved_bytes: row.reserved_bytes,
        cleanup_bytes: row.cleanup_bytes,
        derivative_bytes: row.derivative_bytes,
        total_managed_bytes: totalManaged,
        limit_bytes: cfg.maxStorageBytes,
        file_count: row.file_count,
        max_files: FILE_LIMITS.maxFiles,
        version_count: row.version_count,
        max_versions: FILE_LIMITS.maxVersions,
        reserved_files: row.reserved_files,
        reserved_versions: row.reserved_versions,
        active_uploads: this.activeTransferCount(),
        max_active_uploads: FILE_LIMITS.maxActiveUploads,
      },
      index: {
        indexed_bytes: row.indexed_bytes,
        limit_bytes: FILE_LIMITS.maxAggregateIndexBytes,
        indexing_available: this.indexingAvailable(),
      },
      today: {
        upload_bytes: ops.upload_bytes,
        upload_bytes_limit: FILE_LIMITS.maxUploadBytesPerDay,
        class_a_ops: ops.class_a_ops,
        class_a_ops_limit: cfg.maxClassAOpsPerDay,
        class_b_ops: ops.class_b_ops,
        class_b_ops_limit: cfg.maxClassBOpsPerDay,
        processing_jobs: ops.processing_jobs,
        processing_jobs_limit: cfg.maxProcessingJobsPerDay,
      },
      health: {
        last_storage_ok_at: row.last_storage_ok_at,
        last_reconcile_at: row.last_reconcile_at,
        pending_jobs: jobCounts.pending,
        failed_jobs: jobCounts.failed,
        pending_cleanup_objects: cleanupStats.count,
        missing_versions: row.missing_count,
        orphan_objects: row.orphan_count,
      },
      warnings,
      dashboard_url: "https://dash.cloudflare.com/?to=/:account/r2/overview",
      note: "Local estimates tracked by Talorys, not an authoritative Cloudflare bill. R2 requires its own subscription; account-wide usage above included allowances may incur charges.",
    };
  }
}
