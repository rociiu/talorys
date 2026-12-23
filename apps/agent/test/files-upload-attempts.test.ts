import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FILE_BACKUP_FORMAT, FILE_BACKUP_VERSION, FILE_LIMITS } from "@talorys/shared";
import { inAgent } from "./helpers";
import { MemoryFileStorage } from "../src/files/storage";
import { FileQuotaService } from "../src/files/quota";
import { FileJobRepository } from "../src/db/repositories/file-jobs";
import { FileRepository } from "../src/db/repositories/files";
import { FileUploadService } from "../src/files/uploads";
import { FileBackupService } from "../src/files/backup";
import { createVerifiedUploadStream } from "../src/files/security";

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function resetFileTables() {
  return inAgent((a) => {
    const db = a.services.db;
    db.transaction(() => {
      db.run(`UPDATE tal_files SET current_version_id = NULL`);
      db.run(`UPDATE tal_folders SET parent_id = NULL`);
      for (const table of [
        "tal_message_citations",
        "tal_message_files",
        "tal_task_files",
        "tal_project_files",
        "tal_note_files",
        "tal_file_export_pins",
        "tal_file_cleanup_queue",
        "tal_file_ops_daily",
        "tal_file_chunks",
        "tal_file_documents",
        "tal_file_derivatives",
        "tal_file_jobs",
        "tal_file_restore_targets",
        "tal_file_restore_attempts",
        "tal_file_upload_attempts",
        "tal_file_uploads",
        "tal_file_versions",
        "tal_files",
        "tal_folders",
      ]) {
        db.run(`DELETE FROM ${table}`);
      }
      a.services.settings.update({
        files: {
          enabled: true,
          autoExtract: false,
          maxStorageBytes: FILE_LIMITS.maxStorageBytes,
          maxClassAOpsPerDay: FILE_LIMITS.maxClassAOpsPerDay,
          maxClassBOpsPerDay: FILE_LIMITS.maxClassBOpsPerDay,
          maxProcessingJobsPerDay: FILE_LIMITS.maxProcessingJobsPerDay,
        },
      });
      a.services.files.quota.recomputeLedger(true);
      db.run(`UPDATE tal_file_usage SET degraded = 0 WHERE id = 1`);
    });
  });
}

const initInput = (idempotency_key: string, name: string, size_bytes: number) => ({
  idempotency_key,
  name,
  size_bytes,
  mime_type: "text/plain",
  folder_id: null,
  description: "",
  request_extraction: false,
  acknowledged_ai_processing: false,
});

