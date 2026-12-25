import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { BASE, bearer, client, inAgent, loggedIn, type Client } from "./helpers";
import { MemoryFileStorage, R2FileStorage } from "../src/files/storage";
import { MIGRATIONS, migrate } from "../src/db/migrations";
import type { Database } from "../src/db/database";

let keySeq = 0;
const uniqKey = (prefix = "up") => `${prefix}-${Date.now()}-${++keySeq}-${Math.random().toString(36).slice(2, 8)}`;

async function putBinary(
  c: Client,
  path: string,
  bytes: Uint8Array,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "cf-connecting-ip": c.ip,
    "x-talorys-request": "1",
    origin: BASE,
    "content-type": "application/octet-stream",
    ...(c.cookie ? { cookie: c.cookie } : {}),
    ...extraHeaders,
  };
  return (exports as unknown as { default: Fetcher }).default.fetch(
    new Request(`${BASE}${path}`, { method: "PUT", headers, body: bytes }),
  );
}

async function uploadFile(
  c: Client,
  opts: {
    name: string;
    content: string | Uint8Array;
    mimeType?: string;
    folderId?: string | null;
    replaceFileId?: string;
    expectedFileRevision?: number;
    idempotencyKey?: string;
  },
) {
  const bytes = typeof opts.content === "string" ? new TextEncoder().encode(opts.content) : opts.content;
  const initRes = await c.call("/api/files/uploads", {
    method: "POST",
    body: {
      idempotency_key: opts.idempotencyKey ?? uniqKey("upload"),
      name: opts.name,
      size_bytes: bytes.byteLength,
      mime_type: opts.mimeType ?? "text/plain",
      folder_id: opts.folderId ?? null,
      ...(opts.replaceFileId
        ? { replace_file_id: opts.replaceFileId, expected_file_revision: opts.expectedFileRevision }
        : {}),
    },
  });
  expect(initRes.status, `init failed: ${initRes.status}`).toBe(201);
  const { upload } = (await initRes.json()) as { upload: { id: string } };

  const putRes = await putBinary(c, `/api/files/uploads/${upload.id}/content`, bytes, {
    "content-length": String(bytes.byteLength),
  });
  expect(putRes.status, `put failed: ${putRes.status}`).toBe(200);

  const compRes = await c.call(`/api/files/uploads/${upload.id}/complete`, { method: "POST", body: {} });
  expect(compRes.status, `complete failed: ${compRes.status}`).toBe(200);
  return (await compRes.json()) as {
    extraction_job_id: string | null;
    file: { id: string; revision: number; name: string; current_version_id: string; state: string; preview_kind: string; current_version: { id: string; detected_mime: string; size_bytes: number; sha256: string } };
    version: { id: string; version_number: number; detected_mime: string; size_bytes: number; sha256: string };
  };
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
        "tal_file_upload_attempts",
        "tal_file_uploads",
        "tal_file_versions",
        "tal_files",
        "tal_folders",
      ]) {
        db.run(`DELETE FROM ${table}`);
      }
      a.services.files.quota.recomputeLedger(true);
      db.run(`UPDATE tal_file_usage SET degraded = 0, orphan_count = 0, missing_count = 0, reconcile_cursor = NULL WHERE id = 1`);
    });
  });
}

