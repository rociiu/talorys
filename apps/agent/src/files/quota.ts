import { FILE_LIMITS, type FileSettings, type FileUsageReport } from "@talorys/shared";
import { type Database, now } from "../db/database";
import { AppError } from "../api/errors";
import type { SettingsService } from "../services/settings";
import type { FileJobRepository } from "../db/repositories/file-jobs";

export interface UsageLedgerRow {
  committed_bytes: number;
  reserved_bytes: number;
  cleanup_bytes: number;
  derivative_bytes: number;
  indexed_bytes: number;
  file_count: number;
  version_count: number;
  last_storage_ok_at: string | null;
  last_reconcile_at: string | null;
  reconcile_cursor: string | null;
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

function utcDay(at = new Date()): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Atomic storage, upload, index, and daily R2 operation budget accounting.
 * Cleanup operations always retain reserved headroom so garbage is never permanently stranded.
 */
export class FileQuotaService {
  constructor(
    private readonly db: Database,
    private readonly settings: SettingsService,
    private readonly jobs: FileJobRepository,
  ) {}

  private ensureRow(): UsageLedgerRow {
    const row = this.db.one<UsageLedgerRow>(`SELECT * FROM tal_file_usage WHERE id = 1`);
    if (row) return row;
    this.db.run(`INSERT OR IGNORE INTO tal_file_usage (id) VALUES (1)`);
    return this.db.one<UsageLedgerRow>(`SELECT * FROM tal_file_usage WHERE id = 1`)!;
  }

  ledger(): UsageLedgerRow {
    return this.ensureRow();
  }

