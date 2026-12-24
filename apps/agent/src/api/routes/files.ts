import {
  BACKUP_MAX_BYTES,
  fileBackupExportSessionStartSchema,
  fileLinkCreateSchema,
  fileLinksQuerySchema,
  fileListQuerySchema,
  fileProcessRequestSchema,
  filePurgeSchema,
  fileRestoreSchema,
  fileTrashSchema,
  fileUpdateSchema,
  fileUploadInitSchema,
  fileUuidSchema,
  folderCreateSchema,
  folderDeleteSchema,
  folderUpdateSchema,
} from "@talorys/shared";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app";
import { body, query, readLimitedBytes, readSessionToken } from "../middleware";
import { AppError, NotFoundError, ValidationError } from "../errors";
import { beginSetup, finishSetup, finishSchema, setupTarget, startSchema } from "../../files/cloudflare-setup";
import { contentDispositionAttachment } from "../../files/security";

export const fileRoutes = new Hono<AppEnv>();

/**
 * Owner-only cookie session gate for ALL Files, Folders, and entity-file-link endpoints.
 * Explicitly denies personal access tokens (`c.get("remote")`) and unauthenticated callers.
 */
const requireOwnerSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get("remote")) {
    throw new AppError("FORBIDDEN", "Access tokens cannot access Files endpoints.");
  }
  if (!c.get("sessionId")) {
    throw new AppError("UNAUTHORIZED", "Please sign in.");
  }
  return next();
};

function requireUuidParam(raw: string, label = "ID"): string {
  const parsed = fileUuidSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError(`Invalid ${label}.`);
  return parsed.data;
}

// Protect all file/folder/entity-link paths with owner session gate.
fileRoutes.use("/files", requireOwnerSession);
fileRoutes.use("/files/*", requireOwnerSession);
fileRoutes.use("/folders", requireOwnerSession);
fileRoutes.use("/folders/*", requireOwnerSession);
fileRoutes.use("/tasks/:id/files", requireOwnerSession);
fileRoutes.use("/tasks/:id/files/*", requireOwnerSession);
fileRoutes.use("/projects/:id/files", requireOwnerSession);
fileRoutes.use("/projects/:id/files/*", requireOwnerSession);
fileRoutes.use("/notes/:id/files", requireOwnerSession);
fileRoutes.use("/notes/:id/files/*", requireOwnerSession);

// ---------- Capability, usage, diagnostics, jobs (literal subroutes BEFORE :id) ----------

fileRoutes.get("/files/capability", (c) => {
  return c.json(c.env.agent.services.files.capability());
});

fileRoutes.get("/files/setup", (c) => {
  return c.json({ target: setupTarget(c.env.env, new URL(c.req.url).origin) });
});

fileRoutes.post("/files/setup/start", async (c) => {
  const target = setupTarget(c.env.env, new URL(c.req.url).origin);
  if (!target) throw new AppError("CONFLICT", "Cloudflare setup is unavailable.");
  const input = await body(c, startSchema, 1024);
  return c.json(await beginSetup(c.env.agent.services.settings, target, c.get("sessionId")!, input));
});

fileRoutes.post("/files/setup/finish", async (c) => {
  const target = setupTarget(c.env.env, new URL(c.req.url).origin);
  if (!target) throw new AppError("CONFLICT", "Cloudflare setup is unavailable.");
  const input = await body(c, finishSchema, 8192);
  return c.json(await finishSetup(c.env.agent.services.settings, target, c.get("sessionId")!, input));
});

fileRoutes.get("/files/usage", (c) => {
  return c.json(c.env.agent.services.files.usage());
});

fileRoutes.post("/files/health-check", async (c) => {
  const result = await c.env.agent.services.files.checkStorageHealth();
  return c.json(result, result.ok ? 200 : 503);
});