describe("Files storage adapter & migration checks", () => {
  it("R2FileStorage enforces managed prefix and delegates put/head/get/range/delete/list", async () => {
    const map = new Map<string, { bytes: Uint8Array; contentType?: string; etag: string }>();
    const fakeBucket = {
      async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null, opts?: R2PutOptions) {
        if (opts?.onlyIf && typeof opts.onlyIf === "object" && "etagDoesNotMatch" in opts.onlyIf && opts.onlyIf.etagDoesNotMatch === "*" && map.has(key)) {
          return null;
        }
        const bytes =
          typeof value === "string"
            ? new TextEncoder().encode(value)
            : value instanceof Uint8Array
              ? new Uint8Array(value)
              : new Uint8Array();
        const etag = `"e-${map.size + 1}"`;
        map.set(key, { bytes, contentType: opts?.httpMetadata && "contentType" in opts.httpMetadata ? opts.httpMetadata.contentType : undefined, etag });
        return { key, size: bytes.byteLength, etag, httpEtag: etag, httpMetadata: opts?.httpMetadata };
      },
      async head(key: string) {
        const hit = map.get(key);
        if (!hit) return null;
        return { key, size: hit.bytes.byteLength, etag: hit.etag, httpEtag: hit.etag, httpMetadata: { contentType: hit.contentType } };
      },
      async get(key: string, opts?: R2GetOptions) {
        const hit = map.get(key);
        if (!hit) return null;
        let slice = hit.bytes;
        if (opts?.range && "offset" in opts.range && typeof opts.range.offset === "number") {
          const offset = opts.range.offset;
          const len = opts.range.length ?? hit.bytes.byteLength - offset;
          slice = hit.bytes.subarray(offset, offset + len);
        }
        return {
          key,
          size: hit.bytes.byteLength,
          etag: hit.etag,
          httpEtag: hit.etag,
          httpMetadata: { contentType: hit.contentType },
          body: new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(slice);
              ctrl.close();
            },
          }),
        };
      },
      async delete(key: string | string[]) {
        const keys = Array.isArray(key) ? key : [key];
        expect(keys.length).toBeLessThanOrEqual(1000);
        for (const k of keys) map.delete(k);
      },
      async list(opts?: R2ListOptions) {
        const prefix = opts?.prefix ?? "";
        const objects = [...map.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ key: k, size: v.bytes.byteLength, etag: v.etag, httpEtag: v.etag, httpMetadata: { contentType: v.contentType } }));
        return { objects, truncated: false };
      },
    } as unknown as R2Bucket;

    const storage = new R2FileStorage(fakeBucket, "inst-1");
    const validKey = "talorys/inst-1/objects/sample.bin";
    await storage.put(validKey, "hello world", { contentType: "text/plain", onlyIfAbsent: true });
    // Duplicate conditional put must reject
    await expect(storage.put(validKey, "dup", { onlyIfAbsent: true })).rejects.toThrow(/already exists/i);
    // Unmanaged foreign key must be rejected
    await expect(storage.put("foreign/key.bin", "nope")).rejects.toThrow();
    await expect(storage.delete("foreign/key.bin")).rejects.toThrow();

    const meta = await storage.head(validKey);
    expect(meta?.size).toBe(11);
    const partial = await storage.get(validKey, { range: { offset: 6, length: 5 } });
    expect(await new Response(partial!.body).text()).toBe("world");
    const listed = await storage.list();
    expect(listed.objects.map((o) => o.key)).toEqual([validKey]);
    await expect(storage.deleteMany([validKey, "foreign/key.bin"])).rejects.toThrow();
    expect(await storage.head(validKey)).not.toBeNull();
    await storage.deleteMany([...Array.from({ length: 1000 }, (_, i) => validKey + i), validKey]);
    expect(await storage.head(validKey)).toBeNull();
  });

  it("includes migrations 20-23 and upgrades cleanly while preserving existing tables", async () => {
    expect(MIGRATIONS.at(-1)?.version).toBe(23);
    await inAgent((a) => {
      const db = a.services.db as Database;
      // Re-running migrate is idempotent
      expect(migrate(db)).toBe(23);
      const tables = db
        .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tal_file%' OR name LIKE 'tal_%_files'`)
        .map((r) => r.name);
      expect(tables).toContain("tal_files");
      expect(tables).toContain("tal_file_versions");
      expect(tables).toContain("tal_file_uploads");
      expect(tables).toContain("tal_file_restore_attempts");
      expect(tables).toContain("tal_file_restore_targets");
      expect(tables).toContain("tal_file_export_sessions");
      expect(tables).toContain("tal_file_import_sessions");
      expect(tables).toContain("tal_file_import_parts");
      expect(tables).toContain("tal_file_import_pending");
      expect(tables).toContain("tal_file_chunks_fts");
      expect(tables).toContain("tal_task_files");
      expect(tables).toContain("tal_project_files");
      expect(tables).toContain("tal_note_files");
      expect(tables).toContain("tal_message_files");

      // Verify Migration 21 after() backfill: marks pre-existing file-linked/file-tool conversations
      // as doc_protected=1, leaves plain conversations untouched, and reconciles ledger & last_generation.
      const m21 = MIGRATIONS.find((m) => m.version === 21)!;
      const convPlain = a.services.conversations.create("Plain v20 conv");
      const convLinked = a.services.conversations.create("File-linked v20 conv");
      const convTool = a.services.conversations.create("File-tool v20 conv");
      const msgLinked = a.services.conversations.addMessage({ conversation_id: convLinked.id, role: "user", content: "hi" });
      a.services.conversations.addMessage({
        conversation_id: convTool.id,
        role: "assistant",
        content: "found file",
        tools: [{ id: "tool-1", name: "search_files", label: "Search files", status: "success" }],
      });
      const ts = new Date().toISOString();
      const fId = crypto.randomUUID();
      const vId = crypto.randomUUID();
      db.run(
        `INSERT INTO tal_files (id, name, name_key, current_version_id, state, created_at, updated_at) VALUES (?, 'backfill.txt', 'backfill.txt', ?, 'active', ?, ?)`,
        fId,
        vId,
        ts,
        ts,
      );
      db.run(
        `INSERT INTO tal_file_versions (id, file_id, version_number, object_key, size_bytes, declared_mime, detected_mime, state, created_at)
         VALUES (?, ?, 1, ?, 42, 'text/plain', 'text/plain', 'ready', ?)`,
        vId,
        fId,
        `talorys/mig-test/originals/${fId}/${vId}/1`,
        ts,
      );
      db.run(
        `INSERT INTO tal_message_files (id, message_id, file_id, version_id, created_at) VALUES (?, ?, ?, ?, ?)`,
        crypto.randomUUID(),
        msgLinked.id,
        fId,
        vId,
        ts,
      );
      db.run(
        `INSERT INTO tal_file_documents (version_id, active_generation, pending_generation, last_generation, status, updated_at)
         VALUES (?, 2, NULL, 0, 'ready', ?)`,
        vId,
        ts,
      );
      db.run(`UPDATE tal_conversations SET doc_protected = 0, doc_protected_at = NULL, doc_protected_reason = NULL`);
      db.run(`UPDATE tal_file_usage SET committed_bytes = 999999, file_count = 999 WHERE id = 1`);

      m21.after!(db);

      expect(a.services.conversations.isDocumentProtected(convPlain.id)).toBe(false);
      expect(a.services.conversations.isDocumentProtected(convLinked.id)).toBe(true);
      expect(a.services.conversations.isDocumentProtected(convTool.id)).toBe(true);
      expect(db.one<{ last_generation: number }>(`SELECT last_generation FROM tal_file_documents WHERE version_id = ?`, vId)?.last_generation).toBe(2);
      expect(a.services.files.quota.checkLedgerConsistency().ok).toBe(true);

      // Clean up test rows so subsequent tests start clean
      db.run(`DELETE FROM tal_message_files WHERE file_id = ?`, fId);
      db.run(`DELETE FROM tal_file_documents WHERE version_id = ?`, vId);
      db.run(`UPDATE tal_files SET current_version_id = NULL WHERE id = ?`, fId);
      db.run(`DELETE FROM tal_file_versions WHERE id = ?`, vId);
      db.run(`DELETE FROM tal_files WHERE id = ?`, fId);
      db.run(`DELETE FROM tal_messages WHERE conversation_id IN (?, ?, ?)`, convPlain.id, convLinked.id, convTool.id);
      db.run(`DELETE FROM tal_conversations WHERE id IN (?, ?, ?)`, convPlain.id, convLinked.id, convTool.id);
      a.services.files.quota.recomputeLedger(true);
    });
  });
});

