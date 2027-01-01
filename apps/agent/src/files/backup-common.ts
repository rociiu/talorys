import { createHash } from "node:crypto";
import type { Database } from "../db/database";
import type { FileRepository } from "../db/repositories/files";
import type { FileJobRepository } from "../db/repositories/file-jobs";
import type { ActivityLog } from "../services/usage";
import type { FileQuotaService } from "./quota";

export interface ImportSessionRow {
  id: string;
  snapshot_id: string;
  manifest_sha256: string;
  metadata_only: number;
  total_parts: number;
  index_json: string;
  status: "staging" | "committed" | "cancelled" | "expired" | "failed";
  summary_json: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface MultipartBackupContext {
  db: Database;
  files: FileRepository;
  jobs: FileJobRepository;
  quota: FileQuotaService;
  activity: ActivityLog;
  nowIso: () => string;
  requireWritableStorage: () => void;
  expireStaleRestoreAttemptsInternal: (atIso?: string) => number;
  resolveRestoreTarget: (fileId: string) => void;
  onCleanupScheduled?: () => void;
  onScheduleChanged?: () => void;
}

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function expireStaleBackupSessionsInternal(ctx: MultipartBackupContext, atIso = ctx.nowIso()): number {
  let count = 0;
  const expiredExports = ctx.db.all<{ snapshot_id: string; pin_id: string | null }>(
    `SELECT snapshot_id, pin_id FROM tal_file_export_sessions WHERE status = 'active' AND expires_at <= ? LIMIT 50`,
    atIso,
  );
  for (const exp of expiredExports) {
    ctx.db.run(
      `UPDATE tal_file_export_sessions SET status = 'expired', updated_at = ? WHERE snapshot_id = ? AND status = 'active'`,
      atIso,
      exp.snapshot_id,
    );
    if (exp.pin_id) {
      ctx.db.run(`DELETE FROM tal_file_export_pins WHERE snapshot_id = ?`, exp.pin_id);
    }
    count++;
  }
  // Retain completed, cancelled and invalidated snapshots only through their pin deadline.
  ctx.db.run(
    `DELETE FROM tal_file_export_sessions WHERE snapshot_id IN (
       SELECT snapshot_id FROM tal_file_export_sessions
       WHERE status IN ('completed','cancelled','expired','invalidated') AND expires_at <= ? LIMIT 50
     )`,
    atIso,
  );
  const expiredImports = ctx.db.run(
    `DELETE FROM tal_file_import_sessions WHERE status IN ('staging','committed') AND expires_at <= ?`,
    atIso,
  ).changes;
  count += expiredImports;
  return count;
}