fileRoutes.post("/files/reconcile", async (c) => {
  const input = await body(c, z.object({ enqueue_orphans: z.boolean().optional().default(false) }).strict());
  const report = await c.env.agent.services.files.jobs.runReconciliationSweep({
    maxPages: 3,
    enqueueOrphans: input.enqueue_orphans,
  });
  return c.json({ reconcile: report });
});

fileRoutes.get("/files/jobs", (c) => {
  const { limit } = query(c, z.object({ limit: z.coerce.number().int().min(1).max(100).optional().default(30) }));
  return c.json({ jobs: c.env.agent.services.files.jobRepo.listRecent(limit) });
});

fileRoutes.get("/files/jobs/:id", (c) => {
  const id = requireUuidParam(c.req.param("id"), "job ID");
  const job = c.env.agent.services.files.jobRepo.get(id);
  if (!job) throw new NotFoundError("Job not found.");
  return c.json({ job });
});

fileRoutes.post("/files/jobs/:id/retry", (c) => {
  const id = requireUuidParam(c.req.param("id"), "job ID");
  const files = c.env.agent.services.files;
  const job = files.retryJob(id);
  if (!job) throw new AppError("CONFLICT", "Only failed jobs can be retried.");
  return c.json({ job });
});

// ---------- Durable 3-step upload endpoints ----------

fileRoutes.post("/files/uploads", async (c) => {
  const input = await body(c, fileUploadInitSchema, 32 * 1024);
  const upload = c.env.agent.services.files.uploads.init(input);
  return c.json({ upload }, 201);
});

fileRoutes.get("/files/uploads/:id", (c) => {
  const id = requireUuidParam(c.req.param("id"), "upload ID");
  return c.json({ upload: c.env.agent.services.files.uploads.get(id) });
});

// Raw binary PUT: NEVER uses JSON parser, enforces exact declared byte length via streaming wrapper.
fileRoutes.put("/files/uploads/:id/content", async (c) => {
  const id = requireUuidParam(c.req.param("id"), "upload ID");
  const token = readSessionToken(c);
  const auth = c.env.agent.services.auth;
  const upload = await c.env.agent.services.files.uploads.transferContent(id, c.req.raw.body, {
    contentLengthHeader: c.req.header("content-length"),
    isSessionValid: async () => (token ? (await auth.validate(token)) !== null : false),
  });
  return c.json({ upload });
});

fileRoutes.post("/files/uploads/:id/complete", async (c) => {
  const id = requireUuidParam(c.req.param("id"), "upload ID");
  const result = await c.env.agent.services.files.uploads.complete(id);
  return c.json(result);
});

fileRoutes.delete("/files/uploads/:id", (c) => {
  const id = requireUuidParam(c.req.param("id"), "upload ID");
  const upload = c.env.agent.services.files.uploads.cancel(id);
  return c.json({ upload });
});

// ---------- Complete Files backup & staged import ----------

// Strictly read-only manifest snapshot (never creates export pins or writes SQLite state on GET).
fileRoutes.get("/files/backup/manifest", (c) => {
  const q = query(
    c,
    z.object({
      metadata_only: z.enum(["0", "1"]).optional().default("0"),
    }),
  );
  const manifest = c.env.agent.services.files.backup.exportManifest({
    createPin: false,
    metadataOnly: q.metadata_only === "1",
  });
  return c.json(manifest);
});

// State-changing CSRF-protected endpoint to start a pinned complete Files backup export (legacy v1 single manifest).
fileRoutes.post("/files/backup/export", async (c) => {
  const input = await body(
    c,
    z.object({
      pin: z.boolean().optional().default(true),
      metadata_only: z.boolean().optional().default(false),
    }).strict(),
    4096,
  );
  const manifest = c.env.agent.services.files.backup.exportManifest({
    createPin: input.pin && !input.metadata_only,
    metadataOnly: input.metadata_only,
  });
  return c.json(manifest);
});

