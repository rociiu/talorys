import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FILE_LIMITS } from "@talorys/shared";
import { inAgent } from "./helpers";
import { MemoryFileStorage } from "../src/files/storage";
import { FileQuotaService } from "../src/files/quota";
import { FileJobRepository } from "../src/db/repositories/file-jobs";
import { FileUploadService } from "../src/files/uploads";
import { DocumentProcessor } from "../src/files/processing";
import { FileJobsService } from "../src/files/jobs";
import { FileBackupService } from "../src/files/backup";
import { FileRepository } from "../src/db/repositories/files";
import { FileLinkRepository } from "../src/db/repositories/file-links";

const initInput = (
  input: { idempotency_key: string; name: string; size_bytes: number; mime_type: string; replace_file_id?: string; expected_file_revision?: number },
) => ({
  folder_id: null,
  description: "",
  request_extraction: false,
  acknowledged_ai_processing: false,
  ...input,
});

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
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
    });
  });
}

describe("P1: Exact, idempotent storage quota accounting & state-machine invariants", () => {
  beforeEach(async () => {
    await resetFileTables();
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
      a.services.settings.update({
        files: { ...a.services.settings.get().files, maxStorageBytes: FILE_LIMITS.maxStorageBytes, enabled: true },
      });
    });
  });

  it("handles cancelled upload + late R2 success/failure, duplicate cleanup enqueue with delta growth, and duplicate completion idempotently", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("quota-inst");
      let fakeNow = Date.parse("2026-06-01T12:00:00.000Z");
      const nowMs = () => fakeNow;

      const filesRepo = new FileRepository(db);
      const linksRepo = new FileLinkRepository(db);
      const jobRepo = new FileJobRepository(db, nowMs);
      const quota = new FileQuotaService(db, a.services.settings, jobRepo, nowMs);
      const uploads = new FileUploadService({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        isEnabled: () => a.services.settings.get().files.enabled,
        getFileDetail: (id) => a.services.files.getDetail(id),
        nowMs,
      });

      // 1. Delta-based cleanup accounting: 10 MiB -> repeated 10 MiB (delta 0) -> grows to 20 MiB (delta +10 MiB) -> duplicate complete releases strictly once!
      const tenMiB = 10 * 1024 * 1024;
      const twentyMiB = 20 * 1024 * 1024;
      const key = "talorys/quota-inst/originals/f1/v1/a1";

      const r1 = quota.enqueueCleanup(key, "first", tenMiB);
      expect(r1).toEqual({ inserted: true, previousBytes: 0, sizeBytes: tenMiB, deltaBytes: tenMiB });
      expect(quota.ledger().cleanup_bytes).toBe(tenMiB);

      const r2 = quota.enqueueCleanup(key, "duplicate_same", tenMiB);
      expect(r2).toEqual({ inserted: false, previousBytes: tenMiB, sizeBytes: tenMiB, deltaBytes: 0 });
      expect(quota.ledger().cleanup_bytes).toBe(tenMiB);

      const r3 = quota.enqueueCleanup(key, "duplicate_smaller", 5 * 1024 * 1024);
      expect(r3.deltaBytes).toBe(0);
      expect(quota.ledger().cleanup_bytes).toBe(tenMiB);

      const r4 = quota.enqueueCleanup(key, "grew", twentyMiB);
      expect(r4).toEqual({ inserted: false, previousBytes: tenMiB, sizeBytes: twentyMiB, deltaBytes: tenMiB });
      expect(quota.ledger().cleanup_bytes).toBe(twentyMiB);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Duplicate cleanup completion releases 20 MiB strictly once.
      const c1 = quota.completeCleanup(key);
      expect(c1).toEqual({ completed: true, releasedBytes: twentyMiB });
      expect(quota.ledger().cleanup_bytes).toBe(0);
      const c2 = quota.completeCleanup(key);
      expect(c2).toEqual({ completed: false, releasedBytes: 0 });
      expect(quota.ledger().cleanup_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 2. Cancelled upload followed by late R2 write SUCCESS:
      const bytes1 = new TextEncoder().encode("late success payload 1234567890");
      const up1 = uploads.init(
        initInput({
          idempotency_key: "late-ok-1",
          name: "late-ok.txt",
          size_bytes: bytes1.byteLength,
          mime_type: "text/plain",
        }),
      );
      expect(quota.ledger().reserved_bytes).toBe(bytes1.byteLength);
      expect(quota.ledger().reserved_files).toBe(1);
      expect(quota.ledger().reserved_versions).toBe(1);

      let releasePut!: () => void;
      const putStarted = new Promise<void>((resolve) => {
        storage.faults.afterPutWrite = async () => {
          resolve();
          await new Promise<void>((r) => {
            releasePut = r;
          });
        };
      });

      const transferPromise = uploads.transferContent(up1.id, streamFrom(bytes1), {
        contentLengthHeader: String(bytes1.byteLength),
      });
      await putStarted;
      // Owner cancels WHILE R2 put is still settling!
      uploads.cancel(up1.id);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.ledger().reserved_files).toBe(0);
      expect(quota.ledger().reserved_versions).toBe(0);
      expect(quota.ledger().cleanup_bytes).toBe(bytes1.byteLength);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Late R2 put completes -> must NOT double-count cleanup_bytes or leak reservations!
      storage.faults.afterPutWrite = undefined;
      releasePut();
      await expect(transferPromise).rejects.toThrow(/cancelled/i);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.ledger().cleanup_bytes).toBe(bytes1.byteLength);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 3. Cancelled upload followed by late R2 write FAILURE:
      const bytes2 = new TextEncoder().encode("late failure payload");
      const up2 = uploads.init(
        initInput({
          idempotency_key: "late-fail-1",
          name: "late-fail.txt",
          size_bytes: bytes2.byteLength,
          mime_type: "text/plain",
        }),
      );
      let rejectPut!: (err: Error) => void;
      const put2Started = new Promise<void>((resolve) => {
        storage.faults.afterPutWrite = async () => {
          resolve();
          await new Promise<void>((_, rej) => {
            rejectPut = rej;
          });
        };
      });
      const transfer2 = uploads.transferContent(up2.id, streamFrom(bytes2), {
        contentLengthHeader: String(bytes2.byteLength),
      });
      await put2Started;
      uploads.cancel(up2.id);
      storage.faults.afterPutWrite = undefined;
      rejectPut(new Error("Simulated R2 write error"));
      await expect(transfer2).rejects.toThrow();
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.ledger().cleanup_bytes).toBe(bytes1.byteLength + bytes2.byteLength);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 4. Cleanup failure followed by retry releases exact bytes once.
      const processor = new DocumentProcessor({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        getConverter: () => null,
        isEnabled: () => true,
        nowMs,
      });
      const jobsService = new FileJobsService({
        db,
        settings: a.services.settings,
        files: filesRepo,
        links: linksRepo,
        jobs: jobRepo,
        quota,
        processor,
        uploads,
        activity: a.services.activity,
        getStorage: () => storage,
        scheduler: { schedule: async () => "s1", cancel: async () => {}, exists: async () => true },
        nowMs,
      });

      storage.faults.failNextDelete = new Error("R2 transient delete error");
      const failDrain = await jobsService.drainCleanupQueue();
      expect(failDrain.failed).toBe(1);
      expect(failDrain.cleaned).toBe(1); // second key succeeded
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Advance clock past 60s cleanup retry backoff -> remaining key deletes cleanly!
      fakeNow += 65_000;
      const retryDrain = await jobsService.drainCleanupQueue();
      expect(retryDrain.cleaned).toBe(1);
      expect(quota.ledger().cleanup_bytes).toBe(0);
      expect(quota.totalManagedBytes()).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("never corrupts unrelated derivatives on derivative reservation or R2 write failure, and enforces file/version/storage caps under concurrent operations", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("deriv-inst");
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
      const processor = new DocumentProcessor({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        getConverter: () => null,
        isEnabled: () => true,
      });

      // Upload & extract file A so there is an active derivative tracked in derivative_bytes.
      const textA = "Alpha document content with enough text for a derivative.";
      const bytesA = new TextEncoder().encode(textA);
      const upA = uploads.init(initInput({ idempotency_key: "fA", name: "a.md", size_bytes: bytesA.byteLength, mime_type: "text/markdown" }));
      await uploads.transferContent(upA.id, streamFrom(bytesA));
      const compA = await uploads.complete(upA.id);
      processor.requestExtraction(compA.file.id);
      const [jobA] = jobRepo.claimDue("w1");
      expect((await processor.executeJob(jobA!, "w1")).status).toBe("completed");
      const activeDerivBytes = quota.ledger().derivative_bytes;
      expect(activeDerivBytes).toBe(bytesA.byteLength);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Upload file B, then tighten storage quota so file B's derivative reservation MUST fail.
      const textB = "Beta document content that is larger than remaining quota headroom!!";
      const bytesB = new TextEncoder().encode(textB);
      const upB = uploads.init(initInput({ idempotency_key: "fB", name: "b.md", size_bytes: bytesB.byteLength, mime_type: "text/markdown" }));
      await uploads.transferContent(upB.id, streamFrom(bytesB));
      const compB = await uploads.complete(upB.id);

      const MIN_QUOTA = 10 * 1024 * 1024;
      // Add a ready anchor file occupying most of the 10 MiB minimum configurable quota so headroom is exact.
      const anchorFileId = crypto.randomUUID();
      const anchorVerId = crypto.randomUUID();
      const anchorBytes = MIN_QUOTA - quota.totalManagedBytes() - 10;
      const tsAnchor = new Date().toISOString();
      db.transaction(() => {
        db.run(
          `INSERT INTO tal_files (id, name, name_key, current_version_id, state, created_at, updated_at) VALUES (?, 'anchor.bin', 'anchor.bin', ?, 'active', ?, ?)`,
          anchorFileId,
          anchorVerId,
          tsAnchor,
          tsAnchor,
        );
        db.run(
          `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, state, created_at)
           VALUES (?, ?, 1, ?, ?, 'application/octet-stream', 'application/octet-stream', 'ready', ?)`,
          anchorVerId,
          anchorFileId,
          `talorys/deriv-inst/originals/${anchorFileId}/${anchorVerId}/a`,
          anchorBytes,
          tsAnchor,
        );
        quota.recomputeLedger(true);
      });
      a.services.settings.update({ files: { ...a.services.settings.get().files, maxStorageBytes: MIN_QUOTA } });

      processor.requestExtraction(compB.file.id);
      const [jobB] = jobRepo.claimDue("w2");
      const outB = await processor.executeJob(jobB!, "w2");
      expect(outB).toEqual({ status: "settled", jobStatus: "failed" });
      // CRITICAL: file A's derivative_bytes MUST remain completely untouched, and cleanup_bytes MUST be 0!
      expect(quota.ledger().derivative_bytes).toBe(activeDerivBytes);
      expect(quota.ledger().cleanup_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Restore generous quota; now fail R2 put during derivative write -> ONLY file B's staging derivative moves to cleanup!
      a.services.settings.update({ files: { ...a.services.settings.get().files, maxStorageBytes: FILE_LIMITS.maxStorageBytes } });
      const retriedJobB = processor.retryExtractionJob(jobB!.id)!;
      expect(retriedJobB.generation).toBe(2);
      const [claimedB2] = jobRepo.claimDue("w3");
      storage.faults.failNextPut = new Error("R2 derivative write failed");
      const outB2 = await processor.executeJob(claimedB2!, "w3");
      expect(outB2).toEqual({ status: "settled", jobStatus: "retry_scheduled" });
      expect(quota.ledger().derivative_bytes).toBe(activeDerivBytes);
      expect(quota.ledger().cleanup_bytes).toBe(bytesB.byteLength);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Concurrent uploads near storage limit & storage quota lowered while uploads are active:
      const currentTotal = quota.totalManagedBytes();
      const targetLimit = Math.max(MIN_QUOTA, currentTotal + 100);
      a.services.settings.update({ files: { ...a.services.settings.get().files, maxStorageBytes: targetLimit } });
      const headroom = targetLimit - currentTotal;
      const u1 = uploads.init(initInput({ idempotency_key: "near-1", name: "n1.txt", size_bytes: Math.max(70, headroom - 30), mime_type: "text/plain" }));
      expect(() =>
        uploads.init(initInput({ idempotency_key: "near-2", name: "n2.txt", size_bytes: 40, mime_type: "text/plain" })),
      ).toThrow(/Storage quota/);

      // Lower quota below active reservation, then complete u1 -> exact ledger with zero negative values!
      a.services.settings.update({ files: { ...a.services.settings.get().files, maxStorageBytes: MIN_QUOTA } });
      const b70 = new Uint8Array(Math.max(70, headroom - 30)).fill(65);
      await uploads.transferContent(u1.id, streamFrom(b70));
      await uploads.complete(u1.id);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Atomic file-count and version-count reservation caps:
      a.services.settings.update({ files: { ...a.services.settings.get().files, maxStorageBytes: FILE_LIMITS.maxStorageBytes } });
      db.run(`UPDATE tal_file_usage SET file_count = ? WHERE id = 1`, FILE_LIMITS.maxFiles - 1);
      const uCap = uploads.init(initInput({ idempotency_key: "cap-f1", name: "cap1.txt", size_bytes: 10, mime_type: "text/plain" }));
      expect(() =>
        uploads.init(initInput({ idempotency_key: "cap-f2", name: "cap2.txt", size_bytes: 10, mime_type: "text/plain" })),
      ).toThrow(/Maximum file limit/);
      // Replacement does NOT consume an extra file slot, only a version slot!
      const uRep = uploads.init(
        initInput({
          idempotency_key: "cap-rep",
          name: "a.md",
          size_bytes: 10,
          mime_type: "text/markdown",
          replace_file_id: compA.file.id,
          expected_file_revision: compA.file.revision,
        }),
      );
      uploads.cancel(uCap.id);
      uploads.cancel(uRep.id);

      // Version-count cap enforcement:
      db.run(`UPDATE tal_file_usage SET file_count = 3, version_count = ? WHERE id = 1`, FILE_LIMITS.maxVersions - 1);
      const uVer = uploads.init(initInput({ idempotency_key: "cap-v1", name: "v1.txt", size_bytes: 10, mime_type: "text/plain" }));
      expect(() =>
        uploads.init(
          initInput({
            idempotency_key: "cap-v2",
            name: "a.md",
            size_bytes: 10,
            mime_type: "text/markdown",
            replace_file_id: compA.file.id,
            expected_file_revision: compA.file.revision,
          }),
        ),
      ).toThrow(/Maximum retained version limit/);
      uploads.cancel(uVer.id);
    });
  });

  it("maintains exact storage ledger invariants across randomized sequences of reserve/transfer/cancel/expire/retry/commit/trash/restore/purge/reconcile", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("fuzz-inst");
      let fakeNow = Date.parse("2026-07-01T00:00:00.000Z");
      const nowMs = () => fakeNow;

      const filesRepo = new FileRepository(db);
      const linksRepo = new FileLinkRepository(db);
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
        nowMs,
      });
      const processor = new DocumentProcessor({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        getConverter: () => null,
        isEnabled: () => true,
        nowMs,
      });
      const backup = new FileBackupService({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        isEnabled: () => true,
        nowMs,
      });
      const jobsService = new FileJobsService({
        db,
        settings: a.services.settings,
        files: filesRepo,
        links: linksRepo,
        jobs: jobRepo,
        quota,
        processor,
        uploads,
        getBackup: () => backup,
        activity: a.services.activity,
        getStorage: () => storage,
        scheduler: { schedule: async () => "s", cancel: async () => {}, exists: async () => true },
        nowMs,
      });

      // Deterministic PRNG (Mulberry32) so any failure is 100% reproducible.
      let seed = 0x517cc1b7;
      const rand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]!;

      const activeUploadIds: { id: string; size: number; transferred: boolean }[] = [];
      const activeFiles: { id: string; revision: number; trashed: boolean }[] = [];
      let seq = 0;

      for (let step = 0; step < 120; step++) {
        const op = rand();
        try {
          if (op < 0.24) {
            // Reserve new upload or replacement upload
            const size = 20 + Math.floor(rand() * 200);
            const replaceCandidate = activeFiles.find((f) => !f.trashed && rand() < 0.35);
            const sess = uploads.init(
              initInput({
                idempotency_key: `fuzz-${++seq}`,
                name: replaceCandidate ? `rep-${seq}.txt` : `file-${seq}.txt`,
                size_bytes: size,
                mime_type: "text/plain",
                ...(replaceCandidate ? { replace_file_id: replaceCandidate.id, expected_file_revision: replaceCandidate.revision } : {}),
              }),
            );
            activeUploadIds.push({ id: sess.id, size, transferred: false });
          } else if (op < 0.44 && activeUploadIds.length > 0) {
            // Transfer content (sometimes injecting R2 put error or size mismatch)
            const u = pick(activeUploadIds);
            if (rand() < 0.2) storage.faults.failNextPut = new Error("Injected put fault");
            const payload = new Uint8Array(rand() < 0.1 ? u.size + 5 : u.size).fill(97 + (step % 26));
            await uploads.transferContent(u.id, streamFrom(payload), { contentLengthHeader: String(payload.byteLength) });
            u.transferred = true;
          } else if (op < 0.60 && activeUploadIds.length > 0) {
            // Commit upload
            const idx = Math.floor(rand() * activeUploadIds.length);
            const u = activeUploadIds[idx]!;
            const res = await uploads.complete(u.id);
            activeUploadIds.splice(idx, 1);
            const existing = activeFiles.find((f) => f.id === res.file.id);
            if (existing) existing.revision = res.file.revision;
            else activeFiles.push({ id: res.file.id, revision: res.file.revision, trashed: false });
          } else if (op < 0.70 && activeUploadIds.length > 0) {
            // Cancel upload
            const idx = Math.floor(rand() * activeUploadIds.length);
            const u = activeUploadIds[idx]!;
            uploads.cancel(u.id);
            activeUploadIds.splice(idx, 1);
          } else if (op < 0.78) {
            // Advance clock & expire stale uploads
            fakeNow += 35 * 60_000;
            uploads.expireStale();
            // Prune expired local tracking
            for (let i = activeUploadIds.length - 1; i >= 0; i--) {
              const s = uploads.get(activeUploadIds[i]!.id);
              if (s.state !== "reserved" && s.state !== "receiving" && s.state !== "stored") {
                activeUploadIds.splice(i, 1);
              }
            }
          } else if (op < 0.85 && activeFiles.length > 0) {
            // Trash or restore
            const f = pick(activeFiles);
            if (!f.trashed) {
              const tr = filesRepo.trash(f.id, f.revision);
              f.revision = tr.revision;
              f.trashed = true;
            } else {
              const re = filesRepo.restore(f.id, f.revision);
              f.revision = re.revision;
              f.trashed = false;
            }
          } else if (op < 0.91 && activeFiles.some((f) => f.trashed)) {
            // Purge a trashed file
            const idx = activeFiles.findIndex((f) => f.trashed);
            const f = activeFiles[idx]!;
            db.transaction(() => jobsService.stagePurge(f.id));
            activeFiles.splice(idx, 1);
            await jobsService.processBatch({ maxJobs: 4, maxDeletes: 20 });
          } else if (op < 0.96) {
            // Drain cleanup queue (with occasional transient delete error)
            if (rand() < 0.25) storage.faults.failNextDelete = new Error("Injected delete fault");
            await jobsService.drainCleanupQueue(10);
          } else {
            // Run reconciliation sweep
            await jobsService.runReconciliationSweep({ maxPages: 2, enqueueOrphans: true });
          }
        } catch {
          // Expected rejection paths (quota, active transfer limit, conflict, injected faults)
        } finally {
          storage.faults.failNextPut = null;
          storage.faults.failNextDelete = null;
        }

        // Assert exact accounting invariant after EVERY SINGLE operation!
        const check = quota.checkLedgerConsistency();
        expect(check.mismatches, `Ledger mismatch at step ${step}`).toEqual([]);
        expect(check.ok).toBe(true);
      }

      // Final settle: advance clock & drain all remaining work -> totalManagedBytes must equal committed + active derivatives only!
      fakeNow += 48 * 60 * 60_000;
      await jobsService.processBatch({ maxJobs: 20, maxDeletes: 100 });
      const finalCheck = quota.checkLedgerConsistency();
      expect(finalCheck.mismatches).toEqual([]);
      expect(finalCheck.ok).toBe(true);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.ledger().reserved_files).toBe(0);
      expect(quota.ledger().reserved_versions).toBe(0);
    });
  });
});
