import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FILE_LIMITS } from "@talorys/shared";
import { inAgent } from "./helpers";
import { MemoryFileStorage } from "../src/files/storage";
import { FileQuotaService } from "../src/files/quota";
import { FileJobRepository } from "../src/db/repositories/file-jobs";
import { FileUploadService } from "../src/files/uploads";
import { DocumentProcessor, type DocumentConverter } from "../src/files/processing";
import { FileJobsService, type FileJobScheduler } from "../src/files/jobs";
import { FileBackupService } from "../src/files/backup";
import { FileRepository } from "../src/db/repositories/files";
import { FileLinkRepository } from "../src/db/repositories/file-links";
import { AppError } from "../src/api/errors";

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

class FakeScheduler implements FileJobScheduler {
  readonly active = new Map<string, number>();
  readonly history: { action: "schedule" | "cancel"; id: string; at?: number }[] = [];
  failNextSchedule = false;
  private seq = 0;

  async schedule(at: Date): Promise<string> {
    if (this.failNextSchedule) {
      this.failNextSchedule = false;
      throw new Error("Scheduler temporarily unavailable");
    }
    const id = `sched-${++this.seq}`;
    this.active.set(id, at.getTime());
    this.history.push({ action: "schedule", id, at: at.getTime() });
    return id;
  }

  async cancel(id: string): Promise<void> {
    this.active.delete(id);
    this.history.push({ action: "cancel", id });
  }

  async exists(id: string): Promise<boolean> {
    return this.active.has(id);
  }

  earliest(): { id: string; at: number } | null {
    let best: { id: string; at: number } | null = null;
    for (const [id, at] of this.active) {
      if (!best || at < best.at) best = { id, at };
    }
    return best;
  }
}

function resetAll() {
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
        "tal_usage_daily",
      ]) {
        db.run(`DELETE FROM ${table}`);
      }
      a.services.settings.delete("files.job_dispatcher_schedule");
      a.services.settings.update({
        files: {
          enabled: true,
          autoExtract: false,
          maxStorageBytes: FILE_LIMITS.maxStorageBytes,
          maxClassAOpsPerDay: FILE_LIMITS.maxClassAOpsPerDay,
          maxClassBOpsPerDay: FILE_LIMITS.maxClassBOpsPerDay,
          maxProcessingJobsPerDay: 50,
        },
      });
      a.services.files.quota.recomputeLedger(true);
      db.run(
        `UPDATE tal_file_usage SET degraded = 0, orphan_count = 0, missing_count = 0, last_reconcile_at = NULL, reconcile_cursor = NULL, reconcile_version_cursor = NULL, reconcile_derivative_cursor = NULL WHERE id = 1`,
      );
    });
  });
}