// Bounded cursor-based multipart export sessions (v2 format supporting maximum library sizes).
fileRoutes.post("/files/backup/export/sessions", async (c) => {
  const input = await body(c, fileBackupExportSessionStartSchema, 4096);
  const session = c.env.agent.services.files.backup.startExportSession({
    pin: input.pin,
    metadataOnly: input.metadata_only,
    partMaxBytes: input.part_max_bytes,
  });
  return c.json({ session }, 201);
});

fileRoutes.get("/files/backup/export/sessions/:snapshotId/part", (c) => {
  const snapshotId = requireUuidParam(c.req.param("snapshotId"), "snapshot ID");
  const cursor = c.req.query("cursor");
  const out = c.env.agent.services.files.backup.exportPart(snapshotId, cursor);
  return new Response(out.partJson, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "x-backup-part-index": String(out.descriptor.part_index),
      "x-backup-part-id": out.descriptor.part_id,
      "x-backup-part-filename": out.descriptor.filename,
      "x-backup-part-bytes": String(out.descriptor.byte_length),
      "x-backup-part-sha256": out.descriptor.sha256,
      "x-backup-records-sha256": out.descriptor.records_sha256,
      "x-backup-done": out.done ? "true" : "false",
      ...(out.nextCursor ? { "x-backup-next-cursor": out.nextCursor } : {}),
    },
  });
});

fileRoutes.delete("/files/backup/export/sessions/:snapshotId", (c) => {
  const snapshotId = requireUuidParam(c.req.param("snapshotId"), "snapshot ID");
  const cancelled = c.env.agent.services.files.backup.cancelExportSession(snapshotId);
  return c.json({ cancelled });
});

fileRoutes.post("/files/backup/pins/:pinId/renew", (c) => {
  const pinId = requireUuidParam(c.req.param("pinId"), "pin ID");
  const renewed = c.env.agent.services.files.backup.renewExportPin(pinId);
  return c.json(renewed);
});

fileRoutes.delete("/files/backup/pins/:pinId", (c) => {
  const pinId = requireUuidParam(c.req.param("pinId"), "pin ID");
  const released = c.env.agent.services.files.backup.cancelExportPin(pinId);
  return c.json({ released });
});

fileRoutes.get("/files/backup/objects/:versionId", async (c) => {
  const versionId = requireUuidParam(c.req.param("versionId"), "version ID");
  const pinId = c.req.query("pin_id");
  if (pinId) requireUuidParam(pinId, "pin ID");
  const out = await c.env.agent.services.files.backup.exportObject(versionId, pinId);
  return new Response(out.body, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(out.size),
      "content-disposition": contentDispositionAttachment(`${versionId}.bin`),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      ...(out.sha256 ? { "x-content-sha256": out.sha256 } : {}),
    },
  });
});

fileRoutes.post("/files/backup/import/manifest", async (c) => {
  const raw = await body(c, z.unknown(), BACKUP_MAX_BYTES);
  const summary = c.env.agent.services.files.backup.importManifest(raw);
  return c.json({ imported: summary });
});

// Resumable staged multipart restore sessions (v2 format).
fileRoutes.post("/files/backup/import/sessions", async (c) => {
  const raw = await body(c, z.unknown(), BACKUP_MAX_BYTES);
  const session = c.env.agent.services.files.backup.startImportSession(raw);
  return c.json({ session }, session.resumed ? 200 : 201);
});

fileRoutes.get("/files/backup/import/sessions/:sessionId", (c) => {
  const sessionId = requireUuidParam(c.req.param("sessionId"), "session ID");
  const session = c.env.agent.services.files.backup.getImportSession(sessionId);
  return c.json({ session });
});

fileRoutes.put("/files/backup/import/sessions/:sessionId/parts/:partIndex", async (c) => {
  const sessionId = requireUuidParam(c.req.param("sessionId"), "session ID");
  const rawPartIndex = c.req.param("partIndex");
  if (!/^\d+$/.test(rawPartIndex)) throw new ValidationError("Invalid part index.");
  const partIndex = Number(rawPartIndex);
  const rawBytes = await readLimitedBytes(c.req.raw, BACKUP_MAX_BYTES);
  const part = c.env.agent.services.files.backup.uploadImportPart(sessionId, partIndex, rawBytes);
  return c.json({ part });
});

