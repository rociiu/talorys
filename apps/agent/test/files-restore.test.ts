import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupFragments, FILE_BACKUP_FORMAT, FILE_BACKUP_VERSION, FILE_LIMITS } from "@talorys/shared";
import { MIGRATIONS } from "../src/db/migrations";
import { exportData, importData } from "../src/services/backup";
import { inAgent } from "./helpers";
import { MemoryFileStorage } from "../src/files/storage";
import { FileQuotaService } from "../src/files/quota";
import { FileJobRepository } from "../src/db/repositories/file-jobs";
import { FileRepository } from "../src/db/repositories/files";
import { FileBackupService } from "../src/files/backup";

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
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
        "tal_tasks",
        "tal_projects",
        "tal_notes",
        "tal_messages",
        "tal_conversations",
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

function makeManifest(opts: {
  fileId: string;
  versionId: string;
  sizeBytes: number;
  sha256: string | null;
  links?: { id: string; entity_type: "task" | "project" | "note" | "message"; entity_id: string; file_id: string; version_id: string | null; created_at: string }[];
  folders?: { id: string; parent_id: string | null; name: string; created_at: string; updated_at: string }[];
}) {
  const ts = "2026-06-01T10:00:00.000Z";
  return {
    format: FILE_BACKUP_FORMAT,
    version: FILE_BACKUP_VERSION,
    snapshot_id: "snap-restore-test",
    exported_at: ts,
    metadata_only: false,
    folders: opts.folders ?? [],
    files: [
      {
        id: opts.fileId,
        folder_id: opts.folders?.[0]?.id ?? null,
        name: "restored.txt",
        description: "from backup",
        favorite: false,
        current_version_id: opts.versionId,
        state: "active" as const,
        created_at: ts,
        updated_at: ts,
        trashed_at: null,
      },
    ],
    versions: [
      {
        id: opts.versionId,
        file_id: opts.fileId,
        version_number: 1,
        size_bytes: opts.sizeBytes,
        declared_mime: "text/plain",
        detected_mime: "text/plain",
        sha256: opts.sha256,
        state: "ready" as const,
        created_at: ts,
      },
    ],
    links: opts.links ?? [],
    missing_versions: [],
    unverified_versions: opts.sha256 ? [] : [opts.versionId],
  };
}

