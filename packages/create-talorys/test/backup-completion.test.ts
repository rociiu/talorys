import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BACKUP_EXIT_CODES,
  FILE_LIMITS,
  FILE_BACKUP_FORMAT,
  FILE_BACKUP_MANIFEST_FILENAME,
  FILE_BACKUP_MULTIPART_VERSION,
  FILE_BACKUP_PART_FORMAT,
  FILE_BACKUP_VERSION,
  canonicalPartRecordsJson,
  manifestDigestInput,
  type FileBackupManifestIndex,
  type FileBackupPartDescriptor,
} from "@talorys/shared";
import { main } from "../src/cli";
import { backupFilesCli, restoreFilesCli } from "../src/backup-files";
import { makeSandbox, ScriptedUi, STRONG_PASSWORD } from "./helpers";

function sha256(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

interface FakeServerOpts {
  versions: {
    id: string;
    fileId: string;
    bytes: Buffer;
    state?: "ready" | "missing";
    exportStatus?: number;
    exportBodyOverride?: Buffer;
    exportThrows?: Error;
    sha256Override?: string | null;
  }[];
  importSummaryOverrides?: {
    reusedIds?: Set<string>;
    conflicts?: { version_id: string; reason: string }[];
    skippedLinks?: { link_id: string; reason: string }[];
    failPartOnce?: number;
    putStatusByVersion?: Map<string, { status: number; body?: unknown }>;
  };
}

function makeFakeFilesServer(opts: FakeServerOpts) {
  const snapshotId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const pinId = snapshotId;
  const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const ts = "2026-06-01T10:00:00.000Z";
  let pinReleased = false;
  const uploadedParts = new Map<number, Buffer>();
  let failPartOnce = opts.importSummaryOverrides?.failPartOnce;
  const restoredBinaries = new Map<string, Buffer>();
  const readyLocal = new Set<string>(opts.importSummaryOverrides?.reusedIds ?? []);
  let committedPending: { version_id: string; unverified: boolean; source_missing: boolean }[] = [];

  // Split versions across 2 parts when >= 2 versions exist so multipart flows are genuinely exercised.
  const splitIdx = opts.versions.length >= 2 ? 1 : opts.versions.length;
  const chunks = opts.versions.length >= 2 ? [opts.versions.slice(0, splitIdx), opts.versions.slice(splitIdx)] : [opts.versions];

  const builtParts = chunks.map((group, idx) => {
    const partIndex = idx + 1;
    const partId = `part-${String(partIndex).padStart(4, "0")}`;
    const records = {
      folders: [],
      files: group.map((v, i) => ({
        id: v.fileId,
        folder_id: null,
        name: `file-${idx}-${i}.txt`,
        description: "中文/emoji 🚀",
        favorite: false,
        current_version_id: v.id,
        state: (v.state === "missing" ? "missing" : "active") as "active" | "missing",
        created_at: ts,
        updated_at: ts,
        trashed_at: null,
      })),
      versions: group.map((v) => ({
        id: v.id,
        file_id: v.fileId,
        version_number: 1,
        size_bytes: v.bytes.byteLength,
        declared_mime: "text/plain",
        detected_mime: "text/plain",
        sha256: v.sha256Override !== undefined ? v.sha256Override : sha256(v.bytes),
        state: (v.state ?? "ready") as "ready" | "missing",
        created_at: ts,
      })),
      links: [],
    };
    const recordsSha = sha256(canonicalPartRecordsJson(records));
    const partObj = {
      format: FILE_BACKUP_PART_FORMAT,
      version: FILE_BACKUP_MULTIPART_VERSION,
      snapshot_id: snapshotId,
      part_index: partIndex,
      part_id: partId,
      exported_at: ts,
      app_version: "0.5.0",
      metadata_only: false,
      records,
      counts: {
        folders: 0,
        files: records.files.length,
        versions: records.versions.length,
        links: 0,
      },
      records_sha256: recordsSha,
    };
    const json = JSON.stringify(partObj);
    const bytes = Buffer.from(json, "utf8");
    const desc: FileBackupPartDescriptor = {
      part_index: partIndex,
      part_id: partId,
      filename: `talorys-files-manifest-part-${String(partIndex).padStart(4, "0")}.json`,
      byte_length: bytes.byteLength,
      sha256: sha256(bytes),
      records_sha256: recordsSha,
      counts: partObj.counts,
    };
    return { partObj, json, bytes, desc };
  });

  const totals = {
    folders: 0,
    files: opts.versions.length,
    versions: opts.versions.length,
    ready_versions: opts.versions.filter((v) => (v.state ?? "ready") === "ready").length,
    missing_versions: opts.versions.filter((v) => v.state === "missing").length,
    unverified_versions: opts.versions.filter((v) => v.sha256Override === null).length,
    links: 0,
    total_binary_bytes: opts.versions.filter((v) => (v.state ?? "ready") === "ready").reduce((s, v) => s + v.bytes.byteLength, 0),
  };

  const versionById = new Map(opts.versions.map((v) => [v.id, v]));

  const fetchMock = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.endsWith("/api/auth/login") && method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "set-cookie": "__Host-talorys_session=test-sess; Path=/; HttpOnly" },
      });
    }

    // Export v2 session
    if (url.endsWith("/api/files/backup/export/sessions") && method === "POST") {
      return Response.json(
        {
          session: {
            snapshot_id: snapshotId,
            pin_id: pinId,
            exported_at: ts,
            app_version: "0.5.0",
            metadata_only: false,
            part_max_bytes: 4096,
            totals,
            initial_cursor: "part-1",
            expires_at: "2026-06-01T12:00:00.000Z",
          },
        },
        { status: 201 },
      );
    }

    if (url.includes(`/api/files/backup/export/sessions/${snapshotId}/part`) && method === "GET") {
      const parsed = new URL(url);
      const cur = parsed.searchParams.get("cursor") ?? "part-1";
      const idx = Number(cur.replace("part-", "")) - 1;
      const part = builtParts[idx]!;
      const done = idx === builtParts.length - 1;
      return new Response(part.bytes, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-backup-part-index": String(part.desc.part_index),
          "x-backup-part-id": part.desc.part_id,
          "x-backup-part-filename": part.desc.filename,
          "x-backup-part-bytes": String(part.desc.byte_length),
          "x-backup-part-sha256": part.desc.sha256,
          "x-backup-records-sha256": part.desc.records_sha256,
          "x-backup-done": done ? "true" : "false",
          ...(done ? {} : { "x-backup-next-cursor": `part-${idx + 2}` }),
        },
      });
    }

    if (url.includes("/api/files/backup/objects/") && method === "GET") {
      const parsed = new URL(url);
      const vid = parsed.pathname.split("/").pop()!;
      const entry = versionById.get(vid);
      if (!entry) return new Response("Not found", { status: 404 });
      if (entry.exportThrows) throw entry.exportThrows;
      if (entry.exportStatus && entry.exportStatus !== 200) {
        return Response.json(
          { error: { code: entry.exportStatus === 404 ? "NOT_FOUND" : "SERVICE_UNAVAILABLE", reason: entry.exportStatus === 404 ? "FILES_CONTENT_MISSING" : "FILES_STORAGE_UNAVAILABLE", message: "Injected export error" } },
          { status: entry.exportStatus },
        );
      }
      const out = entry.exportBodyOverride ?? entry.bytes;
      return new Response(out, { status: 200 });
    }

    if (url.endsWith(`/api/files/backup/pins/${pinId}`) && method === "DELETE") {
      pinReleased = true;
      return Response.json({ released: opts.versions.length });
    }

    // Import v2 session
    if (url.endsWith("/api/files/backup/import/sessions") && method === "POST") {
      const body = JSON.parse(String(init?.body)) as FileBackupManifestIndex;
      const uploaded = [...uploadedParts.keys()].sort((a, b) => a - b);
      const missing: number[] = [];
      for (let i = 1; i <= body.total_parts; i++) {
        if (!uploadedParts.has(i)) missing.push(i);
      }
      return Response.json(
        {
          session: {
            session_id: sessionId,
            snapshot_id: body.snapshot_id,
            status: "staging",
            resumed: uploaded.length > 0,
            total_parts: body.total_parts,
            uploaded_part_indices: uploaded,
            missing_part_indices: missing,
            expires_at: "2026-06-01T18:00:00.000Z",
          },
        },
        { status: uploaded.length > 0 ? 200 : 201 },
      );
    }

    if (url.includes(`/api/files/backup/import/sessions/${sessionId}/parts/`) && method === "PUT") {
      const idx = Number(url.split("/").pop());
      if (failPartOnce === idx) {
        failPartOnce = undefined;
        return Response.json({ error: { code: "SERVICE_UNAVAILABLE", message: "Transient part error" } }, { status: 503 });
      }
      const raw = init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init?.body ?? ""));
      uploadedParts.set(idx, raw);
      return Response.json({ part: { part_index: idx, already_uploaded: false, uploaded_parts: uploadedParts.size, total_parts: builtParts.length } });
    }

    if (url.endsWith(`/api/files/backup/import/sessions/${sessionId}/commit`) && method === "POST") {
      const conflicts = opts.importSummaryOverrides?.conflicts ?? [];
      const conflictIds = new Set(conflicts.map((c) => c.version_id));
      const skippedLinks = opts.importSummaryOverrides?.skippedLinks ?? [];
      committedPending = [];
      let reusedCount = 0;
      for (const v of opts.versions) {
        if (conflictIds.has(v.id)) continue;
        if (readyLocal.has(v.id)) {
          reusedCount++;
        } else {
          committedPending.push({
            version_id: v.id,
            unverified: v.sha256Override === null,
            source_missing: v.state === "missing",
          });
        }
      }
      return Response.json({
        session_id: sessionId,
        imported: {
          folders_imported: 0,
          files_imported: opts.versions.length,
          versions_reused: reusedCount,
          versions_awaiting_binary: committedPending.length,
          awaiting_version_ids: committedPending.map((p) => p.version_id),
          unverified_version_ids: committedPending.filter((p) => p.unverified).map((p) => p.version_id),
          known_missing_source_count: committedPending.filter((p) => p.source_missing).length,
          links_imported: 0,
          skipped_links: skippedLinks,
          skipped_links_count: skippedLinks.length,
          conflicts,
          conflicts_count: conflicts.length,
        },
      });
    }

    if (url.includes(`/api/files/backup/import/sessions/${sessionId}/pending`) && method === "GET") {
      return Response.json({ items: committedPending, next_cursor: null, has_more: false });
    }

    if (url.includes("/api/files/backup/import/objects/") && method === "PUT") {
      const vid = url.split("/").pop()!;
      const override = opts.importSummaryOverrides?.putStatusByVersion?.get(vid);
      if (override) {
        return Response.json(override.body ?? { error: { code: "VALIDATION_ERROR", message: "Injected put error" } }, { status: override.status });
      }
      const stream = init?.body as ReadableStream<Uint8Array>;
      const bufs: Uint8Array[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) bufs.push(value);
      }
      const payload = Buffer.concat(bufs);
      const entry = versionById.get(vid);
      const expectedSha = entry?.sha256Override !== undefined ? entry.sha256Override : entry ? sha256(entry.bytes) : null;
      if (expectedSha && sha256(payload) !== expectedSha) {
        return Response.json(
          { error: { code: "VALIDATION_ERROR", reason: "FILES_CHECKSUM_MISMATCH", message: "Imported file binary failed SHA-256 checksum verification." } },
          { status: 400 },
        );
      }
      const wasReady = readyLocal.has(vid);
      readyLocal.add(vid);
      restoredBinaries.set(vid, payload);
      return Response.json({ object: { version_id: vid, reused: wasReady, verified: Boolean(expectedSha) } });
    }

    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  return {
    fetchMock,
    isPinReleased: () => pinReleased,
    uploadedParts,
    restoredBinaries,
    readyLocal,
  };
}