fileRoutes.post("/files/backup/import/sessions/:sessionId/commit", (c) => {
  const sessionId = requireUuidParam(c.req.param("sessionId"), "session ID");
  const result = c.env.agent.services.files.backup.commitImportSession(sessionId);
  return c.json(result);
});

fileRoutes.get("/files/backup/import/sessions/:sessionId/pending", (c) => {
  const sessionId = requireUuidParam(c.req.param("sessionId"), "session ID");
  const q = query(
    c,
    z.object({
      cursor: z.string().max(64).optional(),
      limit: z.coerce.number().int().min(1).max(1000).optional().default(500),
    }),
  );
  const page = c.env.agent.services.files.backup.listImportPending(sessionId, q);
  return c.json(page);
});

fileRoutes.delete("/files/backup/import/sessions/:sessionId", (c) => {
  const sessionId = requireUuidParam(c.req.param("sessionId"), "session ID");
  const cancelled = c.env.agent.services.files.backup.cancelImportSession(sessionId);
  return c.json({ cancelled });
});

fileRoutes.put("/files/backup/import/objects/:versionId", async (c) => {
  const versionId = requireUuidParam(c.req.param("versionId"), "version ID");
  const token = readSessionToken(c);
  const auth = c.env.agent.services.auth;
  const result = await c.env.agent.services.files.backup.importObject(versionId, c.req.raw.body, {
    contentLengthHeader: c.req.header("content-length"),
    isSessionValid: async () => (token ? (await auth.validate(token)) !== null : false),
  });
  return c.json({ object: result });
});

// ---------- Files CRUD, versions, streaming download, safe preview, processing ----------

fileRoutes.get("/files", (c) => {
  const q = query(c, fileListQuerySchema);
  const page = c.env.agent.services.files.list({
    folder_id: q.folder_id,
    q: q.q,
    type: q.type,
    category: q.category,
    favorite: q.favorite === undefined ? undefined : q.favorite === "true",
    state: q.state,
    sort: q.sort,
    order: q.order,
    cursor: q.cursor,
    limit: q.limit,
    include_content_matches: q.include_content_matches === "true",
  });
  return c.json(page);
});

fileRoutes.get("/files/:id", (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  return c.json({ file: c.env.agent.services.files.getDetail(id) });
});

fileRoutes.patch("/files/:id", async (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const patch = await body(c, fileUpdateSchema, 16 * 1024);
  return c.json({ file: c.env.agent.services.files.update(id, patch) });
});

fileRoutes.delete("/files/:id", async (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const input = await body(c, fileTrashSchema, 4096);
  return c.json({ file: c.env.agent.services.files.trash(id, input.expected_revision) });
});

fileRoutes.post("/files/:id/restore", async (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const input = await body(c, fileRestoreSchema, 4096);
  return c.json({ file: c.env.agent.services.files.restore(id, input.expected_revision, input.folder_id) });
});

fileRoutes.post("/files/:id/purge", async (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const input = await body(c, filePurgeSchema, 4096);
  const result = await c.env.agent.services.files.purge(id, {
    expected_revision: input.expected_revision,
    expected_link_count: input.expected_link_count,
    runImmediately: true,
  });
  return c.json(result, result.completed ? 200 : 202);
});

fileRoutes.get("/files/:id/versions", (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const { limit } = query(c, z.object({ limit: z.coerce.number().int().min(1).max(100).optional().default(50) }));
  return c.json({ versions: c.env.agent.services.files.listVersions(id, limit) });
});

const handleContent = async (c: Context<AppEnv>, method: "GET" | "HEAD") => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const versionId = c.req.query("version_id");
  if (versionId) requireUuidParam(versionId, "version ID");
  const inline = c.req.query("disposition") === "inline";
  return c.env.agent.services.files.streamContent(id, {
    versionId,
    method,
    rangeHeader: c.req.header("range"),
    inline,
  });
};