describe("P1: Durable complete backup restoration lifecycle & manifest validation", () => {
  beforeEach(async () => {
    await resetAll();
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
      a.services.settings.update({
        files: { ...a.services.settings.get().files, maxStorageBytes: FILE_LIMITS.maxStorageBytes, enabled: true },
      });
    });
  });

  it("restores workspace parts even when the current version arrives after its file", async () => {
    await inAgent(async ({ services: s }) => {
      const fileId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const manifest = makeManifest({ fileId, versionId, sizeBytes: 1, sha256: null });
      const { data: _data, ...header } = exportData(s);
      const parts = [...backupFragments(header, {}, {
        files: manifest.files, file_versions: manifest.versions,
      }, 600)].join("").trim().split("\n");
      expect(parts.pop()).toBe("true");
      expect(parts).toHaveLength(2);
      expect(() => s.files.backup.importManifest({ ...manifest, metadata_only: true, versions: [] }))
        .toThrow(/invalid current_version_id/);
      await importData(s, JSON.parse(parts[0]!));
      expect(s.files.files.requireRow(fileId).current_version_id).toBeNull();
      await importData(s, JSON.parse(parts[1]!));
      expect(s.files.files.requireRow(fileId)).toMatchObject({ current_version_id: versionId, state: "missing" });
      expect(s.files.files.getVersionForFile(fileId, versionId)?.state).toBe("missing");
    });
  });

  it.each([false, true])("promotes a verified newer backup unless edited during restore (edit=%s)", async (edit) => {
    await inAgent(async ({ services: { files } }) => {
      files.setStorageForTest(new MemoryFileStorage("restore"));
      const fileId = crypto.randomUUID();
      const v1 = crypto.randomUUID();
      const v2 = crypto.randomUUID();
      const first = new Uint8Array([1]);
      const second = new Uint8Array([2]);
      const manifest = makeManifest({ fileId, versionId: v1, sizeBytes: 1, sha256: sha256Hex(first) });
      files.backup.importManifest(manifest);
      await files.backup.importObject(v1, streamFrom(first));
      manifest.versions.push({ ...manifest.versions[0]!, id: v2, version_number: 2, sha256: sha256Hex(second) });
      manifest.files[0]!.current_version_id = v2;
      manifest.files[0]!.updated_at = "2026-06-02T10:00:00.000Z";
      expect(files.backup.importManifest(manifest)).toMatchObject({ conflicts: [], awaiting_version_ids: [v2] });
      await expect(files.backup.importObject(v2, streamFrom(first))).rejects.toThrow(/checksum/);
      const staged = files.files.requireRow(fileId);
      expect(staged.current_version_id).toBe(v1);
      if (edit) files.files.updateMetadata(fileId, { expected_revision: staged.revision, name: "local.txt" });
      await files.backup.importObject(v2, streamFrom(second));
      expect(files.files.requireRow(fileId).current_version_id).toBe(edit ? v1 : v2);
      expect(files.quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("purges metadata imported before R2 setup without deleting or charging for a placeholder", async () => {
    await inAgent(async ({ services: { files } }) => {
      const fileId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      files.setStorageForTest(null);
      const manifest = makeManifest({ fileId, versionId, sizeBytes: 1024, sha256: null });
      files.backup.importManifest({ ...manifest, metadata_only: true });
      files.setStorageForTest(new MemoryFileStorage("new-installation"));
      const row = files.files.requireRow(fileId);
      const trashed = files.trash(fileId, row.revision);
      await files.purge(fileId, { expected_revision: trashed.revision });
      expect(files.jobRepo.pendingCleanupStats().count).toBe(0);
      expect(files.quota.ledger().cleanup_bytes).toBe(0);
      await files.jobs.processBatch();
      expect(files.files.getRow(fileId)).toBeNull();
      expect(files.quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("repairs a v21 purge stalled on a local placeholder and retains unrelated cleanup", async () => {
    await inAgent(async ({ services: { db, files } }) => {
      files.setStorageForTest(new MemoryFileStorage("production"));
      const fileId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const manifest = makeManifest({ fileId, versionId, sizeBytes: 123, sha256: null });
      files.backup.importManifest({ ...manifest, metadata_only: true });
      const key = `talorys/local/originals/${fileId}/${versionId}/${crypto.randomUUID()}`;
      db.run("UPDATE tal_file_versions SET object_key = ? WHERE id = ?", key, versionId);
      const job = db.transaction(() => files.jobs.stagePurge(fileId));
      files.quota.enqueueCleanup(key, "purge_file", 123);
      files.quota.enqueueCleanup("talorys/production/originals/other", "purge_file", 9);
      db.run("UPDATE tal_file_jobs SET status = 'failed' WHERE id = ?", job.id);
      db.transaction(() => MIGRATIONS.find((m) => m.version === 22)!.after!(db));
      expect(files.jobRepo.pendingCleanupStats()).toEqual({ count: 1, bytes: 9 });
      expect(files.quota.ledger().cleanup_bytes).toBe(9);
      expect(files.jobRepo.get(job.id)?.status).toBe("queued");
      await files.jobs.processBatch();
      expect(files.files.getRow(fileId)).toBeNull();
      expect(files.quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("fences concurrent same-version restores, enforces quota across concurrent different-version restores, and recovers after interruptions", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("restore-target-inst");
      let fakeNow = Date.parse("2026-06-01T12:00:00.000Z");
      const nowMs = () => fakeNow;
      let enabled = true;

      const filesRepo = new FileRepository(db);
      const jobRepo = new FileJobRepository(db, nowMs);
      const quota = new FileQuotaService(db, a.services.settings, jobRepo, nowMs);
      const backup = new FileBackupService({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => storage,
        isEnabled: () => enabled,
        nowMs,
      });

      const file1 = crypto.randomUUID();
      const ver1 = crypto.randomUUID();
      const payload1 = new TextEncoder().encode("Verified binary content for concurrent restore fencing.");
      const sha1 = sha256Hex(payload1);

      const imp = backup.importManifest(makeManifest({ fileId: file1, versionId: ver1, sizeBytes: payload1.byteLength, sha256: sha1 }));
      expect(imp.awaiting_version_ids).toEqual([ver1]);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 1. Concurrent restores of the SAME version: second attempt MUST be fenced!
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        storage.faults.afterPutWrite = async () => {
          resolve();
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        };
      });
      const r1 = backup.importObject(ver1, streamFrom(payload1), { contentLengthHeader: String(payload1.byteLength) });
      await firstStarted;
      expect(quota.ledger().reserved_bytes).toBe(payload1.byteLength);

      await expect(
        backup.importObject(ver1, streamFrom(payload1), { contentLengthHeader: String(payload1.byteLength) }),
      ).rejects.toThrow(/already in progress/i);

      storage.faults.afterPutWrite = undefined;
      releaseFirst();
      const done1 = await r1;
      expect(done1).toMatchObject({ version_id: ver1, reused: false, verified: true });
      expect(storage.objects.size).toBe(1);
      expect([...storage.objects.keys()][0]!.startsWith("talorys/restore-target-inst/originals/")).toBe(true);
      expect(quota.ledger().committed_bytes).toBe(payload1.byteLength);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Ready version cannot be overwritten (idempotent reuse)!
      const repeat = await backup.importObject(ver1, streamFrom(new TextEncoder().encode("tampered!")));
      expect(repeat).toMatchObject({ version_id: ver1, reused: true, verified: true });

      // 2. Concurrent restores of DIFFERENT versions near storage quota cannot bypass quota!
      const file2 = crypto.randomUUID();
      const ver2 = crypto.randomUUID();
      const file3 = crypto.randomUUID();
      const ver3 = crypto.randomUUID();
      const payload2 = new Uint8Array(60).fill(66);
      const payload3 = new Uint8Array(60).fill(67);
      backup.importManifest(makeManifest({ fileId: file2, versionId: ver2, sizeBytes: 60, sha256: sha256Hex(payload2) }));
      backup.importManifest(makeManifest({ fileId: file3, versionId: ver3, sizeBytes: 60, sha256: sha256Hex(payload3) }));

      // Add a ready anchor file filling up to 10 MiB - 80 bytes so quota allows only ONE of the two 60-byte restores!
      const MIN_QUOTA = 10 * 1024 * 1024;
      const anchorF = crypto.randomUUID();
      const anchorV = crypto.randomUUID();
      const anchorSz = MIN_QUOTA - quota.totalManagedBytes() - 80;
      const tsA = new Date(fakeNow).toISOString();
      db.transaction(() => {
        db.run(
          `INSERT INTO tal_files (id, name, name_key, current_version_id, state, created_at, updated_at) VALUES (?, 'a.bin', 'a.bin', ?, 'active', ?, ?)`,
          anchorF, anchorV, tsA, tsA,
        );
        db.run(
          `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, state, created_at)
           VALUES (?, ?, 1, ?, ?, 'application/octet-stream', 'application/octet-stream', 'ready', ?)`,
          anchorV, anchorF, `talorys/restore-target-inst/originals/${anchorF}/${anchorV}/a`, anchorSz, tsA,
        );
        quota.recomputeLedger(true);
      });
      a.services.settings.update({
        files: { ...a.services.settings.get().files, maxStorageBytes: MIN_QUOTA },
      });

      let releaseSecond!: () => void;
      const secondStarted = new Promise<void>((resolve) => {
        storage.faults.afterPutWrite = async () => {
          resolve();
          await new Promise<void>((r) => {
            releaseSecond = r;
          });
        };
      });
      const r2 = backup.importObject(ver2, streamFrom(payload2), { contentLengthHeader: "60" });
      await secondStarted;

      // Third concurrent restore MUST fail quota check before writing to R2!
      await expect(backup.importObject(ver3, streamFrom(payload3), { contentLengthHeader: "60" })).rejects.toThrow(/Storage quota/);

      storage.faults.afterPutWrite = undefined;
      releaseSecond();
      await r2;
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Restore generous quota for interruption tests.
      a.services.settings.update({
        files: { ...a.services.settings.get().files, maxStorageBytes: FILE_LIMITS.maxStorageBytes },
      });

      // 3. Worker interruption AFTER R2 write but BEFORE SQLite commit:
      // Simulate by inserting a `receiving` restore attempt with an already-written R2 key whose lease expired!
      const staleKey = `talorys/restore-target-inst/originals/${file3}/${ver3}/interrupted-attempt`;
      await storage.put(staleKey, payload3);
      db.transaction(() => {
        quota.reserveRestore(60);
        db.run(
          `INSERT INTO tal_file_restore_attempts (
            id, version_id, file_id, object_key, claim_generation, state, reserved_bytes, lease_expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 1, 'receiving', 60, ?, ?, ?)`,
          crypto.randomUUID(),
          ver3,
          file3,
          staleKey,
          new Date(fakeNow + 60_000).toISOString(),
          new Date(fakeNow).toISOString(),
          new Date(fakeNow).toISOString(),
        );
      });
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Advance clock past lease expiry -> recover stale attempt: releases reservation & queues cleanup of orphaned R2 key!
      fakeNow += 120_000;
      const expiredCount = backup.expireStaleRestoreAttempts();
      expect(expiredCount).toBe(1);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.ledger().cleanup_bytes).toBe(60);
      expect(jobRepo.pendingCleanupStats().count).toBe(1);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // Now retry restoring ver3 succeeds cleanly under a new object key!
      const retried3 = await backup.importObject(ver3, streamFrom(payload3), { contentLengthHeader: "60" });
      expect(retried3).toMatchObject({ version_id: ver3, reused: false, verified: true });
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 4. Disabled Files & missing storage binding refuse binary restore cleanly.
      const file4 = crypto.randomUUID();
      const ver4 = crypto.randomUUID();
      const payload4 = new Uint8Array(25).fill(68);
      backup.importManifest(makeManifest({ fileId: file4, versionId: ver4, sizeBytes: 25, sha256: sha256Hex(payload4) }));

      enabled = false;
      await expect(backup.importObject(ver4, streamFrom(payload4))).rejects.toThrow(/disabled/i);
      enabled = true;

      const noStorageBackup = new FileBackupService({
        db,
        files: filesRepo,
        jobs: jobRepo,
        quota,
        activity: a.services.activity,
        getStorage: () => null,
        isEnabled: () => true,
        nowMs,
      });
      await expect(noStorageBackup.importObject(ver4, streamFrom(payload4))).rejects.toThrow(/not configured/i);

      // 5. Wrong checksum & wrong content-length rejected without leaking reservations.
      await expect(
        backup.importObject(ver4, streamFrom(new Uint8Array(25).fill(69)), { contentLengthHeader: "25" }),
      ).rejects.toThrow(/SHA-256 checksum/i);
      await expect(
        backup.importObject(ver4, streamFrom(new Uint8Array(10).fill(68)), { contentLengthHeader: "10" }),
      ).rejects.toThrow(/does not match/i);
      expect(quota.ledger().reserved_bytes).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 6. Restore while file is purging is refused cleanly.
      db.run(`UPDATE tal_files SET state = 'purging' WHERE id = ?`, file4);
      quota.recomputeLedger(true);
      await expect(backup.importObject(ver4, streamFrom(payload4))).rejects.toThrow(/purged/i);
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("validates manifest integrity, handles legacy checksum-less manifests explicitly, and restores workspace associations", async () => {
    await inAgent(async (a) => {
      const storage = new MemoryFileStorage("valid-inst");
      a.services.files.setStorageForTest(storage);
      const backup = a.services.files.backup;

      // 1. Manifest validation rejections:
      const fA = crypto.randomUUID();
      const vA = crypto.randomUUID();
      const base = makeManifest({ fileId: fA, versionId: vA, sizeBytes: 12, sha256: sha256Hex(new Uint8Array(12)) });

      // Duplicate file ID
      expect(() => backup.importManifest({ ...base, files: [...base.files, base.files[0]!] })).toThrow(/duplicate file ID/i);
      // Duplicate version ID
      expect(() => backup.importManifest({ ...base, versions: [...base.versions, base.versions[0]!] })).toThrow(/duplicate version ID/i);
      // Cross-file current_version_id
      const otherFileId = crypto.randomUUID();
      expect(() =>
        backup.importManifest({
          ...base,
          files: [...base.files, { ...base.files[0]!, id: otherFileId, current_version_id: vA }],
        }),
      ).toThrow(/belonging to another file/i);
      // Folder cycle
      const fol1 = crypto.randomUUID();
      const fol2 = crypto.randomUUID();
      const ts = "2026-06-01T10:00:00.000Z";
      expect(() =>
        backup.importManifest({
          ...base,
          folders: [
            { id: fol1, parent_id: fol2, name: "A", created_at: ts, updated_at: ts },
            { id: fol2, parent_id: fol1, name: "B", created_at: ts, updated_at: ts },
          ],
        }),
      ).toThrow(/cycle/i);

      // 2. Legacy manifest without sha256 is handled conservatively (verified: false, listed in unverified_version_ids).
      const legFile = crypto.randomUUID();
      const legVer = crypto.randomUUID();
      const legBytes = new TextEncoder().encode("legacy payload without sha256");
      const legSummary = backup.importManifest(
        makeManifest({ fileId: legFile, versionId: legVer, sizeBytes: legBytes.byteLength, sha256: null }),
      );
      expect(legSummary.unverified_version_ids).toEqual([legVer]);
      const legRes = await backup.importObject(legVer, streamFrom(legBytes), { contentLengthHeader: String(legBytes.byteLength) });
      expect(legRes).toMatchObject({ version_id: legVer, reused: false, verified: false });

      // 3. Complete restore with valid task, project, note, and chat associations + invalid target skipped + doc_protected marked!
      const project = a.services.projects.create({ name: "Backup Project" });
      const task = a.services.tasks.create({ title: "Backup Task", project_id: project.id });
      const note = a.services.notes.create({ title: "Backup Note", content: "Body", project_id: project.id });
      const conv = a.services.conversations.create("Backup Chat");
      const msg = a.services.conversations.addMessage({ conversation_id: conv.id, role: "user", content: "See attached" });
      expect(a.services.conversations.isDocumentProtected(conv.id)).toBe(false);

      const assocFile = crypto.randomUUID();
      const assocVer = crypto.randomUUID();
      const assocBytes = new TextEncoder().encode("linked file bytes");
      const assocSummary = backup.importManifest(
        makeManifest({
          fileId: assocFile,
          versionId: assocVer,
          sizeBytes: assocBytes.byteLength,
          sha256: sha256Hex(assocBytes),
          links: [
            { id: crypto.randomUUID(), entity_type: "task", entity_id: task.id, file_id: assocFile, version_id: null, created_at: ts },
            { id: crypto.randomUUID(), entity_type: "project", entity_id: project.id, file_id: assocFile, version_id: null, created_at: ts },
            { id: crypto.randomUUID(), entity_type: "note", entity_id: note.id, file_id: assocFile, version_id: null, created_at: ts },
            { id: crypto.randomUUID(), entity_type: "message", entity_id: msg.id, file_id: assocFile, version_id: assocVer, created_at: ts },
            { id: crypto.randomUUID(), entity_type: "task", entity_id: "nonexistent-task", file_id: assocFile, version_id: null, created_at: ts },
          ],
        }),
      );
      expect(assocSummary.skipped_links).toHaveLength(1);
      expect(assocSummary.skipped_links[0]?.reason).toBe("target_missing");
      await backup.importObject(assocVer, streamFrom(assocBytes), { contentLengthHeader: String(assocBytes.byteLength) });

      expect(a.services.files.links.listForEntity("task", task.id)).toHaveLength(1);
      expect(a.services.files.links.listForEntity("project", project.id)).toHaveLength(1);
      expect(a.services.files.links.listForEntity("note", note.id)).toHaveLength(1);
      expect(a.services.files.links.listForMessages([msg.id]).get(msg.id)).toHaveLength(1);
      // Restored chat message link automatically marks the conversation doc_protected = true!
      expect(a.services.conversations.isDocumentProtected(conv.id)).toBe(true);

      // 4. Conflicting local version metadata is reported in `conflicts` instead of silently linking/overwriting.
      const conflictingManifest = makeManifest({
        fileId: assocFile,
        versionId: assocVer,
        sizeBytes: assocBytes.byteLength + 10,
        sha256: sha256Hex(new Uint8Array(assocBytes.byteLength + 10)),
      });
      const conflictSummary = backup.importManifest(conflictingManifest);
      expect(conflictSummary.conflicts.length).toBeGreaterThan(0);
      expect(conflictSummary.conflicts[0]!.version_id).toBe(assocVer);
    });
  });
});