describe("P2: Deterministic upload and restore attempt settlement (no dangling receiving attempts)", () => {
  beforeEach(async () => {
    await resetFileTables();
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
    });
  });

  it("handles missing body, empty body, locked/invalid streams, and post-claim stream init failure on uploads without dangling attempts", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("upload-attempt-test");
      const fakeNow = Date.parse("2026-06-01T12:00:00.000Z");
      const nowMs = () => fakeNow;

      let failStreamInitOnce: Error | null = null;
      const filesRepo = new FileRepository(db);
      const jobRepo = new FileJobRepository(db, nowMs);
      const quota = new FileQuotaService(db, a.services.settings, jobRepo, nowMs);
      const uploads = new FileUploadService({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        isEnabled: () => true,
        getFileDetail: (id) => a.services.files.getDetail(id),
        createUploadStream: (source, expectedBytes, maxBytes) => {
          if (failStreamInitOnce) {
            const err = failStreamInitOnce;
            failStreamInitOnce = null;
            throw err;
          }
          return createVerifiedUploadStream(source, expectedBytes, maxBytes);
        },
        nowMs,
      });

      const payload = new TextEncoder().encode("deterministic-upload-payload");
      const sess = uploads.init(initInput("attempt-precond-1", "doc.txt", payload.byteLength));
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 1. Missing request body (null): rejected pre-claim, no attempt created, no cleanup queued, upload stays reserved.
      await expect(uploads.transferContent(sess.id, null)).rejects.toThrow(/required/i);
      expect(uploads.get(sess.id).state).toBe("reserved");
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_upload_attempts WHERE upload_id = ?`, sess.id)?.n).toBe(0);
      expect(jobRepo.pendingCleanupStats().count).toBe(0);
      expect(quota.ledger().degraded).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 2. Content-Length: 0 (empty body header): rejected pre-claim, upload stays reserved.
      await expect(
        uploads.transferContent(sess.id, streamFrom(new Uint8Array(0)), { contentLengthHeader: "0" }),
      ).rejects.toThrow(/does not match/i);
      expect(uploads.get(sess.id).state).toBe("reserved");
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_upload_attempts WHERE upload_id = ?`, sess.id)?.n).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 3. Invalid non-ReadableStream body: rejected pre-claim.
      await expect(uploads.transferContent(sess.id, {} as unknown as ReadableStream<Uint8Array>)).rejects.toThrow(/required/i);
      expect(uploads.get(sess.id).state).toBe("reserved");
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_upload_attempts WHERE upload_id = ?`, sess.id)?.n).toBe(0);

      // 4. Already locked stream: rejected pre-claim, upload stays reserved.
      const lockedStream = streamFrom(payload);
      const heldReader = lockedStream.getReader();
      try {
        await expect(uploads.transferContent(sess.id, lockedStream)).rejects.toThrow(/locked/i);
        expect(uploads.get(sess.id).state).toBe("reserved");
        expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_upload_attempts WHERE upload_id = ?`, sess.id)?.n).toBe(0);
      } finally {
        await heldReader.cancel();
        heldReader.releaseLock();
      }

      // 5. Post-claim stream initialization failure: settles attempt immediately (NOT stuck in receiving!),
      //    does NOT enqueue cleanup (put never started!), does NOT mark storage degraded, keeps upload retryable!
      failStreamInitOnce = new Error("Simulated FixedLengthStream constructor failure");
      await expect(uploads.transferContent(sess.id, streamFrom(payload))).rejects.toThrow(/could not be initialized/i);
      expect(uploads.get(sess.id).state).toBe("reserved");
      const gen1 = db.one<{ state: string; claim_generation: number }>(
        `SELECT state, claim_generation FROM tal_file_upload_attempts WHERE upload_id = ?`,
        sess.id,
      );
      expect(gen1).toEqual({ state: "failed", claim_generation: 1 });
      expect(jobRepo.pendingCleanupStats().count).toBe(0);
      expect(quota.ledger().cleanup_bytes).toBe(0);
      expect(quota.ledger().degraded).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 6. Immediate R2 write failure: settles attempt failed, enqueues cleanup (putStarted=true), keeps upload retryable.
      storage.faults.failNextPut = new Error("Simulated immediate R2 put rejection");
      await expect(uploads.transferContent(sess.id, streamFrom(payload))).rejects.toThrow(/Storage transfer failed/i);
      expect(uploads.get(sess.id).state).toBe("reserved");
      expect(jobRepo.pendingCleanupStats().count).toBe(1);
      expect(quota.ledger().degraded).toBe(1);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 7. Mid-stream interruption: cancels reader/writer, settles attempt failed, keeps upload retryable.
      let midStreamCancelled = false;
      const brokenStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.subarray(0, 5));
        },
        pull(controller) {
          controller.error(new Error("Client connection reset mid-stream"));
        },
        cancel() {
          midStreamCancelled = true;
        },
      });
      await expect(uploads.transferContent(sess.id, brokenStream)).rejects.toThrow(/Storage transfer failed/i);
      expect(uploads.get(sess.id).state).toBe("reserved");
      expect(brokenStream.locked).toBe(false);
      // Either cancelled or errored, no dangling receiving attempts exist.
      const stillReceiving = db.one<{ n: number }>(
        `SELECT count(*) AS n FROM tal_file_upload_attempts WHERE upload_id = ? AND state = 'receiving'`,
        sess.id,
      )?.n;
      expect(stillReceiving).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);
      void midStreamCancelled;

      // 8. Legitimate retry after all those failures succeeds cleanly with monotonic generation 4!
      const stored = await uploads.transferContent(sess.id, streamFrom(payload), {
        contentLengthHeader: String(payload.byteLength),
      });
      expect(stored.state).toBe("stored");
      const maxGen = db.one<{ g: number }>(
        `SELECT max(claim_generation) AS g FROM tal_file_upload_attempts WHERE upload_id = ?`,
        sess.id,
      )?.g;
      expect(maxGen).toBe(4);
      const completed = await uploads.complete(sess.id);
      expect(completed.upload.state).toBe("completed");
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("handles empty stream, short stream, oversized stream, session revocation, and concurrent cancellation with exact quota consistency", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("upload-terminal-test");
      const filesRepo = new FileRepository(db);
      const jobRepo = new FileJobRepository(db);
      const quota = new FileQuotaService(db, a.services.settings, jobRepo);
      const uploads = new FileUploadService({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        isEnabled: () => true,
        getFileDetail: (id) => a.services.files.getDetail(id),
      });

      const payload = new TextEncoder().encode("0123456789abcdefghij");

      // 1. Empty 0-byte stream (no Content-Length header) -> fails terminally, releases reservation & active slot.
      const uEmpty = uploads.init(initInput("term-empty", "empty.txt", payload.byteLength));
      await expect(uploads.transferContent(uEmpty.id, streamFrom(new Uint8Array(0)))).rejects.toThrow(/ended early/i);
      expect(uploads.get(uEmpty.id).state).toBe("failed");
      expect(quota.activeUploadCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 2. Short stream (no Content-Length header) -> fails terminally, releases reservation & slot.
      const uShort = uploads.init(initInput("term-short", "short.txt", payload.byteLength));
      await expect(uploads.transferContent(uShort.id, streamFrom(payload.subarray(0, 5)))).rejects.toThrow(/ended early/i);
      expect(uploads.get(uShort.id).state).toBe("failed");
      expect(quota.activeUploadCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 3. Oversized stream (no Content-Length header) -> fails terminally, releases reservation & slot.
      const uOver = uploads.init(initInput("term-over", "over.txt", 5));
      await expect(uploads.transferContent(uOver.id, streamFrom(payload))).rejects.toThrow(/exceeded/i);
      expect(uploads.get(uOver.id).state).toBe("failed");
      expect(quota.activeUploadCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 4. Session revocation during upload -> fails terminally, releases reservation once, enqueues cleanup.
      const uRevoked = uploads.init(initInput("term-revoked", "revoked.txt", payload.byteLength));
      await expect(
        uploads.transferContent(uRevoked.id, streamFrom(payload), {
          contentLengthHeader: String(payload.byteLength),
          isSessionValid: async () => false,
        }),
      ).rejects.toThrow(/revoked/i);
      expect(uploads.get(uRevoked.id).state).toBe("failed");
      expect(quota.activeUploadCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 5. Concurrent cancellation during transfer -> no duplicate quota adjustments.
      const uCancel = uploads.init(initInput("term-cancel", "cancel.txt", payload.byteLength));
      let releasePut!: () => void;
      const putEntered = new Promise<void>((resolve) => {
        storage.faults.afterPutWrite = async () => {
          resolve();
          await new Promise<void>((r) => {
            releasePut = r;
          });
        };
      });
      const transferP = uploads.transferContent(uCancel.id, streamFrom(payload), {
        contentLengthHeader: String(payload.byteLength),
      });
      await putEntered;
      uploads.cancel(uCancel.id);
      storage.faults.afterPutWrite = undefined;
      releasePut();
      await expect(transferP).rejects.toThrow(/cancelled|superseded/i);
      expect(uploads.get(uCancel.id).state).toBe("cancelled");
      expect(quota.activeUploadCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("prevents dangling restore attempts across missing/locked/broken streams, init failures, and retries with exact quota consistency", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("restore-attempt-test");
      let failStreamInitOnce: Error | null = null;
      const filesRepo = new FileRepository(db);
      const jobRepo = new FileJobRepository(db);
      const quota = new FileQuotaService(db, a.services.settings, jobRepo);
      const backup = new FileBackupService({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        isEnabled: () => true,
        createUploadStream: (source, expectedBytes, maxBytes) => {
          if (failStreamInitOnce) {
            const err = failStreamInitOnce;
            failStreamInitOnce = null;
            throw err;
          }
          return createVerifiedUploadStream(source, expectedBytes, maxBytes);
        },
      });

      const fileId = crypto.randomUUID();
      const verId = crypto.randomUUID();
      const payload = new TextEncoder().encode("verified restore payload for attempt settlement");
      const sha = sha256Hex(payload);
      const ts = "2026-06-01T10:00:00.000Z";
      backup.importManifest({
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_VERSION,
        snapshot_id: "snap-restore-attempts",
        exported_at: ts,
        metadata_only: false,
        folders: [],
        files: [{ id: fileId, folder_id: null, name: "r.txt", description: "", favorite: false, current_version_id: verId, state: "active", created_at: ts, updated_at: ts, trashed_at: null }],
        versions: [{ id: verId, file_id: fileId, version_number: 1, size_bytes: payload.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha, state: "ready", created_at: ts }],
        links: [],
        missing_versions: [],
        unverified_versions: [],
      });

      // 1. Missing body -> rejected pre-claim, zero restore attempts, zero reserved bytes.
      await expect(backup.importObject(verId, null)).rejects.toThrow(/required/i);
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_restore_attempts WHERE version_id = ?`, verId)?.n).toBe(0);
      expect(quota.activeRestoreCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 2. Locked stream -> rejected pre-claim.
      const locked = streamFrom(payload);
      const reader = locked.getReader();
      try {
        await expect(backup.importObject(verId, locked)).rejects.toThrow(/locked/i);
        expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_restore_attempts WHERE version_id = ?`, verId)?.n).toBe(0);
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }

      // 3. Post-claim stream initialization failure -> immediately settled failed, reservation released,
      //    NO cleanup enqueued (put never started!), storage NOT degraded, slot immediately free!
      failStreamInitOnce = new Error("Injected restore stream init error");
      await expect(backup.importObject(verId, streamFrom(payload))).rejects.toThrow(/could not be initialized/i);
      expect(quota.activeRestoreCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(jobRepo.pendingCleanupStats().count).toBe(0);
      expect(quota.ledger().degraded).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 4. Short stream, oversized stream, empty stream, session revocation, immediate R2 failure -> all settle cleanly!
      await expect(backup.importObject(verId, streamFrom(new Uint8Array(0)))).rejects.toThrow(/ended early/i);
      await expect(backup.importObject(verId, streamFrom(payload.subarray(0, 4)))).rejects.toThrow(/ended early/i);
      await expect(backup.importObject(verId, streamFrom(new Uint8Array(payload.byteLength + 10)))).rejects.toThrow(/exceeded/i);
      await expect(
        backup.importObject(verId, streamFrom(payload), { isSessionValid: async () => false }),
      ).rejects.toThrow(/revoked/i);
      storage.faults.failNextPut = new Error("Immediate R2 restore write failure");
      await expect(backup.importObject(verId, streamFrom(payload))).rejects.toThrow(/Storage transfer failed/i);

      expect(quota.activeRestoreCount()).toBe(0);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(
        db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_restore_attempts WHERE version_id = ? AND state = 'receiving'`, verId)?.n,
      ).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 5. Retry succeeds cleanly immediately (without waiting for lease expiration)!
      const ok = await backup.importObject(verId, streamFrom(payload), { contentLengthHeader: String(payload.byteLength) });
      expect(ok).toMatchObject({ version_id: verId, reused: false, verified: true, sha256: sha, size_bytes: payload.byteLength });
      expect(quota.ledger().committed_bytes).toBe(payload.byteLength);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });
});