fileRoutes.get("/files/:id/content", (c) => handleContent(c, "GET"));
fileRoutes.on("HEAD", "/files/:id/content", (c) => handleContent(c, "HEAD"));

fileRoutes.get("/files/:id/preview", async (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const versionId = c.req.query("version_id");
  if (versionId) requireUuidParam(versionId, "version ID");
  return c.json({ preview: await c.env.agent.services.files.preview(id, versionId) });
});

fileRoutes.get("/files/:id/links", (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const q = query(c, fileLinksQuerySchema);
  c.env.agent.services.files.files.requireRow(id);
  return c.json(c.env.agent.services.files.links.reverseLinks(id, q));
});

fileRoutes.post("/files/:id/process", async (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const input = await body(c, fileProcessRequestSchema, 4096);
  const res = c.env.agent.services.files.processor.requestExtraction(id, {
    versionId: input.version_id,
    acknowledgedAiProcessing: input.acknowledged_ai_processing,
  });
  return c.json(res, 202);
});

fileRoutes.get("/files/:id/processing", (c) => {
  const id = requireUuidParam(c.req.param("id") ?? "", "file ID");
  const versionId = c.req.query("version_id");
  if (versionId) requireUuidParam(versionId, "version ID");
  const file = c.env.agent.services.files.files.requireRow(id);
  const targetVersionId = versionId ?? file.current_version_id;
  if (!targetVersionId) return c.json({ processing: null });
  const ver = c.env.agent.services.files.files.getVersionForFile(file.id, targetVersionId);
  if (!ver) throw new NotFoundError("File version not found.");
  return c.json({ processing: c.env.agent.services.files.processor.getStatus(ver.id) });
});

// ---------- Virtual folders ----------

fileRoutes.get("/folders", (c) => {
  const parent = c.req.query("parent_id");
  const parentId = parent === undefined ? undefined : parent === "" || parent === "root" ? null : requireUuidParam(parent, "parent folder ID");
  return c.json({ folders: c.env.agent.services.files.listFolders(parentId) });
});

fileRoutes.post("/folders", async (c) => {
  const input = await body(c, folderCreateSchema, 4096);
  return c.json({ folder: c.env.agent.services.files.createFolder(input) }, 201);
});

fileRoutes.patch("/folders/:id", async (c) => {
  const id = requireUuidParam(c.req.param("id"), "folder ID");
  const patch = await body(c, folderUpdateSchema, 4096);
  return c.json({ folder: c.env.agent.services.files.updateFolder(id, patch) });
});

fileRoutes.delete("/folders/:id", async (c) => {
  const id = requireUuidParam(c.req.param("id"), "folder ID");
  const input = await body(c, folderDeleteSchema, 4096);
  c.env.agent.services.files.deleteFolder(id, input.expected_revision);
  return c.json({ deleted: true });
});

// ---------- Typed entity file associations (tasks, projects, notes) ----------

for (const [segment, entityType] of [
  ["tasks", "task"],
  ["projects", "project"],
  ["notes", "note"],
] as const) {
  fileRoutes.get(`/${segment}/:id/files`, (c) => {
    const id = c.req.param("id");
    return c.json({ files: c.env.agent.services.files.links.listForEntity(entityType, id) });
  });

  fileRoutes.post(`/${segment}/:id/files`, async (c) => {
    const id = c.req.param("id");
    const input = await body(c, fileLinkCreateSchema, 4096);
    const link = c.env.agent.services.files.links.attach(entityType, id, input.file_id, input.version_id);
    return c.json({ link }, 201);
  });

  fileRoutes.delete(`/${segment}/:id/files/:linkId`, (c) => {
    const id = c.req.param("id");
    const linkId = requireUuidParam(c.req.param("linkId"), "link ID");
    c.env.agent.services.files.links.unlink(entityType, id, linkId);
    return c.json({ unlinked: true });
  });
}