describe("Files no-binding default mode", () => {
  it("opens long conversations without a Files binding", async () => {
    const c = await loggedIn();
    const id = await inAgent(({ services: s }) => {
      s.files.setStorageForTest(null);
      const conv = s.conversations.create("Long history");
      for (let i = 0; i < 101; i++) {
        s.conversations.addMessage({ conversation_id: conv.id, role: "user", content: String(i) });
      }
      return conv.id;
    });
    expect((await c.json(`/api/conversations/${id}`)).messages).toHaveLength(101);
  });

  it("reports configured:false, rejects uploads with 503 FILES_NOT_CONFIGURED, and keeps non-file routes unaffected", async () => {
    await inAgent((a) => a.services.files.setStorageForTest(null));
    const c = await loggedIn();

    const cap = await c.json("/api/files/capability");
    expect(cap.configured).toBe(false);
    expect(cap.available).toBe(false);

    const init = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: uniqKey("nobind"), name: "test.txt", size_bytes: 5 },
    });
    expect(init.status).toBe(503);
    const body = (await init.json()) as { error: { reason?: string } };
    expect(body.error.reason).toBe("FILES_NOT_CONFIGURED");

    // Non-file endpoints remain unaffected
    expect((await c.call("/api/tasks")).status).toBe(200);
    expect((await c.call("/api/today")).status).toBe(200);
  });
});