describe("P1: Document processing retry, generation/attempt fencing, durable scheduling, bounded purge, and cursor reconciliation", () => {
  beforeEach(async () => {
    await resetAll();
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
      a.services.files.setConverterForTest(undefined);
    });
  });

  it("retries transient Workers AI and R2 failures preserving pending_generation, exhausts retries cleanly, fences stale leases, and keeps previous generation searchable during reprocessing", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("proc-inst");
      let fakeNow = Date.parse("2026-06-10T00:00:00.000Z");
      const nowMs = () => fakeNow;
      let enabled = true;
      let converter: DocumentConverter | null = null;
      const scheduler = new FakeScheduler();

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
        isEnabled: () => enabled,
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
        getConverter: () => converter,
        isEnabled: () => enabled,
        canUseCloudAi: () => a.services.usage.canUseAi(a.services.settings.get().limits),
        chargeCloudAiAttempt: () => a.services.usage.reserveAi(a.services.settings.get().limits),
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
        scheduler,
        nowMs,
      });

      const uploadOne = async (name: string, body: string | Uint8Array, mimeType: string) => {
        const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
        const u = uploads.init(
          initInput({
            idempotency_key: `up-${name}-${Math.random()}`,
            name,
            size_bytes: bytes.byteLength,
            mime_type: mimeType,
          }),
        );
        await uploads.transferContent(u.id, streamFrom(bytes));
        return uploads.complete(u.id);
      };

      // 1. Temporary Workers AI failure -> retry_scheduled preserving pending_generation -> retry succeeds!
      const pdf = await uploadOne("transient.pdf", new TextEncoder().encode("%PDF-1.7\nbody\n%%EOF"), "application/pdf");
      let aiCalls = 0;
      converter = async () => {
        aiCalls++;
        if (aiCalls === 1) throw new AppError("SERVICE_UNAVAILABLE", "Workers AI 3040 capacity temporarily exceeded");
        return { markdown: "# Report\nRevenue grew 25%.", converter: "test-ai" };
      };
      const req1 = processor.requestExtraction(pdf.file.id, { acknowledgedAiProcessing: true });
      expect(req1.job.generation).toBe(1);

      await jobsService.processBatch();
      const docAfterFail = filesRepo.getDocument(pdf.version.id)!;
      expect(docAfterFail.status).toBe("retry_scheduled");
      expect(docAfterFail.pending_generation).toBe(1);
      expect(jobRepo.get(req1.job.id)?.status).toBe("retry_scheduled");
      expect(a.services.usage.today().ai_requests).toBe(1);

      // Advance past 30s retry backoff -> attempt 2 succeeds!
      fakeNow += 35_000;
      await jobsService.processBatch();
      const docAfterRetry = filesRepo.getDocument(pdf.version.id)!;
      expect(docAfterRetry.status).toBe("ready");
      expect(docAfterRetry.active_generation).toBe(1);
      expect(docAfterRetry.pending_generation).toBeNull();
      expect(jobRepo.get(req1.job.id)?.status).toBe("completed");
      expect(a.services.usage.today().ai_requests).toBe(2);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 2. Temporary R2 read failure followed by success:
      const txt = await uploadOne("r2-flaky.md", "# Notes\nAlpha content.", "text/markdown");
      const req2 = processor.requestExtraction(txt.file.id);
      storage.faults.failNextGet = new Error("Transient R2 network blip");
      await jobsService.processBatch();
      expect(filesRepo.getDocument(txt.version.id)?.status).toBe("retry_scheduled");
      expect(filesRepo.getDocument(txt.version.id)?.pending_generation).toBe(1);
      fakeNow += 35_000;
      await jobsService.processBatch();
      expect(filesRepo.getDocument(txt.version.id)?.status).toBe("ready");
      expect(jobRepo.get(req2.job.id)?.status).toBe("completed");

      // 3. Permanent unsupported provider error settles immediately without burning retries; original stays downloadable.
      const badPdf = await uploadOne("corrupt.pdf", new TextEncoder().encode("%PDF-1.7\ncorrupt\n%%EOF"), "application/pdf");
      converter = async () => {
        throw new AppError("UNSUPPORTED_MEDIA_TYPE", "Password protected PDF", undefined, undefined, "FILES_UNSUPPORTED_FORMAT");
      };
      const req3 = processor.requestExtraction(badPdf.file.id, { acknowledgedAiProcessing: true });
      await jobsService.processBatch();
      expect(filesRepo.getDocument(badPdf.version.id)?.status).toBe("unsupported");
      expect(filesRepo.getDocument(badPdf.version.id)?.pending_generation).toBeNull();
      expect(jobRepo.get(req3.job.id)?.status).toBe("failed");
      expect(jobRepo.get(req3.job.id)?.attempts).toBe(1);
      expect(await storage.head(filesRepo.getVersionRow(badPdf.version.id)!.object_key)).not.toBeNull();

      // 4. Retry budget exhaustion (3 transient errors -> terminal failed, pending_generation cleared, monotonic gen 2 on manual retry).
      const flakyPdf = await uploadOne("exhaust.pdf", new TextEncoder().encode("%PDF-1.7\nretry\n%%EOF"), "application/pdf");
      converter = async () => {
        throw new Error("503 upstream timeout");
      };
      const req4 = processor.requestExtraction(flakyPdf.file.id, { acknowledgedAiProcessing: true });
      for (let i = 0; i < 3; i++) {
        await jobsService.processBatch();
        fakeNow += 120_000;
      }
      expect(jobRepo.get(req4.job.id)?.status).toBe("failed");
      expect(jobRepo.get(req4.job.id)?.attempts).toBe(3);
      expect(filesRepo.getDocument(flakyPdf.version.id)?.status).toBe("failed");
      expect(filesRepo.getDocument(flakyPdf.version.id)?.pending_generation).toBeNull();
      expect(filesRepo.getDocument(flakyPdf.version.id)?.last_generation).toBe(1);

      // Manual retry allocates monotonic generation 2 (never reuses 1!).
      converter = async () => ({ markdown: "# Recovered", converter: "test-ai" });
      const manualRetry = processor.retryExtractionJob(req4.job.id)!;
      expect(manualRetry.generation).toBe(2);
      await jobsService.processBatch();
      expect(filesRepo.getDocument(flakyPdf.version.id)?.active_generation).toBe(2);

      // 5. Reprocessing an already indexed document keeps previous active_generation searchable + stale worker lease expiry fencing!
      let releaseStaleConvert!: (res: { markdown: string; converter: string }) => void;
      const staleStarted = new Promise<void>((resolve) => {
        let first = true;
        converter = async () => {
          if (first) {
            first = false;
            resolve();
            return new Promise((r) => {
              releaseStaleConvert = r;
            });
          }
          return { markdown: "# Report v2\nFresh attempt two published cleanly.", converter: "test-ai-v2" };
        };
      });

      const reprocessReq = processor.requestExtraction(pdf.file.id, { acknowledgedAiProcessing: true });
      expect(reprocessReq.job.generation).toBe(2);
      // Old generation 1 MUST STILL be searchable while generation 2 is queued/processing!
      const duringReprocess = a.services.files.retrieval.searchScoped(
        [{ file_id: pdf.file.id, version_id: pdf.version.id, name: pdf.file.name }],
        "Revenue grew",
      );
      expect(duringReprocess.hits).toHaveLength(1);
      expect(duringReprocess.hits[0]!.text).toContain("Revenue grew 25%");

      // Worker 1 claims job & stalls inside converter() past its 120s lease.
      const [claimedW1] = jobRepo.claimDue("worker-stale", { limit: 1, leaseMs: 60_000 });
      const stalePromise = processor.executeJob(claimedW1!, "worker-stale");
      await staleStarted;

      // Lease expires -> recovery runs -> Worker 2 claims & publishes generation 2!
      fakeNow += 90_000;
      expect(jobRepo.recoverExpiredLeases()).toBe(1);
      const [claimedW2] = jobRepo.claimDue("worker-fresh", { limit: 1, leaseMs: 60_000 });
      expect(claimedW2!.id).toBe(claimedW1!.id);
      const freshOutcome = await processor.executeJob(claimedW2!, "worker-fresh");
      expect(freshOutcome).toEqual({ status: "completed" });
      expect(filesRepo.getDocument(pdf.version.id)?.active_generation).toBe(2);

      // Now stale Worker 1 wakes up and tries to continue! It MUST NOT publish OR delete Worker 2's chunks/derivatives!
      releaseStaleConvert({ markdown: "# STALE POISON\nShould never publish!", converter: "stale-ai" });
      const staleOutcome = await stalePromise;
      expect(staleOutcome).toEqual({ status: "stale" });

      const chunksAfter = db.all<{ text: string; published: number }>(
        `SELECT text, published FROM tal_file_chunks WHERE version_id = ?`,
        pdf.version.id,
      );
      expect(chunksAfter).toHaveLength(1);
      expect(chunksAfter[0]!.published).toBe(1);
      expect(chunksAfter[0]!.text).toContain("Fresh attempt two published cleanly");
      expect(chunksAfter[0]!.text).not.toContain("STALE POISON");

      // 6. Files disabled while extraction is queued cancels cleanly when worker runs!
      const disDoc = await uploadOne("disabled-mid-queue.md", "# Disabled test", "text/markdown");
      const disReq = processor.requestExtraction(disDoc.file.id);
      enabled = false;
      await jobsService.processBatch();
      expect(jobRepo.get(disReq.job.id)?.status).toBe("cancelled");
      expect(filesRepo.getDocument(disDoc.version.id)?.status).toBe("cancelled");
      expect(filesRepo.getDocument(disDoc.version.id)?.pending_generation).toBeNull();
      enabled = true;

      // 7. Trash during conversion fences publication cleanly & cleans up staged artifacts!
      let releaseTrashConv!: (res: { markdown: string; converter: string }) => void;
      const trashConvStarted = new Promise<void>((resolve) => {
        converter = async () => {
          resolve();
          return new Promise((r) => {
            releaseTrashConv = r;
          });
        };
      });
      const trashPdf = await uploadOne("trashed-mid-run.pdf", new TextEncoder().encode("%PDF-1.7\ntrash\n%%EOF"), "application/pdf");
      processor.requestExtraction(trashPdf.file.id, { acknowledgedAiProcessing: true });
      const [trashClaim] = jobRepo.claimDue("worker-trash");
      const trashRun = processor.executeJob(trashClaim!, "worker-trash");
      await trashConvStarted;
      filesRepo.trash(trashPdf.file.id, trashPdf.file.revision);
      processor.cancelForFile(trashPdf.file.id, { preserveActiveStatus: true });
      releaseTrashConv({ markdown: "# Trashed content", converter: "test-ai" });
      await trashRun;
      expect(db.all(`SELECT id FROM tal_file_chunks WHERE version_id = ?`, trashPdf.version.id)).toHaveLength(0);

      // 8. Abandoned staging recovery cleans up orphaned unpublished chunks & staging derivatives.
      const fakeDerivKey = `talorys/proc-inst/derived/${txt.version.id}/99/abandoned`;
      await storage.put(fakeDerivKey, "orphan deriv");
      db.transaction(() => {
        quota.reserveDerivative(12);
        db.run(
          `INSERT INTO tal_file_derivatives (id, version_id, generation, attempt_token, kind, object_key, size_bytes, state, created_at, updated_at)
           VALUES (?, ?, 99, 'dead-worker', 'extracted_markdown', ?, 12, 'staging', ?, ?)`,
          crypto.randomUUID(),
          txt.version.id,
          fakeDerivKey,
          new Date(fakeNow).toISOString(),
          new Date(fakeNow).toISOString(),
        );
        db.run(
          `INSERT INTO tal_file_chunks (id, version_id, generation, attempt_token, ordinal, text, byte_length, published)
           VALUES (?, ?, 99, 'dead-worker', 0, 'abandoned chunk', 15, 0)`,
          crypto.randomUUID(),
          txt.version.id,
        );
      });
      const recStaging = processor.recoverAbandonedStaging();
      expect(recStaging).toEqual({ discardedChunks: 1, queuedDerivatives: 1 });
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("schedules exact earliest deadlines across cleanup retries, job leases, uploads, restores, restart repair, and storage outage backoff", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      let storage: MemoryFileStorage | null = new MemoryFileStorage("sched-inst");
      let fakeNow = Date.parse("2026-06-15T10:00:00.000Z");
      const nowMs = () => fakeNow;
      const scheduler = new FakeScheduler();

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
        scheduler,
        nowMs,
      });

      // 1. Cleanup retry scheduled 60 seconds in the future MUST wake at ~60s (NOT 24 hours later!).
      const orphanKey = "talorys/sched-inst/originals/f/v/future-retry";
      await storage.put(orphanKey, "bytes");
      quota.enqueueCleanup(orphanKey, "test_retry", 5);
      storage.faults.failNextDelete = new Error("Transient delete failure");
      await jobsService.processBatch();
      const schedAfterFail = scheduler.earliest()!;
      expect(schedAfterFail).not.toBeNull();
      expect(schedAfterFail.at).toBe(fakeNow + 60_000);

      // 2. Later deadline MUST NOT replace earlier necessary schedule!
      await jobsService.schedule.ensureScheduled(new Date(fakeNow + 10 * 60_000));
      expect(scheduler.earliest()!.id).toBe(schedAfterFail.id);
      expect(scheduler.earliest()!.at).toBe(fakeNow + 60_000);
      expect(scheduler.active.size).toBe(1); // No duplicate active schedules!

      // 3. Earlier running job lease expiration selects the earlier deadline!
      const job = jobRepo.enqueue({ kind: "reconcile", target_id: "sched-test", next_attempt_at: new Date(fakeNow).toISOString() });
      jobRepo.claimDue("w-lease", { limit: 1, leaseMs: 20_000 });
      await jobsService.schedule.reconcile({ keepPeriodic: true });
      expect(scheduler.earliest()!.at).toBe(fakeNow + 20_000);
      expect(scheduler.active.size).toBe(1);

      // Finish the running job and simulate firing the schedule (SDK removes fired schedule before invoking callback).
      jobRepo.complete(job.id, "w-lease", { ok: true });
      fakeNow += 65_000;
      const fired1 = scheduler.earliest()!.id;
      scheduler.active.delete(fired1);
      await jobsService.processBatch({ firedScheduleId: fired1 });
      expect(jobRepo.pendingCleanupStats().count).toBe(0);

      // 4. Abandoned upload reservation schedules expiration without incoming requests.
      const up = uploads.init(
        initInput({
          idempotency_key: "abandoned-1",
          name: "abandoned.txt",
          size_bytes: 50,
          mime_type: "text/plain",
        }),
      );
      await jobsService.schedule.reconcile({ keepPeriodic: true });
      expect(scheduler.earliest()!.at).toBe(Date.parse(up.expires_at));
      // When the alarm fires at expires_at, processBatch expires the abandoned upload automatically!
      fakeNow = Date.parse(up.expires_at) + 1_000;
      const fired2 = scheduler.earliest()!.id;
      scheduler.active.delete(fired2);
      await jobsService.processBatch({ firedScheduleId: fired2 });
      expect(uploads.get(up.id).state).toBe("expired");
      expect(quota.ledger().reserved_bytes).toBe(0);

      // 5. Dispatcher restart repairs missing/lost schedules!
      scheduler.active.clear(); // Simulate lost alarm across DO restart
      const repaired = await jobsService.reconcileOnStart();
      expect(repaired.recovered).toBe(0);
      expect(scheduler.active.size).toBe(1);

      // 6. Storage unavailability uses 60s backoff (NO tight 250ms busy loop!).
      const queuedWhenDown = "talorys/sched-inst/originals/f/v/down";
      quota.enqueueCleanup(queuedWhenDown, "while_down", 10);
      storage = null;
      await jobsService.processBatch();
      expect(scheduler.earliest()!.at).toBeGreaterThanOrEqual(fakeNow + 60_000);
    });
  });

  it("performs bounded incremental purge with partial-failure recovery and two-directional cursor-based reconciliation across >30 versions", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("rec-inst");
      const filesRepo = new FileRepository(db);
      const linksRepo = new FileLinkRepository(db);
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
        scheduler: { schedule: async () => "s", cancel: async () => {}, exists: async () => true },
      });

      // 1. Bounded incremental purge: 55 versions with maxDeletes: 20 completes in 3 batches & survives mid-purge failure!
      const bigFileId = crypto.randomUUID();
      const ts = "2026-01-01T00:00:00.000Z";
      db.run(
        `INSERT INTO tal_files (id, name, name_key, state, created_at, updated_at, trashed_at) VALUES (?, 'many.bin', 'many.bin', 'trashed', ?, ?, ?)`,
        bigFileId,
        ts,
        ts,
        ts,
      );
      for (let i = 1; i <= 55; i++) {
        const vid = crypto.randomUUID();
        const k = `talorys/rec-inst/originals/${bigFileId}/${vid}/k${i}`;
        await storage.put(k, "1234");
        db.run(
          `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, state, created_at)
           VALUES (?, ?, ?, ?, 4, 'application/octet-stream', 'application/octet-stream', 'ready', ?)`,
          vid,
          bigFileId,
          i,
          k,
          ts,
        );
      }
      quota.recomputeLedger();
      db.transaction(() => jobsService.stagePurge(bigFileId));
      expect(jobRepo.pendingCleanupStats().count).toBe(55);

      // Batch 1 deletes 20 objects -> checkpoints progress without deleting SQLite file row yet!
      const b1 = await jobsService.executePurgeJob(bigFileId, { maxDeletes: 20 });
      expect(b1).toMatchObject({ done: false, progress: true, deletedObjects: 20 });
      expect(jobRepo.pendingCleanupStats().count).toBe(35);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Batch 2 fails in R2 -> preserves remaining 35 objects cleanly!
      storage.faults.failNextDelete = new Error("Mid-purge R2 outage");
      const b2Fail = await jobsService.executePurgeJob(bigFileId, { maxDeletes: 20 });
      expect(b2Fail.done).toBe(false);
      expect(b2Fail.failed).toBe(true);
      expect(jobRepo.pendingCleanupStats().count).toBe(35);

      // Batch 2 retry + Batch 3 finish cleanly and remove SQLite file row!
      const b2Ok = await jobsService.executePurgeJob(bigFileId, { maxDeletes: 20 });
      expect(b2Ok).toMatchObject({ done: false, progress: true, deletedObjects: 20 });
      const b3Ok = await jobsService.executePurgeJob(bigFileId, { maxDeletes: 20 });
      expect(b3Ok).toMatchObject({ done: true, progress: true, deletedObjects: 15 });
      expect(filesRepo.getRow(bigFileId)).toBeNull();
      expect(quota.totalManagedBytes()).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 2. Two-directional cursor-based reconciliation covers ALL 35 files across multiple bounded sweeps!
      const createdVersions: { fileId: string; versionId: string; key: string }[] = [];
      for (let i = 0; i < 35; i++) {
        const fid = crypto.randomUUID();
        // Deterministic sortable UUID prefix so we can corrupt the VERY LAST version in cursor order!
        const vid = `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
        const k = `talorys/rec-inst/originals/${fid}/${vid}/obj`;
        await storage.put(k, "hello");
        db.run(
          `INSERT INTO tal_files (id, name, name_key, current_version_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          fid,
          `doc-${i}.txt`,
          `doc-${i}.txt`,
          vid,
          ts,
          ts,
        );
        db.run(
          `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, state, created_at)
           VALUES (?, ?, 1, ?, 5, 'text/plain', 'text/plain', 'ready', ?)`,
          vid,
          fid,
          k,
          ts,
        );
        createdVersions.push({ fileId: fid, versionId: vid, key: k });
      }
      quota.recomputeLedger();

      // Remove the 35th version's R2 object AND add 1 unknown orphan key + 1 in-flight upload key!
      const targetLast = createdVersions[34]!;
      storage.objects.delete(targetLast.key);
      const unknownOrphan = "talorys/rec-inst/originals/unknown/key/orphan";
      await storage.put(unknownOrphan, "orphan-bytes");
      const inFlightUpload = uploads.init(initInput({ idempotency_key: "in-flight", name: "live.txt", size_bytes: 5, mime_type: "text/plain" }));
      await uploads.transferContent(inFlightUpload.id, streamFrom(new TextEncoder().encode("live!")));

      // Sweep 1 (versionLimit: 20): checks versions 0..19 -> cursor advances, hasn't reached #34 yet; protects in-flight upload; detects orphan without adopting it!
      const sweep1 = await jobsService.runReconciliationSweep({ versionLimit: 20, maxPages: 5, enqueueOrphans: false });
      expect(sweep1.checkedVersions).toBe(20);
      expect(sweep1.versionCursor).toBe(createdVersions[19]!.versionId);
      expect(sweep1.orphanObjects).toBe(1);
      expect(sweep1.missingVersions).toBe(0);
      // Unknown orphan MUST NOT be adopted into tal_files!
      expect(db.one(`SELECT 1 FROM tal_file_versions WHERE object_key = ?`, unknownOrphan)).toBeNull();

      // Sweep 2 (versionLimit: 20): resumes from cursor -> checks versions 20..34 -> detects missing #34 and wraps cursor to null!
      const sweep2 = await jobsService.runReconciliationSweep({ versionLimit: 20, maxPages: 5, enqueueOrphans: true });
      expect(sweep2.checkedVersions).toBe(15);
      expect(sweep2.versionCursor).toBeNull();
      expect(sweep2.missingVersions).toBe(1);
      expect(filesRepo.getVersionRow(targetLast.versionId)?.state).toBe("missing");
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Drain enqueued orphan -> unknown orphan deleted, in-flight upload object preserved!
      await jobsService.drainCleanupQueue();
      expect(await storage.head(unknownOrphan)).toBeNull();
      const compInFlight = await uploads.complete(inFlightUpload.id);
      expect(compInFlight.file.state).toBe("active");
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });
});