  daily(day = utcDay()): DailyOpsRow {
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

  activeUploadCount(atIso = now()): number {
    return (
      this.db.one<{ n: number }>(
        `SELECT count(*) AS n FROM tal_file_uploads WHERE state IN ('reserved','receiving','stored') AND expires_at > ?`,
        atIso,
      )?.n ?? 0
    );
  }

  totalManagedBytes(row = this.ensureRow()): number {
    return Math.max(0, row.committed_bytes + row.reserved_bytes + row.cleanup_bytes + row.derivative_bytes);
  }

  indexingAvailable(additionalBytes = 0): boolean {
    const row = this.ensureRow();
    return row.indexed_bytes + additionalBytes <= FILE_LIMITS.maxAggregateIndexBytes;
  }

  /**
   * Atomically validates and reserves upload capacity (storage quota, file/version caps,
   * active upload cap, daily upload volume, and daily Class A op budget).
   */
  reserveUpload(bytes: number, opts: { isReplacement: boolean }): void {
    const cfg = this.fileSettings();
    const row = this.ensureRow();
    const day = utcDay();
    const ops = this.daily(day);

    if (bytes > FILE_LIMITS.maxOriginalBytes) {
      throw new AppError("PAYLOAD_TOO_LARGE", `File exceeds maximum size of ${FILE_LIMITS.maxOriginalBytes} bytes.`, { max_bytes: FILE_LIMITS.maxOriginalBytes }, undefined, "FILES_FILE_TOO_LARGE");
    }
    if (!opts.isReplacement && row.file_count >= FILE_LIMITS.maxFiles) {
      throw new AppError("CONFLICT", `Maximum file limit (${FILE_LIMITS.maxFiles}) reached.`, { max: FILE_LIMITS.maxFiles }, undefined, "FILES_COUNT_LIMIT");
    }
    if (row.version_count >= FILE_LIMITS.maxVersions) {
      throw new AppError("CONFLICT", `Maximum retained version limit (${FILE_LIMITS.maxVersions}) reached.`, { max: FILE_LIMITS.maxVersions }, undefined, "FILES_COUNT_LIMIT");
    }
    if (this.activeUploadCount() >= FILE_LIMITS.maxActiveUploads) {
      throw new AppError("RATE_LIMITED", `At most ${FILE_LIMITS.maxActiveUploads} uploads can be active at once.`, { max: FILE_LIMITS.maxActiveUploads }, undefined, "FILES_UPLOAD_LIMIT");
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

    this.db.run(`UPDATE tal_file_usage SET reserved_bytes = reserved_bytes + ? WHERE id = 1`, bytes);
    this.incrementDaily({ upload_bytes: bytes }, day);
  }

  /** Converts a reservation into committed storage on successful upload completion. */
  commitUpload(reservedBytes: number, actualBytes: number, opts: { isNewFile: boolean }): void {
    this.ensureRow();
    this.db.run(
      `UPDATE tal_file_usage
       SET reserved_bytes = max(0, reserved_bytes - ?),
           committed_bytes = committed_bytes + ?,
           file_count = file_count + ?,
           version_count = version_count + 1
       WHERE id = 1`,
      reservedBytes,
      actualBytes,
      opts.isNewFile ? 1 : 0,
    );
  }

  /** Releases an unused reservation (no R2 write ever started) or moves it to cleanup bytes. */
  releaseReservation(reservedBytes: number, moveToCleanupBytes = 0): void {
    this.ensureRow();
    this.db.run(
      `UPDATE tal_file_usage
       SET reserved_bytes = max(0, reserved_bytes - ?),
           cleanup_bytes = cleanup_bytes + ?
       WHERE id = 1`,
      reservedBytes,
      Math.max(0, moveToCleanupBytes),
    );
  }

  /** Moves bytes from committed/derivative into cleanup accounting when scheduling physical deletion. */
  moveCommittedToCleanup(bytes: number, opts: { filesRemoved?: number; versionsRemoved?: number; derivativeBytes?: number } = {}): void {
    this.ensureRow();
    this.db.run(
      `UPDATE tal_file_usage
       SET committed_bytes = max(0, committed_bytes - ?),
           derivative_bytes = max(0, derivative_bytes - ?),
           cleanup_bytes = cleanup_bytes + ? + ?,
           file_count = max(0, file_count - ?),
           version_count = max(0, version_count - ?)
       WHERE id = 1`,
      Math.max(0, bytes),
      Math.max(0, opts.derivativeBytes ?? 0),
      Math.max(0, bytes),
      Math.max(0, opts.derivativeBytes ?? 0),
      Math.max(0, opts.filesRemoved ?? 0),
      Math.max(0, opts.versionsRemoved ?? 0),
    );
  }

  releaseCleanupBytes(bytes: number): void {
    this.ensureRow();
    this.db.run(`UPDATE tal_file_usage SET cleanup_bytes = max(0, cleanup_bytes - ?) WHERE id = 1`, Math.max(0, bytes));
  }

  reserveDerivative(bytes: number): void {
    const cfg = this.fileSettings();
    const row = this.ensureRow();
    if (this.totalManagedBytes(row) + bytes > cfg.maxStorageBytes) {
      throw new AppError("CONFLICT", "Storage quota would be exceeded by extracted derivative.", undefined, undefined, "FILES_QUOTA_EXCEEDED");
    }
    this.db.run(`UPDATE tal_file_usage SET derivative_bytes = derivative_bytes + ? WHERE id = 1`, Math.max(0, bytes));
  }

  adjustIndexedBytes(delta: number): void {
    this.ensureRow();
    this.db.run(`UPDATE tal_file_usage SET indexed_bytes = max(0, indexed_bytes + ?) WHERE id = 1`, delta);
  }

  checkAndChargeProcessingJob(): void {
    const cfg = this.fileSettings();
    const day = utcDay();
    const ops = this.daily(day);
    if (ops.processing_jobs >= cfg.maxProcessingJobsPerDay) {
      throw new AppError(
        "RATE_LIMITED",
        `Daily document processing limit (${cfg.maxProcessingJobsPerDay}) reached.`,
        { limit: cfg.maxProcessingJobsPerDay },
        undefined,
        "FILES_PROCESSING_LIMIT",
      );
    }
    this.incrementDaily({ processing_jobs: 1 }, day);
  }

  /** Checks daily Class A/B ops for user requests. Cleanup operations bypass the user cap. */
  recordOp(kind: "class_a" | "class_b", count = 1, opts: { isCleanup?: boolean } = {}): void {
    const cfg = this.fileSettings();
    const day = utcDay();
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

  private incrementDaily(delta: Partial<Omit<DailyOpsRow, "day">>, day = utcDay()): void {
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

  recordStorageOk(atIso = now()): void {
    this.ensureRow();
    this.db.run(`UPDATE tal_file_usage SET last_storage_ok_at = ?, degraded = 0 WHERE id = 1`, atIso);
  }

  recordStorageDegraded(): void {
    this.ensureRow();
    this.db.run(`UPDATE tal_file_usage SET degraded = 1 WHERE id = 1`);
  }

  updateReconcileState(patch: { last_reconcile_at?: string; reconcile_cursor?: string | null; orphan_count?: number; missing_count?: number }): void {
    this.ensureRow();
    const current = this.ensureRow();
    this.db.run(
      `UPDATE tal_file_usage
       SET last_reconcile_at = ?, reconcile_cursor = ?, orphan_count = ?, missing_count = ?
       WHERE id = 1`,
      patch.last_reconcile_at ?? current.last_reconcile_at,
      patch.reconcile_cursor !== undefined ? patch.reconcile_cursor : current.reconcile_cursor,
      patch.orphan_count ?? current.orphan_count,
      patch.missing_count ?? current.missing_count,
    );
  }

  /** Recomputes all counters from durable SQLite tables for deterministic repair. */
  recomputeLedger(inTransaction = false): UsageLedgerRow {
    const run = (): UsageLedgerRow => {
      this.ensureRow();
      const committed =
        this.db.one<{ b: number | null; c: number }>(`SELECT sum(size_bytes) AS b, count(*) AS c FROM tal_file_versions WHERE state != 'purging'`) ?? {
          b: 0,
          c: 0,
        };
      const fileCount =
        this.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_files WHERE state IN ('active','trashed','missing')`)?.c ?? 0;
      const reserved =
        this.db.one<{ b: number | null }>(
          `SELECT sum(reservation_bytes) AS b FROM tal_file_uploads WHERE state IN ('reserved','receiving','stored')`,
        )?.b ?? 0;
      const cleanup =
        this.db.one<{ b: number | null }>(`SELECT sum(size_bytes) AS b FROM tal_file_cleanup_queue`)?.b ?? 0;
      const derivatives =
        this.db.one<{ b: number | null }>(
          `SELECT sum(size_bytes) AS b FROM tal_file_derivatives WHERE state IN ('staging','active')`,
        )?.b ?? 0;
      const indexed =
        this.db.one<{ b: number | null }>(`SELECT sum(byte_length) AS b FROM tal_file_chunks WHERE published = 1`)?.b ?? 0;
      const missing =
        this.db.one<{ c: number }>(`SELECT count(*) AS c FROM tal_file_versions WHERE state = 'missing'`)?.c ?? 0;

      this.db.run(
        `UPDATE tal_file_usage
         SET committed_bytes = ?, reserved_bytes = ?, cleanup_bytes = ?, derivative_bytes = ?,
             indexed_bytes = ?, file_count = ?, version_count = ?, missing_count = ?
         WHERE id = 1`,
        committed.b ?? 0,
        reserved,
        cleanup,
        derivatives,
        indexed,
        fileCount,
        committed.c,
        missing,
      );
      return this.ensureRow();
    };
    return inTransaction ? run() : this.db.transaction(run);
  }

  report(configured: boolean): FileUsageReport {
    const cfg = this.fileSettings();
    const row = this.ensureRow();
    const day = utcDay();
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
        active_uploads: this.activeUploadCount(),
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