describe("Files API security, storage, uploads, folders, links & reconciliation", () => {
  let storage: MemoryFileStorage;

  beforeEach(async () => {
    storage = new MemoryFileStorage("test-inst");
    await resetFileTables();
    await inAgent((a) => {
      a.services.files.setStorageForTest(storage);
    });
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
    });
  });

  it("uses owner opt-in for automatic native and cloud extraction on upload and replacement", async () => {
    const c = await loggedIn();
    const pdf = { name: "example.pdf", mimeType: "application/pdf", content: "%PDF-1.7\nExample" };
    await inAgent(({ services }) => services.files.setConverterForTest(async () => ({ markdown: "Example", converter: "test" })));
    const setAuto = (autoExtract: boolean) => c.json("/api/settings", { method: "PATCH", body: { files: { autoExtract } } });
    try {
      const original = await uploadFile(c, pdf);
      expect(original.extraction_job_id).toBeNull();
      await setAuto(true);
      const native = await uploadFile(c, { name: "test.txt", content: "Extract me" });
      expect(native.extraction_job_id).toBeTruthy();
      const replaced = await uploadFile(c, {
        ...pdf, replaceFileId: original.file.id, expectedFileRevision: original.file.revision,
      });
      expect(replaced.extraction_job_id).toBeTruthy();
      await setAuto(false);
      expect((await uploadFile(c, pdf)).extraction_job_id).toBeNull();
    } finally {
      await setAuto(false);
      await inAgent(({ services }) => services.files.setConverterForTest(undefined));
    }
  });

  it("counts links and pinned versions beyond 25 IDs", async () => {
    const c = await loggedIn();
    const { file, version } = await uploadFile(c, { name: "linked.txt", content: "linked" });
    await inAgent(({ services: s }) => {
      const project = s.projects.create({ name: "Linked files" });
      s.files.links.attach("project", project.id, file.id, version.id);
      const ids = Array.from({ length: 99 }, () => crypto.randomUUID());
      expect(s.files.files.batchLinkCounts([...ids, file.id]).get(file.id)).toBe(1);
      expect(s.files.files.batchPinnedCountsByVersion([...ids, version.id]).get(version.id)).toBe(1);
    });
  });

  it("expires overdue trash between daily sweeps and waits for pinned files without spinning", async () => {
    const c = await loggedIn();
    const pinned = await uploadFile(c, { name: "pinned.txt", content: "pinned" });
    const due = await uploadFile(c, { name: "due.txt", content: "due" });
    await inAgent(async ({ services: { db, files, settings } }) => {
      await files.jobs.runReconciliationSweep();
      const pin = files.jobRepo.createExportPins(crypto.randomUUID(), [pinned.version.id], 60_000);
      for (const { file } of [pinned, due]) {
        files.trash(file.id, file.revision);
        db.run("UPDATE tal_files SET trashed_at = ? WHERE id = ?", "2020-01-01T00:00:00.000Z", file.id);
      }
      await files.jobs.processBatch();
      expect(files.files.requireRow(due.file.id).state).toBe("purging");
      await files.jobs.processBatch();
      expect(files.files.getRow(due.file.id)).toBeNull();
      expect(files.files.requireRow(pinned.file.id).state).toBe("trashed");
      const wake = settings.getJson<{ at: number }>("files.job_dispatcher_schedule");
      expect(wake?.at).toBe(Date.parse(files.jobRepo.nextExportPinExpiryAt()!));
      files.backup.cancelExportPin(pin);
      await files.jobs.processBatch();
      expect(files.files.requireRow(pinned.file.id).state).toBe("purging");
    });
  });

  it.each(["manual", "expired"])("purges every version beyond the first page (%s)", async (mode) => {
    await inAgent(async ({ services: { db, files } }) => {
      const id = crypto.randomUUID();
      const ts = "2020-01-01T00:00:00.000Z";
      db.run(
        `INSERT INTO tal_files(id,name,name_key,state,created_at,updated_at,trashed_at) VALUES (?,'a','a','trashed',?,?,?)`,
        id, ts, ts, ts,
      );
      for (let n = 1; n <= 101; n++) {
        const v = crypto.randomUUID();
        const key = `talorys/test-inst/originals/${id}/${v}/${crypto.randomUUID()}`;
        await storage.put(key, "a");
        db.run(
          `INSERT INTO tal_file_versions(id,file_id,version_number,object_key,size_bytes,declared_mime,detected_mime,state,created_at)
           VALUES(?,?,?,?,1,'text/plain','text/plain','ready',?)`,
          v, id, n, key, ts,
        );
        if (n === 1) {
          const derivative = `talorys/test-inst/derived/${v}/1/${crypto.randomUUID()}`;
          await storage.put(derivative, "b");
          db.run(
            `INSERT INTO tal_file_derivatives(id,version_id,generation,kind,object_key,size_bytes,state,created_at,updated_at)
             VALUES(?,?,1,'extracted_markdown',?,1,'active',?,?)`,
            crypto.randomUUID(), v, derivative, ts, ts,
          );
        }
      }
      files.quota.recomputeLedger();
      if (mode === "expired") expect(files.jobs.expireOldTrash()).toBe(1);
      else await files.purge(id, { expected_revision: 1 });
      expect(files.jobRepo.pendingCleanupStats()).toEqual({ count: 102, bytes: 102 });
      storage.faults.failNextDelete = new Error("Transient failure");
      expect((await files.jobs.executePurgeJob(id)).done).toBe(false);
      expect(files.files.getRow(id)?.state).toBe("purging");
      await files.jobs.processBatch();
      expect(files.files.getRow(id)).toBeNull();
      expect(storage.objects.size).toBe(0);
      expect(db.one(`SELECT 1 FROM tal_file_derivatives LIMIT 1`)).toBeNull();
      expect(files.quota.totalManagedBytes()).toBe(0);
    });
  });

  it("enforces owner cookie session, denies anonymous & PAT access, enforces CSRF/Origin, and validates UUIDs", async () => {
    const anon = client();
    expect((await anon.call("/api/files")).status).toBe(401);
    expect((await anon.call("/api/folders")).status).toBe(401);
    expect((await anon.call("/api/files/capability")).status).toBe(401);

    const owner = await loggedIn();
    // Enable remote access and create both read and write PATs
    expect((await owner.call("/api/remote/status", { method: "PATCH", body: { enabled: true } })).status).toBe(200);
    const readTok = (await owner.json("/api/remote/tokens", { method: "POST", body: { name: "r", scope: "read" } })).token.token as string;
    const writeTok = (await owner.json("/api/remote/tokens", { method: "POST", body: { name: "w", scope: "write" } })).token.token as string;

    for (const pat of [bearer(readTok), bearer(writeTok)]) {
      expect((await pat.call("/api/files")).status).toBe(403);
      expect((await pat.call("/api/files/capability")).status).toBe(403);
      expect((await pat.call("/api/folders")).status).toBe(403);
      expect((await pat.call("/api/tasks/11111111-1111-4111-8111-111111111111/files")).status).toBe(403);
      expect(
        (
          await pat.call("/api/files/uploads", {
            method: "POST",
            body: { idempotency_key: uniqKey("pat"), name: "a.txt", size_bytes: 5 },
          })
        ).status,
      ).toBe(403);
    }

    // Missing CSRF header -> 403
    const noCsrf = await (exports as unknown as { default: Fetcher }).default.fetch(
      new Request(`${BASE}/api/folders`, {
        method: "POST",
        headers: {
          "cf-connecting-ip": owner.ip,
          origin: BASE,
          "content-type": "application/json",
          cookie: owner.cookie!,
        },
        body: JSON.stringify({ name: "NoCSRF" }),
      }),
    );
    expect(noCsrf.status).toBe(403);

    // Foreign Origin -> 403
    const foreign = await owner.call("/api/folders", {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: { name: "Evil" },
    });
    expect(foreign.status).toBe(403);

    // Malformed UUID -> 400
    expect((await owner.call("/api/files/not-a-uuid")).status).toBe(400);
    expect((await owner.call("/api/folders/not-a-uuid", { method: "DELETE", body: { expected_revision: 1 } })).status).toBe(400);
  });

  it("sniffs MIME types, blocks spoofed HTML/SVG inline rendering, sanitizes Content-Disposition, and supports byte ranges", async () => {
    const c = await loggedIn();

    // 1. Spoofed SVG disguised as PNG
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
    const uploadedSvg = await uploadFile(c, {
      name: `bad";name.png`,
      content: svg,
      mimeType: "image/png",
    });
    expect(uploadedSvg.file.preview_kind).toBe("none");

    // Requesting inline disposition must still force attachment & application/octet-stream!
    const svgRes = await c.call(`/api/files/${uploadedSvg.file.id}/content?disposition=inline`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(svgRes.headers.get("content-disposition")).not.toContain(`bad";name`);
    expect(svgRes.headers.get("cache-control")).toBe("private, no-store");
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 2. Genuine PNG magic bytes
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const uploadedPng = await uploadFile(c, {
      name: "diagram.png",
      content: pngBytes,
      mimeType: "image/png",
    });
    expect(uploadedPng.file.preview_kind).toBe("image");
    expect(uploadedPng.version.detected_mime).toBe("image/png");

    // 3. Plain text file + HEAD + Range 206 + Suffix Range 206 + Invalid/Multi-range 416
    const textContent = "0123456789ABCDEF";
    const uploadedTxt = await uploadFile(c, {
      name: "sample.txt",
      content: textContent,
      mimeType: "text/plain",
    });

    const headRes = await c.call(`/api/files/${uploadedTxt.file.id}/content`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(textContent.length));
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(await headRes.text()).toBe("");

    const rangeRes = await c.call(`/api/files/${uploadedTxt.file.id}/content`, {
      headers: { range: "bytes=2-5" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 2-5/${textContent.length}`);
    expect(await rangeRes.text()).toBe("2345");

    const suffixRes = await c.call(`/api/files/${uploadedTxt.file.id}/content`, {
      headers: { range: "bytes=-4" },
    });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("content-range")).toBe(`bytes 12-15/${textContent.length}`);
    expect(await suffixRes.text()).toBe("CDEF");

    const multiRange = await c.call(`/api/files/${uploadedTxt.file.id}/content`, {
      headers: { range: "bytes=0-1, 4-5" },
    });
    expect(multiRange.status).toBe(416);

    const oobRange = await c.call(`/api/files/${uploadedTxt.file.id}/content`, {
      headers: { range: "bytes=999-1000" },
    });
    expect(oobRange.status).toBe(416);
    expect(oobRange.headers.get("content-range")).toBe(`bytes */${textContent.length}`);

    // Safe JSON preview endpoint for text
    const previewRes = await c.json(`/api/files/${uploadedTxt.file.id}/preview`);
    expect(previewRes.preview.preview_kind).toBe("text");
    expect(previewRes.preview.text).toBe(textContent);
  });

  it("handles idempotency, exact byte length verification, fault injection, cancel, active upload limit, and version replace fencing", async () => {
    const c = await loggedIn();

    // Idempotent init replay vs fingerprint conflict
    const key = uniqKey("idem");
    const first = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: key, name: "doc.txt", size_bytes: 5, mime_type: "text/plain" },
    });
    expect(first.status).toBe(201);
    const uploadId = ((await first.json()) as { upload: { id: string } }).upload.id;

    const replay = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: key, name: "doc.txt", size_bytes: 5, mime_type: "text/plain" },
    });
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as { upload: { id: string } }).upload.id).toBe(uploadId);

    const conflict = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: key, name: "different.txt", size_bytes: 5, mime_type: "text/plain" },
    });
    expect(conflict.status).toBe(409);

    // Short stream rejected
    const shortRes = await putBinary(c, `/api/files/uploads/${uploadId}/content`, new TextEncoder().encode("hi"), {
      "content-length": "2",
    });
    expect(shortRes.status).toBe(400);

    // Oversized stream rejected
    const bigRes = await putBinary(c, `/api/files/uploads/${uploadId}/content`, new TextEncoder().encode("123456789"), {
      "content-length": "9",
    });
    expect(bigRes.status).toBe(413);

    // Fault injection: R2 write failure -> retryable, then R2 write success followed by error -> orphan cleanup queued, then clean retry succeeds!
    storage.faults.failNextPut = new Error("Simulated R2 503");
    const failPut1 = await putBinary(c, `/api/files/uploads/${uploadId}/content`, new TextEncoder().encode("hello"), {
      "content-length": "5",
    });
    expect(failPut1.status).toBeGreaterThanOrEqual(500);

    storage.faults.failAfterPutWrite = new Error("Simulated post-write crash");
    const failPut2 = await putBinary(c, `/api/files/uploads/${uploadId}/content`, new TextEncoder().encode("hello"), {
      "content-length": "5",
    });
    expect(failPut2.status).toBeGreaterThanOrEqual(500);
    // An orphan object now exists in memory storage and should be in cleanup queue
    expect(storage.objects.size).toBe(1);

    // Retry PUT succeeds using a fresh attempt key
    const okPut = await putBinary(c, `/api/files/uploads/${uploadId}/content`, new TextEncoder().encode("hello"), {
      "content-length": "5",
    });
    expect(okPut.status).toBe(200);
    const comp = await c.call(`/api/files/uploads/${uploadId}/complete`, { method: "POST", body: {} });
    expect(comp.status).toBe(200);
    const created = (await comp.json()) as { file: { id: string; revision: number }; version: { id: string } };

    // Running durable cleanup deletes the failed attempt's orphan object while preserving the committed version!
    await inAgent((a) => a.services.files.jobs.processBatch());
    expect(storage.objects.size).toBe(1);

    // Replace active file with stale revision fails with 409
    const staleReplaceInit = await c.call("/api/files/uploads", {
      method: "POST",
      body: {
        idempotency_key: uniqKey("stale"),
        name: "doc.txt",
        size_bytes: 5,
        replace_file_id: created.file.id,
        expected_file_revision: created.file.revision + 99,
      },
    });
    expect(staleReplaceInit.status).toBe(409);

    // Valid replace creates immutable v2 and keeps v1 readable
    const v2 = await uploadFile(c, {
      name: "doc.txt",
      content: "hello v2",
      replaceFileId: created.file.id,
      expectedFileRevision: created.file.revision,
    });
    expect(v2.version.version_number).toBe(2);
    expect(v2.version.id).not.toBe(created.version.id);
    const v1Text = await (await c.call(`/api/files/${created.file.id}/content?version_id=${created.version.id}`)).text();
    const v2Text = await (await c.call(`/api/files/${created.file.id}/content?version_id=${v2.version.id}`)).text();
    expect(v1Text).toBe("hello");
    expect(v2Text).toBe("hello v2");

    // Active upload limit (max 3 simultaneous reserved uploads) & cancel releases slot
    const reservedIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await c.call("/api/files/uploads", {
        method: "POST",
        body: { idempotency_key: uniqKey(`lim-${i}`), name: `f${i}.txt`, size_bytes: 10 },
      });
      expect(r.status).toBe(201);
      reservedIds.push(((await r.json()) as { upload: { id: string } }).upload.id);
    }
    const fourth = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: uniqKey("lim-4"), name: "f4.txt", size_bytes: 10 },
    });
    expect(fourth.status).toBe(429);

    // Cancel one frees slot
    expect((await c.call(`/api/files/uploads/${reservedIds[0]}`, { method: "DELETE" })).status).toBe(200);
    const retryFourth = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: uniqKey("lim-4b"), name: "f4.txt", size_bytes: 10 },
    });
    expect(retryFourth.status).toBe(201);
  });

  it("enforces folder hierarchy, cycle detection, depth 16 limit, sibling uniqueness, and empty-only delete", async () => {
    const c = await loggedIn();
    const rootRes = await c.json("/api/folders", { method: "POST", body: { name: "Projects" } });
    const root = rootRes.folder as { id: string; revision: number };

    // Duplicate sibling name rejected
    const dupRes = await c.call("/api/folders", { method: "POST", body: { name: "projects" } });
    expect(dupRes.status).toBe(409);

    // Nested child
    const child = (await c.json("/api/folders", { method: "POST", body: { name: "Alpha", parent_id: root.id } })).folder as {
      id: string;
      revision: number;
    };

    // Moving root under its own child -> cycle rejected
    const cycleRes = await c.call(`/api/folders/${root.id}`, {
      method: "PATCH",
      body: { parent_id: child.id, expected_revision: root.revision },
    });
    expect(cycleRes.status).toBe(409);

    // Non-empty folder delete rejected
    const nonEmpty = await c.call(`/api/folders/${root.id}`, {
      method: "DELETE",
      body: { expected_revision: root.revision },
    });
    expect(nonEmpty.status).toBe(409);

    // Build depth up to max (16 levels: root=1, child=2, ..., L16=16) and verify 17th level is rejected
    let parentId = child.id;
    for (let depth = 3; depth <= 16; depth++) {
      const r = await c.call("/api/folders", { method: "POST", body: { name: `L${depth}`, parent_id: parentId } });
      expect(r.status, `depth ${depth}`).toBe(201);
      parentId = ((await r.json()) as { folder: { id: string } }).folder.id;
    }
    const tooDeep = await c.call("/api/folders", { method: "POST", body: { name: "L17", parent_id: parentId } });
    expect(tooDeep.status).toBe(400);

    // Empty leaf folder can be deleted cleanly
    const leaf = (await c.json("/api/folders", { method: "POST", body: { name: "TempEmpty" } })).folder as {
      id: string;
      revision: number;
    };
    expect(
      (await c.call(`/api/folders/${leaf.id}`, { method: "DELETE", body: { expected_revision: leaf.revision } })).status,
    ).toBe(200);
  });

  it("links one file across tasks/projects/notes without duplicating bytes, unlinks safely on parent delete, and enforces trash/restore/purge", async () => {
    const c = await loggedIn();
    const uploaded = await uploadFile(c, { name: "architecture.md", content: "# Architecture\nDetails here." });
    const fileId = uploaded.file.id;
    const objectsBeforeLinks = storage.objects.size;

    // Create project, note, and atomic task with file_ids
    const project = (await c.json("/api/projects", { method: "POST", body: { name: "Platform" } })).project as { id: string };
    const note = (await c.json("/api/notes", { method: "POST", body: { title: "Design Note", content: "See spec" } })).note as { id: string };
    const taskRes = await c.call("/api/tasks", {
      method: "POST",
      body: { title: "Implement Files", project_id: project.id, file_ids: [fileId] },
    });
    expect(taskRes.status).toBe(201);
    const task = ((await taskRes.json()) as { task: { id: string } }).task;

    // Attach same file to project and note
    expect((await c.call(`/api/projects/${project.id}/files`, { method: "POST", body: { file_id: fileId } })).status).toBe(201);
    expect((await c.call(`/api/notes/${note.id}/files`, { method: "POST", body: { file_id: fileId } })).status).toBe(201);

    // Zero byte duplication!
    expect(storage.objects.size).toBe(objectsBeforeLinks);

    // Project detail reports file_count
    const projDetail = await c.json(`/api/projects/${project.id}`);
    expect(projDetail.file_count).toBe(1);

    // Reverse links shows all 3 associations
    const linksPage = await c.json(`/api/files/${fileId}/links`);
    expect(linksPage.total).toBe(3);

    // Deleting parent task and note unlinks ONLY — file and R2 object remain intact!
    expect((await c.call(`/api/tasks/${task.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await c.call(`/api/notes/${note.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await c.call(`/api/files/${fileId}`)).status).toBe(200);
    expect(storage.objects.size).toBe(objectsBeforeLinks);
    expect((await c.json(`/api/files/${fileId}/links`)).total).toBe(1);

    // Trash file -> hidden from active list, blocks download & new attach
    const detail1 = (await c.json(`/api/files/${fileId}`)).file as { revision: number };
    const trashed = (await c.json(`/api/files/${fileId}`, { method: "DELETE", body: { expected_revision: detail1.revision } })).file as {
      revision: number;
      state: string;
    };
    expect(trashed.state).toBe("trashed");
    expect((await c.json("/api/files")).files).toHaveLength(0);
    expect((await c.call(`/api/files/${fileId}/content`)).status).toBe(409);

    const pinned = `version_id=${uploaded.version.id}`;
    expect((await c.call(`/api/files/${fileId}/content?${pinned}`)).status).toBe(409);
    expect((await c.call(`/api/files/${fileId}/content?${pinned}`, { method: "HEAD" })).status).toBe(409);
    expect((await c.json(`/api/files/${fileId}/preview?${pinned}`)).preview).toMatchObject({
      available: false, unavailable_reason: "trashed",
    });

    // Restore file
    const restored = (
      await c.json(`/api/files/${fileId}/restore`, { method: "POST", body: { expected_revision: trashed.revision } })
    ).file as { revision: number; state: string };
    expect(restored.state).toBe("active");

    // Trash again, then test purge impact check mismatch (1 live project link vs expected 0)
    const trashed2 = (
      await c.json(`/api/files/${fileId}`, { method: "DELETE", body: { expected_revision: restored.revision } })
    ).file as { revision: number };

    const wrongImpact = await c.call(`/api/files/${fileId}/purge`, {
      method: "POST",
      body: { confirm: "PURGE", expected_revision: trashed2.revision, expected_link_count: 0 },
    });
    expect(wrongImpact.status).toBe(409);

    // Valid purge removes R2 bytes and frees storage quota
    const purged = await c.call(`/api/files/${fileId}/purge`, {
      method: "POST",
      body: { confirm: "PURGE", expected_revision: trashed2.revision, expected_link_count: 1 },
    });
    expect(purged.status).toBe(200);
    expect(storage.objects.size).toBe(0);
    const usageAfter = await c.json("/api/files/usage");
    expect(usageAfter.storage.committed_bytes).toBe(0);
    expect(usageAfter.storage.total_managed_bytes).toBe(0);
    expect(usageAfter.storage.file_count).toBe(0);
  });

  it("runs owner health check and detects orphans & missing versions during reconciliation without touching foreign keys", async () => {
    const c = await loggedIn();
    const uploaded = await uploadFile(c, { name: "reconcile.txt", content: "tracked bytes" });

    // Health check passes
    const hc = await c.call("/api/files/health-check", { method: "POST", body: {} });
    expect(hc.status).toBe(200);
    expect(((await hc.json()) as { ok: boolean }).ok).toBe(true);

    // Inject an unmanaged foreign key AND a managed orphan key
    storage.objects.set("foreign/unrelated.bin", { bytes: new Uint8Array([1, 2]), etag: '"f1"' });
    storage.objects.set("talorys/test-inst/objects/orphan-key", { bytes: new Uint8Array([3, 4]), etag: '"o1"' });

    const rec1 = await c.json("/api/files/reconcile", { method: "POST", body: { enqueue_orphans: false } });
    expect(rec1.reconcile.orphanObjects).toBe(1);
    expect(rec1.reconcile.missingVersions).toBe(0);
    // Foreign key untouched!
    expect(storage.objects.has("foreign/unrelated.bin")).toBe(true);

    // Delete tracked version's object externally -> reconcile detects missing version
    for (const key of [...storage.objects.keys()]) {
      if (key.includes(uploaded.file.id)) storage.objects.delete(key);
    }
    const rec2 = await c.json("/api/files/reconcile", { method: "POST", body: { enqueue_orphans: false } });
    expect(rec2.reconcile.missingVersions).toBe(1);
    expect((await c.json(`/api/files/${uploaded.file.id}`)).file.state).toBe("missing");
  });
});