describe("P1: CLI backup and restore completion semantics, exit codes, and multipart resumability", () => {
  const f1 = "11111111-1111-4111-8111-111111111111";
  const v1 = "21111111-1111-4111-8111-111111111111";
  const f2 = "12222222-2222-4222-8222-222222222222";
  const v2 = "22222222-2222-4222-8222-222222222222";
  const b1 = Buffer.from("First verified file content");
  const b2 = Buffer.from("Second verified file content");

  it("renews the pin during a single long CLI download and stops after release", async () => {
    const sb = makeSandbox();
    const server = makeFakeFilesServer({ versions: [{ id: v1, fileId: f1, bytes: b1 }] });
    const interval = FILE_LIMITS.exportPinTtlMs / 2;
    const renew = vi.fn();
    const fetch: typeof globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/renew") && init?.method === "POST") {
        renew();
        return Response.json({});
      }
      if (String(url).includes("/objects/")) await vi.advanceTimersByTimeAsync(interval * 2);
      return server.fetchMock(url, init);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = await backupFilesCli(
        { dir: sb.dir, targetDir: join(sb.root, "slow"), url: "https://demo.pages.dev", password: STRONG_PASSWORD, fetch },
        new ScriptedUi([], false),
      );
      expect(result.status).toBe("complete");
      expect(server.isPinReleased()).toBe(true);
      expect(renew).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(interval);
      expect(renew).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams large downloads without accumulating error listeners during backpressure", async () => {
    const sb = makeSandbox();
    const targetDir = join(sb.root, "stream");
    const bytes = Buffer.alloc(4 * 1024 * 1024, 1);
    const server = makeFakeFilesServer({ versions: [{ id: v1, fileId: f1, bytes }] });
    const fetch: typeof globalThis.fetch = async (url, init) => {
      if (!String(url).includes("/objects/")) return server.fetchMock(url, init);
      let offset = 0;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) return controller.close();
          controller.enqueue(bytes.subarray(offset, offset + 65536));
          offset += 65536;
        },
      }));
    };
    const warnings: string[] = [];
    const onWarning = (error: Error) => {
      if (error.name === "MaxListenersExceededWarning" && error.message.includes("WriteStream")) warnings.push(error.message);
    };
    process.on("warning", onWarning);
    try {
      const result = await backupFilesCli(
        { dir: sb.dir, targetDir, url: "https://demo.pages.dev", password: STRONG_PASSWORD, fetch },
        new ScriptedUi([], false),
      );
      expect(result.status).toBe("complete");
      expect(sha256(readFileSync(join(targetDir, `${v1}.bin`)))).toBe(sha256(bytes));
      expect(warnings).toEqual([]);
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("keeps the last restorable snapshot through failed refreshes and commits a complete retry", async () => {
    const sb = makeSandbox();
    const targetDir = join(sb.root, "refresh");
    const first = { id: v1, fileId: f1, bytes: b1 };
    const second = { id: v2, fileId: f2, bytes: b2 };
    const original = makeFakeFilesServer({ versions: [first] });
    const options = { dir: sb.dir, targetDir, url: "https://demo.pages.dev", password: STRONG_PASSWORD };
    const run = (fetch: typeof globalThis.fetch) =>
      backupFilesCli({ ...options, fetch }, new ScriptedUi([], false));
    expect((await run(original.fetchMock)).status).toBe("complete");
    const read = (name: string) => readFileSync(join(targetDir, name));
    const index = () => JSON.parse(read(FILE_BACKUP_MANIFEST_FILENAME).toString()) as FileBackupManifestIndex;
    const before = index();
    const previousFiles = readdirSync(targetDir);
    const verify = (manifest: FileBackupManifestIndex) => {
      expect(index()).toEqual(manifest);
      for (const part of manifest.parts) expect(sha256(read(part.filename))).toBe(part.sha256);
      expect(read(`${v1}.bin`)).toEqual(b1);
    };

    const update = makeFakeFilesServer({ versions: [second, first] });
    await expect(run(async (url, init) => String(url).includes("cursor=part-2")
      ? new Response("Unavailable", { status: 503 })
      : update.fetchMock(url, init))).rejects.toThrow("metadata part");
    expect(update.isPinReleased()).toBe(true);
    verify(before);

    const partial = makeFakeFilesServer({ versions: [first, { ...second, exportStatus: 404 }] });
    expect((await run(partial.fetchMock)).status).toBe("partial");
    verify(before);
    const collision = makeFakeFilesServer({ versions: [{ ...first, bytes: b2 }] });
    expect((await run(collision.fetchMock)).status).toBe("failed");
    verify(before);
    expect(readdirSync(targetDir)).toEqual(previousFiles);
    const restored = await restoreFilesCli({ ...options, fetch: original.fetchMock }, new ScriptedUi([], false));
    expect(restored.status).toBe("complete");

    const retry = await run(update.fetchMock);
    expect(retry.status).toBe("complete");
    expect(retry.resumed).toBe(1);
    expect(index().parts).toHaveLength(2);
    verify(index());
    expect(read(`${v2}.bin`)).toEqual(b2);
    expect((await restoreFilesCli({ ...options, fetch: update.fetchMock }, new ScriptedUi([], false))).status).toBe("complete");
  });

  it("returns exit code 0 and 'Backup complete.' / 'Restore complete.' on full multipart backup & restore", async () => {
    const sb = makeSandbox();
    const outDir = join(sb.root, "full-backup");
    const server = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1 },
        { id: v2, fileId: f2, bytes: b2 },
      ],
    });

    const backupUi = new ScriptedUi([], false);
    const bCode = await main(["backup-files", "--out", outDir, "--url", "https://demo.pages.dev"], {
      ui: backupUi,
      fetch: server.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(bCode).toBe(BACKUP_EXIT_CODES.COMPLETE);
    expect(server.isPinReleased()).toBe(true);
    expect(existsSync(join(outDir, FILE_BACKUP_MANIFEST_FILENAME))).toBe(true);
    expect(existsSync(join(outDir, "talorys-files-manifest-part-0001.json"))).toBe(true);
    expect(existsSync(join(outDir, "talorys-files-manifest-part-0002.json"))).toBe(true);
    expect(backupUi.log.some((l) => l.includes("Backup complete."))).toBe(true);

    const restoreUi = new ScriptedUi([], false);
    const rCode = await main(["restore-files", "--from", outDir, "--url", "https://demo.pages.dev"], {
      ui: restoreUi,
      fetch: server.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(rCode).toBe(BACKUP_EXIT_CODES.COMPLETE);
    expect(restoreUi.log.some((l) => l.includes("Restore complete."))).toBe(true);
    expect(server.restoredBinaries.get(v1)?.equals(b1)).toBe(true);
    expect(server.restoredBinaries.get(v2)?.equals(b2)).toBe(true);
  });

  it("distinguishes known missing source binaries, unexpected HTTP 404, SHA-256 mismatch, and interrupted transfers on backup", async () => {
    const sb = makeSandbox();

    // 1. Previously known missing source binary -> partial (exit 2), NEVER "Backup complete."
    const knownDir = join(sb.root, "known-missing");
    const knownSrv = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1, state: "ready" },
        { id: v2, fileId: f2, bytes: b2, state: "missing" },
      ],
    });
    const uiKnown = new ScriptedUi([], false);
    const codeKnown = await main(["backup-files", "--out", knownDir, "--url", "https://demo.pages.dev"], {
      ui: uiKnown,
      fetch: knownSrv.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(codeKnown).toBe(BACKUP_EXIT_CODES.PARTIAL);
    expect(uiKnown.log.some((l) => l.includes("Known missing source  1"))).toBe(true);
    expect(uiKnown.log.some((l) => l.includes("Unexpected 404 (R2)   0"))).toBe(true);
    expect(uiKnown.log.some((l) => l.includes("Backup complete."))).toBe(false);

    // Explicit --allow-partial exits 0 on partial, keeps warnings, NEVER relabels as "Backup complete."
    const uiAllow = new ScriptedUi([], false);
    const codeAllow = await main(["backup-files", "--allow-partial", "--out", knownDir, "--url", "https://demo.pages.dev"], {
      ui: uiAllow,
      fetch: knownSrv.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(codeAllow).toBe(BACKUP_EXIT_CODES.COMPLETE);
    expect(uiAllow.log.some((l) => l.includes("already marked missing"))).toBe(true);
    expect(uiAllow.log.some((l) => l.includes("accepted via --allow-partial"))).toBe(true);
    expect(uiAllow.log.some((l) => l.includes("Backup complete."))).toBe(false);

    // 2. Unexpected HTTP 404 on a ready object -> partial (exit 2) when another file succeeded, distinct counter!
    const dir404 = join(sb.root, "unexpected-404");
    const srv404 = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1, state: "ready" },
        { id: v2, fileId: f2, bytes: b2, state: "ready", exportStatus: 404 },
      ],
    });
    const ui404 = new ScriptedUi([], false);
    const code404 = await main(["backup-files", "--out", dir404, "--url", "https://demo.pages.dev"], {
      ui: ui404,
      fetch: srv404.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(code404).toBe(BACKUP_EXIT_CODES.PARTIAL);
    expect(ui404.log.some((l) => l.includes("Unexpected 404 (R2)   1"))).toBe(true);
    expect(ui404.log.some((l) => l.includes("Known missing source  0"))).toBe(true);

    // 3. SHA-256 mismatch when ONLY file fails -> failed (exit 1), EVEN with --allow-partial!
    const dirSha = join(sb.root, "sha-mismatch");
    const srvSha = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1, exportBodyOverride: Buffer.from("TAMPERED-BYTES-SAME-LENGTH!") },
      ],
    });
    const uiSha = new ScriptedUi([], false);
    const codeSha = await main(["backup-files", "--allow-partial", "--out", dirSha, "--url", "https://demo.pages.dev"], {
      ui: uiSha,
      fetch: srvSha.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(codeSha).toBe(BACKUP_EXIT_CODES.FAILED);
    expect(uiSha.log.some((l) => l.includes("Checksum/size errors  1"))).toBe(true);
    expect(uiSha.log.some((l) => l.includes("Backup failed"))).toBe(true);

    // 4. Interrupted transfer (AbortError mid-batch) -> partial when 1 succeeded before abort, failed when 0 succeeded!
    const dirInt = join(sb.root, "interrupted");
    const srvInt = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1 },
        { id: v2, fileId: f2, bytes: b2, exportThrows: new DOMException("Aborted", "AbortError") },
      ],
    });
    const resInt = await backupFilesCli(
      { dir: sb.dir, targetDir: dirInt, url: "https://demo.pages.dev", password: STRONG_PASSWORD, fetch: srvInt.fetchMock },
      new ScriptedUi([], false),
    );
    expect(resInt.status).toBe("partial");
    expect(resInt.counters.cancelled).toBe(true);
    expect(resInt.counters.exported).toBe(1);
  });

  it("enforces completion semantics on missing local binary, restore conflict, SHA-256 mismatch, partial->retry, and part resume", async () => {
    const sb = makeSandbox();
    const dir = join(sb.root, "restore-dir");
    const exportSrv = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1 },
        { id: v2, fileId: f2, bytes: b2 },
      ],
    });
    await backupFilesCli(
      { dir: sb.dir, targetDir: dir, url: "https://demo.pages.dev", password: STRONG_PASSWORD, fetch: exportSrv.fetchMock },
      new ScriptedUi([], false),
    );

    // 1. Missing local binary -> exit 2 (partial), then restore missing .bin and retry -> exit 0 (complete)!
    unlinkSync(join(dir, `${v2}.bin`));
    const restoreSrv = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1 },
        { id: v2, fileId: f2, bytes: b2 },
      ],
    });
    const uiMissing = new ScriptedUi([], false);
    const codeMissing = await main(["restore-files", "--from", dir, "--url", "https://demo.pages.dev"], {
      ui: uiMissing,
      fetch: restoreSrv.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(codeMissing).toBe(BACKUP_EXIT_CODES.PARTIAL);
    expect(uiMissing.log.some((l) => l.includes("Missing local binary  1"))).toBe(true);
    expect(uiMissing.log.some((l) => l.includes("Restore complete."))).toBe(false);

    // Put missing .bin back and retry -> reuses v1, restores v2 -> exit 0 ("Restore complete.")!
    writeFileSync(join(dir, `${v2}.bin`), b2);
    const uiRetry = new ScriptedUi([], false);
    const codeRetry = await main(["restore-files", "--from", dir, "--url", "https://demo.pages.dev"], {
      ui: uiRetry,
      fetch: restoreSrv.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(codeRetry).toBe(BACKUP_EXIT_CODES.COMPLETE);
    expect(uiRetry.log.some((l) => l.includes("Reused                1"))).toBe(true);
    expect(uiRetry.log.some((l) => l.includes("Restored              1"))).toBe(true);
    expect(uiRetry.log.some((l) => l.includes("Restore complete."))).toBe(true);

    // 2. Restore conflict -> exit 2 (partial), NEVER exit 0 without --allow-partial!
    const conflictSrv = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1 },
        { id: v2, fileId: f2, bytes: b2 },
      ],
      importSummaryOverrides: {
        conflicts: [{ version_id: v2, reason: "immutable_version_collision" }],
        skippedLinks: [{ link_id: "33333333-3333-4333-8333-333333333333", reason: "version_conflict" }],
      },
    });
    const uiConflict = new ScriptedUi([], false);
    const codeConflict = await main(["restore-files", "--from", dir, "--url", "https://demo.pages.dev"], {
      ui: uiConflict,
      fetch: conflictSrv.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(codeConflict).toBe(BACKUP_EXIT_CODES.PARTIAL);
    expect(uiConflict.log.some((l) => l.includes("Version conflicts     1"))).toBe(true);
    expect(uiConflict.log.some((l) => l.includes("Skipped links         1"))).toBe(true);
    expect(uiConflict.log.some((l) => l.includes("Restore complete."))).toBe(false);

    // 3. Corrupted local .bin -> SHA-256 mismatch on restore!
    const badDir = join(sb.root, "bad-sha-restore");
    mkdirSync(badDir, { recursive: true });
    for (const f of [FILE_BACKUP_MANIFEST_FILENAME, "talorys-files-manifest-part-0001.json", "talorys-files-manifest-part-0002.json", `${v1}.bin`]) {
      writeFileSync(join(badDir, f), readFileSync(join(dir, f)));
    }
    writeFileSync(join(badDir, `${v2}.bin`), Buffer.from("CORRUPTED-SECOND-BINARY-DATA"));
    const shaRestoreSrv = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1 },
        { id: v2, fileId: f2, bytes: b2 },
      ],
    });
    const uiBadSha = new ScriptedUi([], false);
    const codeBadSha = await main(["restore-files", "--from", badDir, "--url", "https://demo.pages.dev"], {
      ui: uiBadSha,
      fetch: shaRestoreSrv.fetchMock,
      password: STRONG_PASSWORD,
    });
    expect(codeBadSha).toBe(BACKUP_EXIT_CODES.PARTIAL);
    expect(uiBadSha.log.some((l) => l.includes("Checksum/size errors  1"))).toBe(true);

    // 4. Failed part 2 upload resumes without re-uploading part 1!
    const partFailSrv = makeFakeFilesServer({
      versions: [
        { id: v1, fileId: f1, bytes: b1 },
        { id: v2, fileId: f2, bytes: b2 },
      ],
      importSummaryOverrides: { failPartOnce: 2 },
    });
    const firstPartAttempt = await restoreFilesCli(
      { dir: sb.dir, targetDir: dir, url: "https://demo.pages.dev", password: STRONG_PASSWORD, fetch: partFailSrv.fetchMock },
      new ScriptedUi([], false),
    );
    expect(firstPartAttempt.status).toBe("failed");
    expect(firstPartAttempt.counters.metadataPartsUploaded).toBe(1);
    expect(partFailSrv.uploadedParts.has(1)).toBe(true);
    expect(partFailSrv.uploadedParts.has(2)).toBe(false);

    // Retry resumes at part 2 and succeeds completely!
    const retryPartAttempt = await restoreFilesCli(
      { dir: sb.dir, targetDir: dir, url: "https://demo.pages.dev", password: STRONG_PASSWORD, fetch: partFailSrv.fetchMock },
      new ScriptedUi([], false),
    );
    expect(retryPartAttempt.status).toBe("complete");
    expect(retryPartAttempt.counters.restored).toBe(2);
  });

  it("preserves legacy v1 single-manifest restore compatibility in CLI", async () => {
    const sb = makeSandbox();
    const v1Dir = join(sb.root, "legacy-v1");
    mkdirSync(v1Dir, { recursive: true });
    writeFileSync(
      join(v1Dir, FILE_BACKUP_MANIFEST_FILENAME),
      JSON.stringify({
        format: FILE_BACKUP_FORMAT,
        version: FILE_BACKUP_VERSION,
        snapshot_id: "legacy-snap-1",
        exported_at: "2026-06-01T10:00:00.000Z",
        metadata_only: false,
        folders: [],
        files: [],
        versions: [{ id: v1, file_id: f1, version_number: 1, size_bytes: b1.byteLength, declared_mime: "text/plain", detected_mime: "text/plain", sha256: sha256(b1), state: "ready", created_at: "2026-06-01T10:00:00.000Z" }],
        links: [],
        missing_versions: [],
      }),
    );
    writeFileSync(join(v1Dir, `${v1}.bin`), b1);

    const legacyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/auth/login")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "set-cookie": "__Host-talorys_session=s; Path=/" } });
      }
      if (url.endsWith("/api/files/backup/import/manifest") && method === "POST") {
        return Response.json({ imported: { files_imported: 1, versions_reused: 0, awaiting_version_ids: [v1], conflicts: [], skipped_links: [] } });
      }
      if (url.endsWith(`/api/files/backup/import/objects/${v1}`) && method === "PUT") {
        return Response.json({ object: { version_id: v1, reused: false, verified: true } });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const res = await restoreFilesCli(
      { dir: sb.dir, targetDir: v1Dir, url: "https://demo.pages.dev", password: STRONG_PASSWORD, fetch: legacyFetch },
      new ScriptedUi([], false),
    );
    expect(res.formatVersion).toBe(1);
    expect(res.status).toBe("complete");
    expect(res.restored).toBe(1);
    expect(manifestDigestInput([])).toBe("");
  });
});
