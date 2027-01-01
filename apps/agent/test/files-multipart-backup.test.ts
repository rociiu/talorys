import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BACKUP_MAX_BYTES,
  FILE_BACKUP_FORMAT,
  FILE_BACKUP_MULTIPART_VERSION,
  FILE_BACKUP_VERSION,
  FILE_LIMITS,
  manifestDigestInput,
  utf8ByteLength,
  type FileBackupManifestIndex,
  type FileBackupPartDescriptor,
} from "@talorys/shared";
import { inAgent, loggedIn } from "./helpers";
import { MemoryFileStorage } from "../src/files/storage";
import { FileQuotaService } from "../src/files/quota";
import { FileJobRepository } from "../src/db/repositories/file-jobs";
import { FileRepository } from "../src/db/repositories/files";
import { FileBackupService } from "../src/files/backup";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function resetAll() {
  return inAgent((a) => {
    const db = a.services.db;
    db.transaction(() => {
      db.run(`UPDATE tal_files SET current_version_id = NULL`);
      db.run(`UPDATE tal_folders SET parent_id = NULL`);
      for (const table of [
        "tal_file_import_pending",
        "tal_file_import_links",
        "tal_file_import_versions",
        "tal_file_import_files",
        "tal_file_import_folders",
        "tal_file_import_parts",
        "tal_file_import_sessions",
        "tal_file_export_sessions",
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
      db.run(`UPDATE tal_file_usage SET degraded = 0 WHERE id = 1`);
    });
  });
}

function exportMultipartViaService(
  backup: FileBackupService,
  opts: { pin?: boolean; metadataOnly?: boolean; partMaxBytes?: number } = {},
) {
  const session = backup.startExportSession(opts);
  const descriptors: FileBackupPartDescriptor[] = [];
  const rawParts = new Map<number, Uint8Array>();
  let cursor: string | null = session.initial_cursor;
  for (;;) {
    const out = backup.exportPart(session.snapshot_id, cursor);
    const bytes = new TextEncoder().encode(out.partJson);
    expect(bytes.byteLength).toBe(out.descriptor.byte_length);
    expect(bytes.byteLength).toBeLessThanOrEqual(session.part_max_bytes);
    descriptors.push(out.descriptor);
    rawParts.set(out.descriptor.part_index, bytes);
    if (out.done) break;
    cursor = out.nextCursor;
    expect(cursor).toBeTruthy();
  }
  const index: FileBackupManifestIndex = {
    format: FILE_BACKUP_FORMAT,
    version: FILE_BACKUP_MULTIPART_VERSION,
    multipart: true,
    snapshot_id: session.snapshot_id,
    ...(session.pin_id ? { pin_id: session.pin_id } : {}),
    exported_at: session.exported_at,
    app_version: session.app_version,
    metadata_only: session.metadata_only,
    part_max_bytes: session.part_max_bytes,
    total_parts: descriptors.length,
    totals: session.totals,
    parts: descriptors,
    manifest_sha256: sha256Hex(manifestDigestInput(descriptors)),
  };
  return { session, index, rawParts };
}

describe("P1: Bounded multipart Files backup & resumable staged restore", () => {
  beforeEach(async () => {
    await resetAll();
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
    });
  });

  it("handles multibyte CJK and emoji descriptions exceeding 25 MiB total metadata without exceeding part limits", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("large-cjk-inst");
      a.services.files.setStorageForTest(storage);
      const backup = a.services.files.backup;

      // 5,000 files × ~1,950-character CJK + emoji description (~5,320 UTF-8 bytes each) => >26 MiB total metadata!
      const cjkEmojiDesc = "中文描述・日本語メモ・한국어설명🚀🎉".repeat(95).slice(0, 1950);
      expect(cjkEmojiDesc.length).toBeLessThanOrEqual(2000);
      const descUtf8Bytes = utf8ByteLength(cjkEmojiDesc);
      expect(descUtf8Bytes).toBeGreaterThan(5000);

      const fileCount = 5000;
      const ts = "2026-06-01T10:00:00.000Z";
      const samplePayload = new TextEncoder().encode("x");
      const sampleSha = sha256Hex(samplePayload);

      db.transaction(() => {
        for (let i = 0; i < fileCount; i++) {
          const fid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
          const vid = `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
          db.run(
            `INSERT INTO tal_files (id, folder_id, name, name_key, description, favorite, current_version_id, state, revision, created_at, updated_at)
             VALUES (?, NULL, ?, ?, ?, 0, ?, 'active', 1, ?, ?)`,
            fid,
            `文档-${i}.txt`,
            `文档-${i}.txt`,
            cjkEmojiDesc,
            vid,
            ts,
            ts,
          );
          db.run(
            `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at)
             VALUES (?, ?, 1, ?, 1, 'text/plain', 'text/plain', '"e"', ?, 'ready', ?)`,
            vid,
            fid,
            `talorys/large-cjk-inst/originals/${fid}/${vid}/a1`,
            sampleSha,
            ts,
          );
        }
        a.services.files.quota.recomputeLedger(true);
      });

      // Legacy single-file export MUST reject cleanly instead of emitting an un-restorable >25 MiB manifest!
      expect(() => backup.exportManifest({ createPin: true })).toThrow(/single-file backup limit/i);
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_export_pins`)?.n).toBe(0);

      // Multipart v2 export splits strictly by UTF-8 byte size (4 MiB parts) across >25 MiB total metadata!
      const exported = exportMultipartViaService(backup, { pin: true, partMaxBytes: 4 * 1024 * 1024 });
      const totalManifestUtf8Bytes = exported.index.parts.reduce((s, p) => s + p.byte_length, 0);
      expect(totalManifestUtf8Bytes).toBeGreaterThan(BACKUP_MAX_BYTES);
      expect(exported.index.total_parts).toBeGreaterThanOrEqual(7);
      expect(exported.index.totals.files).toBe(fileCount);
      expect(exported.index.totals.versions).toBe(fileCount);
      for (const p of exported.index.parts) {
        expect(p.byte_length).toBeLessThanOrEqual(4 * 1024 * 1024);
        expect(p.byte_length).toBeLessThan(BACKUP_MAX_BYTES);
      }
      expect(backup.cancelExportPin(exported.session.pin_id!)).toBe(fileCount);

      // Wipe target DB and restore ALL >25 MiB parts via resumable staged multipart import!
      db.transaction(() => {
        db.run(`UPDATE tal_files SET current_version_id = NULL`);
        db.run(`DELETE FROM tal_file_versions`);
        db.run(`DELETE FROM tal_files`);
        a.services.files.quota.recomputeLedger(true);
      });

      const impSess = backup.startImportSession(exported.index);
      expect(impSess.total_parts).toBe(exported.index.total_parts);
      for (let i = 1; i <= impSess.total_parts; i++) {
        const up = backup.uploadImportPart(impSess.session_id, i, exported.rawParts.get(i)!);
        expect(up.already_uploaded).toBe(false);
      }
      const committed = backup.commitImportSession(impSess.session_id);
      expect(committed.imported.files_imported).toBe(fileCount);
      expect(committed.imported.versions_awaiting_binary).toBe(fileCount);
      expect(committed.imported.awaiting_truncated).toBe(true);
      expect(committed.imported.awaiting_version_ids).toHaveLength(1000);

      // Paginated pending endpoint yields every single awaiting version without buffering!
      let seenPending = 0;
      let pageCursor: string | undefined;
      for (;;) {
        const page = backup.listImportPending(impSess.session_id, { cursor: pageCursor, limit: 1000 });
        seenPending += page.items.length;
        if (!page.has_more) break;
        pageCursor = page.next_cursor ?? undefined;
      }
      expect(seenPending).toBe(fileCount);
      expect(a.services.files.files.getRow(`00000000-0000-4000-8000-${String(fileCount).padStart(12, "0")}`)?.description).toBe(cjkEmojiDesc);
      expect(a.services.files.quota.checkLedgerConsistency().ok).toBe(true);
    });
  }, 30_000);

  it("supports libraries at the maximum permitted 10,000 files and 20,000 versions", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("max-cap-inst");
      a.services.files.setStorageForTest(storage);
      const backup = a.services.files.backup;

      const ts = "2026-06-02T10:00:00.000Z";
      const sha = sha256Hex("v");

      db.transaction(() => {
        for (let i = 0; i < FILE_LIMITS.maxFiles; i++) {
          const fid = `20000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
          const v1 = `30000000-0000-4000-8000-${String(i * 2 + 1).padStart(12, "0")}`;
          const v2 = `30000000-0000-4000-8000-${String(i * 2 + 2).padStart(12, "0")}`;
          db.run(
            `INSERT INTO tal_files (id, folder_id, name, name_key, description, favorite, current_version_id, state, revision, created_at, updated_at)
             VALUES (?, NULL, ?, ?, '', 0, ?, 'active', 1, ?, ?)`,
            fid,
            `f${i}.txt`,
            `f${i}.txt`,
            v2,
            ts,
            ts,
          );
          db.run(
            `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at)
             VALUES (?, ?, 1, ?, 1, 'text/plain', 'text/plain', '"e"', ?, 'ready', ?)`,
            v1,
            fid,
            `talorys/max-cap-inst/originals/${fid}/${v1}/a`,
            sha,
            ts,
          );
          db.run(
            `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at)
             VALUES (?, ?, 2, ?, 1, 'text/plain', 'text/plain', '"e"', ?, 'ready', ?)`,
            v2,
            fid,
            `talorys/max-cap-inst/originals/${fid}/${v2}/a`,
            sha,
            ts,
          );
        }
        a.services.files.quota.recomputeLedger(true);
      });

      const exported = exportMultipartViaService(backup, { pin: true, partMaxBytes: 4 * 1024 * 1024 });
      expect(exported.index.totals.files).toBe(FILE_LIMITS.maxFiles);
      expect(exported.index.totals.versions).toBe(FILE_LIMITS.maxVersions);
      expect(exported.index.totals.ready_versions).toBe(FILE_LIMITS.maxVersions);
      expect(exported.index.total_parts).toBeGreaterThanOrEqual(2);
      expect(backup.cancelExportPin(exported.session.pin_id!)).toBe(FILE_LIMITS.maxVersions);

      // Wipe and restore full 10,000 files + 20,000 versions cleanly!
      db.transaction(() => {
        db.run(`UPDATE tal_files SET current_version_id = NULL`);
        db.run(`DELETE FROM tal_file_versions`);
        db.run(`DELETE FROM tal_files`);
        a.services.files.quota.recomputeLedger(true);
      });

      const impSess = backup.startImportSession(exported.index);
      for (let i = 1; i <= impSess.total_parts; i++) {
        backup.uploadImportPart(impSess.session_id, i, exported.rawParts.get(i)!);
      }
      const committed = backup.commitImportSession(impSess.session_id);
      expect(committed.imported.files_imported).toBe(FILE_LIMITS.maxFiles);
      expect(committed.imported.versions_awaiting_binary).toBe(FILE_LIMITS.maxVersions);
      expect(a.services.files.quota.ledger().file_count).toBe(FILE_LIMITS.maxFiles);
      expect(a.services.files.quota.ledger().version_count).toBe(FILE_LIMITS.maxVersions);
      expect(a.services.files.quota.checkLedgerConsistency().ok).toBe(true);
    });
  }, 45_000);

  it("validates cross-part relationships, out-of-order/duplicate/corrupted/missing parts, resumable retries, and quota invariants", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("rel-inst");
      a.services.files.setStorageForTest(storage);
      const backup = a.services.files.backup;

      const project = a.services.projects.create({ name: "Proj" });
      const task = a.services.tasks.create({ title: "Task", project_id: project.id });
      const note = a.services.notes.create({ title: "Note", content: "Body", project_id: project.id });
      const conv = a.services.conversations.create("Chat");
      const msg = a.services.conversations.addMessage({ conversation_id: conv.id, role: "user", content: "Hi" });

      const rootFolder = a.services.files.createFolder({ name: "RootFolder" });
      const childFolder = a.services.files.createFolder({ name: "ChildFolder", parent_id: rootFolder.id });
      const ts = "2026-06-03T10:00:00.000Z";
      const filePayloads = new Map<string, Uint8Array>();

      // Create 12 files with nested folders, multiple versions, and links, then split with small 4 KiB parts
      // so folders, files, versions, and links span multiple distinct parts!
      const createdFiles: { fid: string; v1: string; v2: string }[] = [];
      for (let i = 0; i < 12; i++) {
        const fid = crypto.randomUUID();
        const v1 = crypto.randomUUID();
        const v2 = crypto.randomUUID();
        const b1 = new TextEncoder().encode(`payload-v1-${i}`);
        const b2 = new TextEncoder().encode(`payload-v2-${i}-updated`);
        filePayloads.set(v1, b1);
        filePayloads.set(v2, b2);
        const k1 = `talorys/rel-inst/originals/${fid}/${v1}/a1`;
        const k2 = `talorys/rel-inst/originals/${fid}/${v2}/a2`;
        await storage.put(k1, b1);
        await storage.put(k2, b2);
        db.transaction(() => {
          db.run(
            `INSERT INTO tal_files (id, folder_id, name, name_key, description, favorite, current_version_id, state, revision, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, ?, 'active', 1, ?, ?)`,
            fid,
            i % 2 === 0 ? rootFolder.id : childFolder.id,
            `item-${i}.txt`,
            `item-${i}.txt`,
            `Description for item ${i} — 中文/한국어/日本語 🚀 ${"x".repeat(400)}`,
            v2,
            ts,
            ts,
          );
          db.run(
            `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at)
             VALUES (?, ?, 1, ?, ?, 'text/plain', 'text/plain', '"e1"', ?, 'ready', ?)`,
            v1,
            fid,
            k1,
            b1.byteLength,
            sha256Hex(b1),
            ts,
          );
          db.run(
            `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at)
             VALUES (?, ?, 2, ?, ?, 'text/plain', 'text/plain', '"e2"', ?, 'ready', ?)`,
            v2,
            fid,
            k2,
            b2.byteLength,
            sha256Hex(b2),
            ts,
          );
          a.services.files.quota.recomputeLedger(true);
        });
        if (i === 0) {
          a.services.files.links.attach("task", task.id, fid, v2);
          a.services.files.links.attach("project", project.id, fid, null);
          a.services.files.links.attach("note", note.id, fid, null);
          a.services.files.links.attachToMessage(msg.id, [{ file_id: fid, version_id: v1 }]);
        }
        createdFiles.push({ fid, v1, v2 });
      }

      const exported = exportMultipartViaService(backup, { pin: true, partMaxBytes: 4096 });
      expect(exported.index.total_parts).toBeGreaterThanOrEqual(4);
      backup.cancelExportPin(exported.session.pin_id!);

      // Wipe files/folders/links (keeping task/project/note/message & a local unrelated file to verify zero corruption).
      db.transaction(() => {
        db.run(`UPDATE tal_files SET current_version_id = NULL`);
        db.run(`UPDATE tal_folders SET parent_id = NULL`);
        for (const t of ["tal_task_files", "tal_project_files", "tal_note_files", "tal_message_files", "tal_file_versions", "tal_files", "tal_folders"]) {
          db.run(`DELETE FROM ${t}`);
        }
        db.run(`UPDATE tal_conversations SET doc_protected = 0 WHERE id = ?`, conv.id);
        a.services.files.quota.recomputeLedger(true);
      });
      storage.objects.clear();

      // 1. Start session, upload ONLY part 2 & part 4 (out of order!), attempt commit -> fails with missing_part_indices, ZERO live rows written!
      const s1 = backup.startImportSession(exported.index);
      expect(s1.resumed).toBe(false);
      backup.uploadImportPart(s1.session_id, exported.index.total_parts, exported.rawParts.get(exported.index.total_parts)!);
      backup.uploadImportPart(s1.session_id, 2, exported.rawParts.get(2)!);
      expect(() => backup.commitImportSession(s1.session_id)).toThrow(/missing.*part/i);
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_files`)?.n).toBe(0);
      expect(a.services.files.quota.checkLedgerConsistency().ok).toBe(true);

      // 2. Retrying an already uploaded part is idempotent!
      const dupRetry = backup.uploadImportPart(s1.session_id, 2, exported.rawParts.get(2)!);
      expect(dupRetry.already_uploaded).toBe(true);

      // 3. Corrupted part (1 byte flipped) is rejected immediately without losing previously uploaded parts!
      const part1Bytes = exported.rawParts.get(1)!;
      const corruptedPart1 = new Uint8Array(part1Bytes);
      const flipIdx = corruptedPart1.length - 5;
      corruptedPart1[flipIdx] = (corruptedPart1[flipIdx] ?? 0) ^ 0xff;
      expect(() => backup.uploadImportPart(s1.session_id, 1, corruptedPart1)).toThrow();
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_files`)?.n).toBe(0);

      // 4. Resuming the same snapshot_id returns the exact existing session with missing parts only!
      const resumed = backup.startImportSession(exported.index);
      expect(resumed.session_id).toBe(s1.session_id);
      expect(resumed.resumed).toBe(true);
      expect(resumed.uploaded_part_indices).toEqual([2, exported.index.total_parts]);
      expect(resumed.missing_part_indices).toContain(1);

      // 5. Upload remaining missing parts (including retrying part 1 with good bytes!) and commit!
      for (const idx of resumed.missing_part_indices) {
        backup.uploadImportPart(resumed.session_id, idx, exported.rawParts.get(idx)!);
      }
      const committed = backup.commitImportSession(resumed.session_id);
      expect(committed.imported.folders_imported).toBe(2);
      expect(committed.imported.files_imported).toBe(12);
      expect(committed.imported.versions_awaiting_binary).toBe(24);
      expect(committed.imported.links_imported).toBe(4);
      expect(committed.imported.conflicts).toEqual([]);
      expect(a.services.conversations.isDocumentProtected(conv.id)).toBe(true);

      // 6. Idempotent commit replay returns identical summary!
      const replayed = backup.commitImportSession(resumed.session_id);
      expect(replayed.imported).toEqual(committed.imported);

      // 7. Restore binaries with SHA-256 verification!
      for (const [vid, bytes] of filePayloads) {
        const res = await backup.importObject(vid, streamFrom(bytes), { contentLengthHeader: String(bytes.byteLength) });
        expect(res.verified).toBe(true);
      }
      expect(a.services.files.files.requireRow(createdFiles[0]!.fid).state).toBe("active");
      expect(a.services.files.files.requireRow(createdFiles[0]!.fid).current_version_id).toBe(createdFiles[0]!.v2);
      expect(a.services.files.links.listForEntity("task", task.id)).toHaveLength(1);
      expect(a.services.files.links.listForEntity("project", project.id)).toHaveLength(1);
      expect(a.services.files.links.listForEntity("note", note.id)).toHaveLength(1);
      expect(a.services.files.quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("detects concurrent file changes during export, preserves local versions on invalid/conflicting restores, and expires abandoned sessions", async () => {
    await inAgent(async (a) => {
      const db = a.services.db;
      const storage = new MemoryFileStorage("race-inst");
      let fakeNow = Date.parse("2026-06-05T12:00:00.000Z");
      const nowMs = () => fakeNow;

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
        isEnabled: () => true,
        nowMs,
      });

      const ts = new Date(fakeNow).toISOString();
      const ids: { fid: string; vid: string }[] = [];
      for (let i = 0; i < 8; i++) {
        const fid = crypto.randomUUID();
        const vid = crypto.randomUUID();
        const body = new TextEncoder().encode(`concurrent-file-${i}`);
        const key = `talorys/race-inst/originals/${fid}/${vid}/a1`;
        await storage.put(key, body);
        db.transaction(() => {
          db.run(
            `INSERT INTO tal_files (id, folder_id, name, name_key, description, favorite, current_version_id, state, revision, created_at, updated_at)
             VALUES (?, NULL, ?, ?, ?, 0, ?, 'active', 1, ?, ?)`,
            fid,
            `c-${i}.txt`,
            `c-${i}.txt`,
            "d".repeat(600),
            vid,
            ts,
            ts,
          );
          db.run(
            `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, etag, sha256, state, created_at)
             VALUES (?, ?, 1, ?, ?, 'text/plain', 'text/plain', '"e"', ?, 'ready', ?)`,
            vid,
            fid,
            key,
            body.byteLength,
            sha256Hex(body),
            ts,
          );
          quota.recomputeLedger(true);
        });
        ids.push({ fid, vid });
      }

      // 1. Unrelated task write during export does NOT invalidate Files export snapshot!
      const expOk = backup.startExportSession({ pin: true, partMaxBytes: 4096 });
      const p1Ok = backup.exportPart(expOk.snapshot_id, expOk.initial_cursor);
      expect(p1Ok.done).toBe(false);
      a.services.tasks.create({ title: "Unrelated task while exporting files" });
      const p2Ok = backup.exportPart(expOk.snapshot_id, p1Ok.nextCursor);
      expect(p2Ok.descriptor.part_index).toBe(2);

      // Renew active export pin before expiry works, and cannot resurrect after expiry!
      fakeNow += 60 * 60_000; // +1h
      const renewed = backup.renewExportPin(expOk.pin_id!);
      expect(Date.parse(renewed.expires_at)).toBeGreaterThan(Date.parse(expOk.expires_at));
      backup.cancelExportSession(expOk.snapshot_id);
      expect(() => backup.renewExportPin(expOk.pin_id!)).toThrow(/expired/i);

      // 2. Concurrent file mutation during export invalidates snapshot and releases pins!
      const expRace = backup.startExportSession({ pin: true, partMaxBytes: 4096 });
      const p1Race = backup.exportPart(expRace.snapshot_id, expRace.initial_cursor);
      expect(p1Race.done).toBe(false);
      db.run(`UPDATE tal_files SET name = 'renamed-mid-export.txt' WHERE id = ?`, ids[0]!.fid);
      expect(() => backup.exportPart(expRace.snapshot_id, p1Race.nextCursor)).toThrow(/Library changed during backup export/i);
      expect(jobRepo.hasActiveExportPin(expRace.pin_id!, ids[0]!.vid)).toBe(false);

      // 3. Cross-part invalid current_version_id & cross-part folder cycle are rejected atomically with ZERO live changes!
      const existingLocalFile = filesRepo.requireRow(ids[0]!.fid);
      const makeCustomPart = (
        snapshotId: string,
        partIndex: number,
        records: { folders: unknown[]; files: unknown[]; versions: unknown[]; links: unknown[] },
      ) => {
        const canonical = JSON.stringify(records);
        const partObj = {
          format: "talorys-files-manifest-part",
          version: 2,
          snapshot_id: snapshotId,
          part_index: partIndex,
          part_id: `part-${String(partIndex).padStart(4, "0")}`,
          exported_at: ts,
          metadata_only: false,
          records,
          counts: {
            folders: records.folders.length,
            files: records.files.length,
            versions: records.versions.length,
            links: records.links.length,
          },
          records_sha256: sha256Hex(canonical),
        };
        const json = JSON.stringify(partObj);
        const bytes = new TextEncoder().encode(json);
        return {
          bytes,
          descriptor: {
            part_index: partIndex,
            part_id: partObj.part_id,
            filename: `talorys-files-manifest-part-${String(partIndex).padStart(4, "0")}.json`,
            byte_length: bytes.byteLength,
            sha256: sha256Hex(bytes),
            records_sha256: partObj.records_sha256,
            counts: partObj.counts,
          },
        };
      };

      const cycSnap = crypto.randomUUID();
      const folA = crypto.randomUUID();
      const folB = crypto.randomUUID();
      const cycP1 = makeCustomPart(cycSnap, 1, {
        folders: [{ id: folA, parent_id: folB, name: "A", created_at: ts, updated_at: ts }],
        files: [],
        versions: [],
        links: [],
      });
      const cycP2 = makeCustomPart(cycSnap, 2, {
        folders: [{ id: folB, parent_id: folA, name: "B", created_at: ts, updated_at: ts }],
        files: [],
        versions: [],
        links: [],
      });
      const cycIndex: FileBackupManifestIndex = {
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_MULTIPART_VERSION,
        multipart: true,
        snapshot_id: cycSnap,
        exported_at: ts,
        metadata_only: false,
        part_max_bytes: 4096,
        total_parts: 2,
        totals: { folders: 2, files: 0, versions: 0, ready_versions: 0, missing_versions: 0, unverified_versions: 0, links: 0, total_binary_bytes: 0 },
        parts: [cycP1.descriptor, cycP2.descriptor],
        manifest_sha256: sha256Hex(manifestDigestInput([cycP1.descriptor, cycP2.descriptor])),
      };
      const cycSess = backup.startImportSession(cycIndex);
      backup.uploadImportPart(cycSess.session_id, 1, cycP1.bytes);
      backup.uploadImportPart(cycSess.session_id, 2, cycP2.bytes);
      expect(() => backup.commitImportSession(cycSess.session_id)).toThrow(/cycle/i);
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_folders`)?.n).toBe(0);
      expect(filesRepo.requireRow(ids[0]!.fid).name).toBe(existingLocalFile.name);
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 3b. Cross-part invalid current_version_id (file in part 1 pointing to version belonging to another file in part 2) rejected atomically!
      const badPtrSnap = crypto.randomUUID();
      const f1 = crypto.randomUUID();
      const f2 = crypto.randomUUID();
      const v2 = crypto.randomUUID();
      const ptrP1 = makeCustomPart(badPtrSnap, 1, {
        folders: [],
        files: [
          { id: f1, folder_id: null, name: "a.txt", description: "", favorite: false, current_version_id: v2, state: "active", created_at: ts, updated_at: ts, trashed_at: null },
          { id: f2, folder_id: null, name: "b.txt", description: "", favorite: false, current_version_id: v2, state: "active", created_at: ts, updated_at: ts, trashed_at: null },
        ],
        versions: [],
        links: [],
      });
      const ptrP2 = makeCustomPart(badPtrSnap, 2, {
        folders: [],
        files: [],
        versions: [
          { id: v2, file_id: f2, version_number: 1, size_bytes: 5, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Hex("hello"), state: "ready", created_at: ts },
        ],
        links: [],
      });
      const ptrIndex: FileBackupManifestIndex = {
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_MULTIPART_VERSION,
        multipart: true,
        snapshot_id: badPtrSnap,
        exported_at: ts,
        metadata_only: false,
        part_max_bytes: 4096,
        total_parts: 2,
        totals: { folders: 0, files: 2, versions: 1, ready_versions: 1, missing_versions: 0, unverified_versions: 0, links: 0, total_binary_bytes: 5 },
        parts: [ptrP1.descriptor, ptrP2.descriptor],
        manifest_sha256: sha256Hex(manifestDigestInput([ptrP1.descriptor, ptrP2.descriptor])),
      };
      const ptrSess = backup.startImportSession(ptrIndex);
      backup.uploadImportPart(ptrSess.session_id, 1, ptrP1.bytes);
      backup.uploadImportPart(ptrSess.session_id, 2, ptrP2.bytes);
      expect(() => backup.commitImportSession(ptrSess.session_id)).toThrow(/belonging to another file/i);
      expect(filesRepo.getRow(f1)).toBeNull();
      expect(filesRepo.getRow(f2)).toBeNull();
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 3c. Duplicate file ID across two different parts rejected immediately on part 2 upload!
      const dupSnap = crypto.randomUUID();
      const dupFid = crypto.randomUUID();
      const dupP1 = makeCustomPart(dupSnap, 1, {
        folders: [],
        files: [{ id: dupFid, folder_id: null, name: "dup.txt", description: "", favorite: false, current_version_id: null, state: "active", created_at: ts, updated_at: ts, trashed_at: null }],
        versions: [],
        links: [],
      });
      const dupP2 = makeCustomPart(dupSnap, 2, {
        folders: [],
        files: [{ id: dupFid, folder_id: null, name: "dup2.txt", description: "", favorite: false, current_version_id: null, state: "active", created_at: ts, updated_at: ts, trashed_at: null }],
        versions: [],
        links: [],
      });
      const dupIndex: FileBackupManifestIndex = {
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_MULTIPART_VERSION,
        multipart: true,
        snapshot_id: dupSnap,
        exported_at: ts,
        metadata_only: false,
        part_max_bytes: 4096,
        total_parts: 2,
        totals: { folders: 0, files: 2, versions: 0, ready_versions: 0, missing_versions: 0, unverified_versions: 0, links: 0, total_binary_bytes: 0 },
        parts: [dupP1.descriptor, dupP2.descriptor],
        manifest_sha256: sha256Hex(manifestDigestInput([dupP1.descriptor, dupP2.descriptor])),
      };
      const dupSess = backup.startImportSession(dupIndex);
      backup.uploadImportPart(dupSess.session_id, 1, dupP1.bytes);
      expect(() => backup.uploadImportPart(dupSess.session_id, 2, dupP2.bytes)).toThrow(/duplicate file ID/i);
      expect(filesRepo.getRow(dupFid)).toBeNull();
      backup.cancelImportSession(dupSess.session_id);
      backup.cancelImportSession(ptrSess.session_id);

      // 3d. Existing local data conflict: conflicting version SHA-256 reported in `conflicts`, local active version untouched!
      const confSnap = crypto.randomUUID();
      const confP1 = makeCustomPart(confSnap, 1, {
        folders: [],
        files: [{ id: ids[0]!.fid, folder_id: null, name: "older-backup.txt", description: "", favorite: false, current_version_id: ids[0]!.vid, state: "active", created_at: ts, updated_at: ts, trashed_at: null }],
        versions: [{ id: ids[0]!.vid, file_id: ids[0]!.fid, version_number: 1, size_bytes: 999, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256Hex("conflicting-content"), state: "ready", created_at: ts }],
        links: [],
      });
      const confIndex: FileBackupManifestIndex = {
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_MULTIPART_VERSION,
        multipart: true,
        snapshot_id: confSnap,
        exported_at: ts,
        metadata_only: false,
        part_max_bytes: 4096,
        total_parts: 1,
        totals: { folders: 0, files: 1, versions: 1, ready_versions: 1, missing_versions: 0, unverified_versions: 0, links: 0, total_binary_bytes: 999 },
        parts: [confP1.descriptor],
        manifest_sha256: sha256Hex(manifestDigestInput([confP1.descriptor])),
      };
      const confSess = backup.startImportSession(confIndex);
      backup.uploadImportPart(confSess.session_id, 1, confP1.bytes);
      const confRes = backup.commitImportSession(confSess.session_id);
      expect(confRes.imported.conflicts_count).toBe(1);
      expect(confRes.imported.conflicts[0]).toMatchObject({ version_id: ids[0]!.vid, reason: "immutable_version_collision" });
      expect(filesRepo.requireRow(ids[0]!.fid).name).toBe(existingLocalFile.name);
      expect(filesRepo.getVersionRow(ids[0]!.vid)?.state).toBe("ready");
      expect(quota.checkLedgerConsistency().ok).toBe(true);

      // 4. Abandoned export & import sessions expire cleanly and cascade staging rows!
      const cancelled = backup.startExportSession({ pin: true });
      backup.cancelExportSession(cancelled.snapshot_id);
      const cancelledRow = () => db.one("SELECT status FROM tal_file_export_sessions WHERE snapshot_id = ?", cancelled.snapshot_id);
      const abandonedExp = backup.startExportSession({ pin: true, partMaxBytes: 4096 });
      expect(jobRepo.nextWorkDeadline()).toBeTruthy();
      backup.expireStaleBackupSessions();
      expect(cancelledRow()).toBeTruthy();
      expect(jobRepo.hasActiveExportPin(abandonedExp.pin_id!, ids[0]!.vid)).toBe(true);
      fakeNow += 8 * 60 * 60_000; // +8 hours past both export pin TTL (2h) and import staging TTL (6h)
      const expiredSessions = backup.expireStaleBackupSessions();
      expect(cancelledRow()).toBeFalsy();
      expect(expiredSessions).toBeGreaterThanOrEqual(2);
      expect(jobRepo.hasActiveExportPin(abandonedExp.pin_id!, ids[0]!.vid)).toBe(false);
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_import_folders`)?.n).toBe(0);
      expect(db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_file_import_sessions WHERE id = ?`, cycSess.session_id)?.n).toBe(0);
      expect(quota.checkLedgerConsistency().ok).toBe(true);
    });
  });

  it("works end-to-end over HTTP routes (multipart v2 and legacy v1 compatibility) with owner session & CSRF", async () => {
    const storage = new MemoryFileStorage("http-multipart");
    await inAgent((a) => {
      a.services.files.setStorageForTest(storage);
    });

    const c = await loggedIn();
    // Seed one file via legacy single-manifest import (v1 compatibility check)
    const fid = crypto.randomUUID();
    const vid = crypto.randomUUID();
    const body = new TextEncoder().encode("legacy-and-v2-http-body");
    const sha = sha256Hex(body);
    const ts = "2026-06-06T10:00:00.000Z";
    const v1Manifest = {
      format: FILE_BACKUP_FORMAT,
      version: FILE_BACKUP_VERSION,
      snapshot_id: "v1-compat-snap",
      exported_at: ts,
      metadata_only: false,
      folders: [],
      files: [{ id: fid, folder_id: null, name: "compat.txt", description: "你好世界 🎉", favorite: false, current_version_id: vid, state: "active", created_at: ts, updated_at: ts, trashed_at: null }],
      versions: [{ id: vid, file_id: fid, version_number: 1, size_bytes: body.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha, state: "ready", created_at: ts }],
      links: [],
      missing_versions: [],
      unverified_versions: [],
    };
    const v1Imp = await c.call("/api/files/backup/import/manifest", { method: "POST", body: v1Manifest });
    expect(v1Imp.status).toBe(200);

    // Export via HTTP v2 multipart endpoints
    const startRes = await c.call("/api/files/backup/export/sessions", {
      method: "POST",
      body: { pin: false, metadata_only: true, part_max_bytes: 4096 },
    });
    expect(startRes.status).toBe(201);
    const { session } = (await startRes.json()) as {
      session: { snapshot_id: string; initial_cursor: string; exported_at: string; app_version: string; part_max_bytes: number; totals: FileBackupManifestIndex["totals"] };
    };
    const partRes = await c.call(
      `/api/files/backup/export/sessions/${session.snapshot_id}/part?cursor=${encodeURIComponent(session.initial_cursor)}`,
    );
    expect(partRes.status).toBe(200);
    expect(partRes.headers.get("x-backup-done")).toBe("true");
    const partBytes = new Uint8Array(await partRes.arrayBuffer());
    const partJson = JSON.parse(new TextDecoder().decode(partBytes));
    expect(partJson.records.files[0].description).toBe("你好世界 🎉");
    expect(sha256Hex(partBytes)).toBe(partRes.headers.get("x-backup-part-sha256"));
  });
});
