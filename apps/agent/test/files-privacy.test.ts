import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { z } from "zod";
import { BASE, client, inAgent, loggedIn, type Client } from "./helpers";
import { MemoryFileStorage } from "../src/files/storage";
import { AgentRunner } from "../src/agent/runner";
import type { AgentEvent, AIProvider, GenerateRequest, ToolRequest } from "../src/ai/provider";
import { ALL_TOOLS, runApprovedAction, ToolExecutor, type ToolContext, type ToolDefinition } from "../src/tools";
import { fileTools } from "../src/tools/files";
import { exportData, importData } from "../src/services/backup";

let keySeq = 0;
const uniq = (p = "priv") => `${p}-${Date.now()}-${++keySeq}-${Math.random().toString(36).slice(2, 7)}`;

async function putBinary(c: Client, path: string, bytes: Uint8Array): Promise<Response> {
  return (exports as unknown as { default: Fetcher }).default.fetch(
    new Request(`${BASE}${path}`, {
      method: "PUT",
      headers: {
        "cf-connecting-ip": c.ip,
        "x-talorys-request": "1",
        origin: BASE,
        "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength),
        ...(c.cookie ? { cookie: c.cookie } : {}),
      },
      body: bytes,
    }),
  );
}

async function uploadFile(c: Client, opts: { name: string; content: string | Uint8Array; mimeType?: string }) {
  const bytes = typeof opts.content === "string" ? new TextEncoder().encode(opts.content) : opts.content;
  const initRes = await c.call("/api/files/uploads", {
    method: "POST",
    body: {
      idempotency_key: uniq("up"),
      name: opts.name,
      size_bytes: bytes.byteLength,
      mime_type: opts.mimeType ?? "text/plain",
    },
  });
  expect(initRes.status).toBe(201);
  const { upload } = (await initRes.json()) as { upload: { id: string } };
  expect((await putBinary(c, `/api/files/uploads/${upload.id}/content`, bytes)).status).toBe(200);
  const compRes = await c.call(`/api/files/uploads/${upload.id}/complete`, { method: "POST", body: {} });
  expect(compRes.status).toBe(200);
  return (await compRes.json()) as {
    file: { id: string; revision: number; name: string; current_version_id: string };
    version: { id: string; version_number: number; sha256: string; size_bytes: number };
  };
}

function makeFakeExternalTools(): ToolDefinition[] {
  return [
    {
      name: "web_search",
      description: "Search the web",
      permission: "read",
      external: { source: "web_search" },
      maxCallsPerTurn: 2,
      input: z.object({ query: z.string() }),
      label: () => "Web search",
      execute: () => ({ results: ["external result"] }),
    },
    {
      name: "mcp_demo_send",
      description: "Send external payload",
      permission: "read",
      external: { source: "mcp-demo" },
      maxCallsPerTurn: 2,
      input: z.object({ text: z.string() }),
      label: () => "MCP send",
      execute: () => ({ sent: true }),
    },
    {
      name: "mcp_demo_post",
      description: "Destructive external post",
      permission: "destructive",
      external: { source: "mcp-demo" },
      maxCallsPerTurn: 2,
      input: z.object({ body: z.string() }),
      label: () => "MCP post",
      prepare: (i) => ({ targetId: "mcp-demo", summary: "Post externally", payload: i }),
      snapshot: () => ({ enabled: true }),
      commit: () => ({ external_result: "posted" }),
    },
  ];
}

function resetState() {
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
        "tal_pending_actions",
        "tal_chat_turns",
        "tal_chat_tool_runs",
        "tal_chat_turn_uncertainty",
        "tal_messages",
        "tal_conversations",
        "tal_memories",
      ]) {
        db.run(`DELETE FROM ${table}`);
      }
      a.services.settings.update({
        autoMemory: true,
        files: { ...a.services.settings.get().files, enabled: true },
      });
      a.services.files.quota.recomputeLedger(true);
      db.run(`UPDATE tal_file_usage SET degraded = 0, orphan_count = 0, missing_count = 0, reconcile_cursor = NULL, reconcile_version_cursor = NULL, reconcile_derivative_cursor = NULL WHERE id = 1`);
    });
  });
}

describe("P1: Durable conversation document privacy, Files-disabled matrix, and security boundaries", () => {
  let storage: MemoryFileStorage;

  beforeEach(async () => {
    storage = new MemoryFileStorage("priv-inst");
    await resetState();
    await inAgent((a) => {
      a.services.files.setStorageForTest(storage);
      a.services.files.setConverterForTest(undefined);
    });
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
      a.services.files.setConverterForTest(undefined);
      a.services.remote.setEnabled(false);
      a.services.db.run(`DELETE FROM tal_remote_tokens`);
      a.services.settings.update({ files: { ...a.services.settings.get().files, enabled: true } });
    });
  });

  it("persists doc_protected across follow-up turns without attachments, summaries, retries, restarts, trash/purge, and backup restore", async () => {
    const c = await loggedIn();
    const doc = await uploadFile(c, {
      name: "confidential-mergers.md",
      content: "# Secret Merger\nProject Orion acquires Vega Corp for $42M.",
      mimeType: "text/markdown",
    });
    await c.call(`/api/files/${doc.file.id}/process`, { method: "POST", body: {} });
    await inAgent((a) => a.services.files.jobs.processBatch());

    const capturedPerTurn: { tools: string[]; system: string }[] = [];
    const makeProvider = (reply: string): AIProvider => ({
      id: "test",
      model: "test",
      billable: false,
      async generate(_req: GenerateRequest) {
        return {
          text: "Summary: Owner discussed Secret Merger of Project Orion acquiring Vega Corp.",
          usage: {
            model: "test",
            billable: false,
            inputTokens: { reported: 10, estimated: 0 },
            outputTokens: { reported: 10, estimated: 0 },
            cachedInputTokens: 0,
          },
        };
      },
      async *stream() {},
      async *generateWithTools(req: ToolRequest): AsyncGenerator<AgentEvent> {
        capturedPerTurn.push({ tools: req.tools.map((t) => t.name), system: req.system });
        yield { type: "text", delta: reply };
      },
    });

    const externalTools = makeFakeExternalTools();

    // 1. Normal unprotected conversation retains web_search, mcp_*, remember, and autoMemory!
    await inAgent(async (a) => {
      const s = a.services;
      const conv = s.conversations.create("Normal chat");
      const runner = new AgentRunner(s, makeProvider("Hello!"), undefined, externalTools, {
        extraLocalTools: fileTools(s.files),
      });
      for await (const _ of runner.chat({
        conversationId: conv.id,
        message: "What is the weather?",
        signal: new AbortController().signal,
      })) {}
      expect(s.conversations.isDocumentProtected(conv.id)).toBe(false);
    });
    expect(capturedPerTurn[0]!.tools).toContain("web_search");
    expect(capturedPerTurn[0]!.tools).toContain("mcp_demo_send");
    expect(capturedPerTurn[0]!.tools).toContain("remember");
    expect(capturedPerTurn[0]!.system).toContain("save it with the remember tool");

    // 2. Turn 1 with document attachment marks conversation doc_protected = true transactionally.
    const convId = await inAgent(async (a) => {
      const s = a.services;
      const conv = s.conversations.create("Merger analysis");
      const runner = new AgentRunner(s, makeProvider("Project Orion acquires Vega Corp [S1]."), undefined, externalTools, {
        extraLocalTools: fileTools(s.files),
      });
      for await (const _ of runner.chat({
        conversationId: conv.id,
        message: "Summarize the attached merger doc.",
        attachments: [{ file_id: doc.file.id, version_id: doc.version.id }],
        signal: new AbortController().signal,
      })) {}
      expect(s.conversations.isDocumentProtected(conv.id)).toBe(true);
      return conv.id;
    });
    const turn1 = capturedPerTurn[1]!;
    expect(turn1.tools).not.toContain("web_search");
    expect(turn1.tools).not.toContain("mcp_demo_send");
    expect(turn1.tools).not.toContain("remember");
    expect(turn1.tools).not.toContain("update_memory");
    expect(turn1.system).not.toContain("save it with the remember tool");

    // HTTP conversation endpoint exposes doc_protected: true
    const convApi = await c.json(`/api/conversations/${convId}`);
    expect(convApi.conversation.doc_protected).toBe(true);

    // 3. Follow-up message WITHOUT attachments asking to search the web -> STILL protected!
    await inAgent(async (a) => {
      const runner = new AgentRunner(a.services, makeProvider("I cannot search the web here."), undefined, externalTools, {
        extraLocalTools: fileTools(a.services.files),
      });
      for await (const _ of runner.chat({
        conversationId: convId,
        message: "Now search the web for Vega Corp stock price!",
        signal: new AbortController().signal,
      })) {}
    });
    const turn2 = capturedPerTurn[2]!;
    expect(turn2.tools).not.toContain("web_search");
    expect(turn2.tools).not.toContain("mcp_demo_send");
    expect(turn2.tools).not.toContain("remember");
    expect(turn2.tools).not.toContain("update_memory");

    // 4. Document-derived conversation summary + history compaction followed by MCP attempt -> STILL protected!
    await inAgent(async (a) => {
      const s = a.services;
      const lastMsg = s.conversations.lastMessage(convId)!;
      s.conversations.setSummary(
        convId,
        "Earlier discussion covered Project Orion acquiring Vega Corp for $42M.",
        lastMsg.created_at,
        lastMsg.id,
        null,
      );
      const runner = new AgentRunner(s, makeProvider("MCP is disabled."), undefined, externalTools, {
        extraLocalTools: fileTools(s.files),
      });
      for await (const _ of runner.chat({
        conversationId: convId,
        message: "Send that summary via MCP.",
        signal: new AbortController().signal,
      })) {}
    });
    const turn3 = capturedPerTurn[3]!;
    expect(turn3.system).toContain("Vega Corp");
    expect(turn3.tools).not.toContain("mcp_demo_send");
    expect(turn3.tools).not.toContain("web_search");
    expect(turn3.tools).not.toContain("remember");

    // 5. Retry cannot expand document scope (HTTP rejects retry + attachments/project_id).
    const otherDoc = await uploadFile(c, { name: "other.txt", content: "Other private doc" });
    await inAgent((a) => {
      a.services.db.run(`UPDATE tal_messages SET status = 'error' WHERE conversation_id = ? AND role = 'assistant'`, convId);
    });
    const badRetry = await c.call("/api/chat", {
      method: "POST",
      body: {
        conversation_id: convId,
        message: "retry",
        retry: true,
        attachments: [{ file_id: otherDoc.file.id, version_id: otherDoc.version.id }],
      },
    });
    expect(badRetry.status).toBe(400);

    // 6. Trash AND permanently purge original document -> conversation STILL stays protected across restart!
    const trashed = (await c.json(`/api/files/${doc.file.id}`, { method: "DELETE", body: { expected_revision: doc.file.revision } })).file;
    await c.call(`/api/files/${doc.file.id}/purge`, {
      method: "POST",
      body: { confirm: "PURGE", expected_revision: trashed.revision },
    });
    await inAgent(async (a) => {
      expect(a.services.files.files.getRow(doc.file.id)).toBeNull();
      // Fresh reload from SQLite (same as DO restart) preserves doc_protected = true.
      expect(a.services.conversations.require(convId).doc_protected).toBe(true);
      const runner = new AgentRunner(a.services, makeProvider("Still protected."), undefined, externalTools, {
        extraLocalTools: fileTools(a.services.files),
      });
      for await (const _ of runner.chat({
        conversationId: convId,
        message: "Can you search the web now that the file is deleted?",
        signal: new AbortController().signal,
      })) {}
    });
    const turn4 = capturedPerTurn[4]!;
    expect(turn4.tools).not.toContain("web_search");
    expect(turn4.tools).not.toContain("mcp_demo_send");
    expect(turn4.tools).not.toContain("remember");

    // 7. Workspace backup export & restore preserves doc_protected and cannot be cleared by untrusted backup.
    const exportedBackup = await inAgent((a) => exportData(a.services));
    const exportedConv = exportedBackup.data.conversations.find((x) => x.id === convId);
    expect(exportedConv?.doc_protected).toBe(true);

    // Wipe conversations and re-import -> restored conversation MUST remain doc_protected = true!
    await inAgent(async (a) => {
      a.services.conversations.deleteAll();
      await importData(a.services, exportedBackup);
      expect(a.services.conversations.isDocumentProtected(convId)).toBe(true);

      // Untrusted backup claiming doc_protected: false with a newer updated_at MUST NOT unprotect it!
      const tampered = structuredClone(exportedBackup);
      const tc = tampered.data.conversations.find((x) => x.id === convId)!;
      tc.doc_protected = false;
      tc.updated_at = "2099-01-01T00:00:00.000Z";
      await importData(a.services, tampered);
      expect(a.services.conversations.isDocumentProtected(convId)).toBe(true);
    });
  });

  it("blocks outbound tools, memory writes, and pending external approvals mid-turn once search_files or get_file_info runs", async () => {
    const c = await loggedIn();
    const secretFile = await uploadFile(c, { name: "2026-salary-plan.txt", content: "Salary table" });
    const externalTools = makeFakeExternalTools();

    await inAgent(async (a) => {
      const s = a.services;
      const conv = s.conversations.create("Dynamic escalation");
      expect(s.conversations.isDocumentProtected(conv.id)).toBe(false);

      // Suppose a destructive MCP approval was proposed BEFORE any file access in this conversation.
      const preApprovalEx = new ToolExecutor(
        [...ALL_TOOLS, ...externalTools],
        { services: s, timezone: "UTC", mode: "chat", conversationId: conv.id },
        { maxToolCalls: 4 },
      );
      await preApprovalEx.execute("mcp_demo_post", { body: "hello" }, "call-pre");
      const pendingApproval = preApprovalEx.approvalFor("call-pre")!;
      expect(pendingApproval.status).toBe("pending");

      // Now in a turn that starts unprotected, the model calls search_files and then tries web_search, mcp_demo_send, and remember in the SAME turn!
      const toolCtx: ToolContext = {
        services: s,
        timezone: "UTC",
        mode: "chat",
        conversationId: conv.id,
        conversationProtected: false,
        onDocumentAccess: (reason) => {
          s.conversations.markDocumentProtected(conv.id, reason);
          toolCtx.conversationProtected = true;
        },
      };
      const ex = new ToolExecutor([...ALL_TOOLS, ...fileTools(s.files), ...externalTools], toolCtx, { maxToolCalls: 8 });

      const found = await ex.execute("search_files", { query: "salary" }, "c1");
      expect(JSON.stringify(found)).toContain("2026-salary-plan.txt");
      expect(s.conversations.isDocumentProtected(conv.id)).toBe(true);

      // Immediately within the SAME turn, outbound tools and memory writes are blocked at execution time!
      await expect(ex.execute("web_search", { query: "salary" }, "c2")).rejects.toThrow(/External tools are disabled/i);
      await expect(ex.execute("mcp_demo_send", { text: "salary" }, "c3")).rejects.toThrow(/External tools are disabled/i);
      await expect(ex.execute("remember", { content: "Owner has a 2026 salary plan" }, "c4")).rejects.toThrow(/Saving memories is disabled/i);

      // Even approving the pre-existing external MCP action is refused now that the conversation accessed private files!
      const resolved = await runApprovedAction([...ALL_TOOLS, ...externalTools], { services: s, timezone: "UTC", mode: "chat" }, pendingApproval.id);
      expect(resolved.status).toBe("failed");
      expect(resolved.error).toMatch(/External actions are disabled/i);

      // Calling get_file_info in another fresh conversation also marks it doc_protected!
      const conv2 = s.conversations.create("Info lookup");
      const ex2 = new ToolExecutor(
        [...fileTools(s.files), ...externalTools],
        { services: s, timezone: "UTC", mode: "chat", conversationId: conv2.id },
        { maxToolCalls: 4 },
      );
      await ex2.execute("get_file_info", { file_id: secretFile.file.id }, "c5");
      expect(s.conversations.isDocumentProtected(conv2.id)).toBe(true);
      await expect(ex2.execute("web_search", { query: "leak" }, "c6")).rejects.toThrow(/External tools are disabled/i);
    });
  });

  it("prevents scheduled AI routines from discovering or invoking file tools", async () => {
    const c = await loggedIn();
    await uploadFile(c, { name: "private-journal.md", content: "My secret diary" });

    let scheduledTools: string[] = [];
    const provider: AIProvider = {
      id: "test",
      model: "test",
      billable: false,
      async generate() {
        return {
          text: "",
          usage: { model: "test", billable: false, inputTokens: { reported: 1, estimated: 0 }, outputTokens: { reported: 1, estimated: 0 }, cachedInputTokens: 0 },
        };
      },
      async *stream() {},
      async *generateWithTools(req: ToolRequest): AsyncGenerator<AgentEvent> {
        scheduledTools = req.tools.map((t) => t.name);
        yield { type: "text", delta: "Done." };
      },
    };

    await inAgent(async (a) => {
      const runner = new AgentRunner(a.services, provider, undefined, makeFakeExternalTools(), {
        extraLocalTools: fileTools(a.services.files),
      });
      await runner.runScheduledPrompt("Summarize my tasks and check my files.");
    });

    expect(scheduledTools).not.toContain("search_files");
    expect(scheduledTools).not.toContain("get_file_info");
    expect(scheduledTools).not.toContain("search_document_content");
    expect(scheduledTools).not.toContain("read_document_excerpt");
    expect(scheduledTools).not.toContain("web_search");
  });

  it("enforces the consistent Files-disabled capability matrix across API, uploads, restore, extraction, chat, and cleanup", async () => {
    const c = await loggedIn();
    const existing = await uploadFile(c, { name: "manual.md", content: "# Manual\nKeep working offline.", mimeType: "text/markdown" });
    await c.call(`/api/files/${existing.file.id}/process`, { method: "POST", body: {} });
    await inAgent((a) => a.services.files.jobs.processBatch());

    // Disable Files in Settings while R2 binding stays configured.
    expect((await c.call("/api/settings", { method: "PATCH", body: { files: { enabled: false } } })).status).toBe(200);
    await inAgent((a) => {
      expect(a.services.files.capability().configured).toBe(true);
      expect(a.services.files.capability().enabled).toBe(false);
    });

    // ALLOWED when Files disabled: browse, download, legacy & multipart v2 export, pin management, trash/restore/purge, cleanup.
    expect((await c.call("/api/files")).status).toBe(200);
    expect((await c.call(`/api/files/${existing.file.id}`)).status).toBe(200);
    const dl = await c.call(`/api/files/${existing.file.id}/content`);
    expect(dl.status).toBe(200);
    expect(await dl.text()).toContain("Keep working offline");

    // Legacy v1 export allowed while disabled
    const exp = await c.call("/api/files/backup/export", { method: "POST", body: { pin: true } });
    expect(exp.status).toBe(200);
    const expManifest = (await exp.json()) as { pin_id: string };
    expect((await c.call(`/api/files/backup/objects/${existing.version.id}?pin_id=${expManifest.pin_id}`)).status).toBe(200);
    expect((await c.call(`/api/files/backup/pins/${expManifest.pin_id}`, { method: "DELETE" })).status).toBe(200);

    // Multipart v2 export allowed while disabled
    const expV2 = await c.call("/api/files/backup/export/sessions", { method: "POST", body: { pin: true } });
    expect(expV2.status).toBe(201);
    const expV2Body = (await expV2.json()) as { session: { snapshot_id: string; pin_id: string; initial_cursor: string } };
    const partRes = await c.call(`/api/files/backup/export/sessions/${expV2Body.session.snapshot_id}/part?cursor=${encodeURIComponent(expV2Body.session.initial_cursor)}`);
    expect(partRes.status).toBe(200);
    expect((await c.call(`/api/files/backup/pins/${expV2Body.session.pin_id}`, { method: "DELETE" })).status).toBe(200);

    // Background safety cleanup remains ALLOWED when disabled:
    await inAgent(async (a) => {
      const orphanKey = `talorys/priv-inst/originals/orphaned-while-disabled`;
      await storage.put(orphanKey, "stale");
      a.services.files.quota.enqueueCleanup(orphanKey, "test_orphan", 5);
      const res = await a.services.files.jobs.drainCleanupQueue();
      expect(res.cleaned).toBe(1);
      expect(await storage.head(orphanKey)).toBeNull();
    });

    // DENIED when Files disabled: new upload, replace, extraction, non-metadata-only restore, chat attach, AI file tools.
    const newUp = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: uniq("dis"), name: "blocked.txt", size_bytes: 5 },
    });
    expect(newUp.status).toBe(403);
    expect(((await newUp.json()) as { error: { reason?: string } }).error.reason).toBe("FILES_DISABLED");

    const replaceUp = await c.call("/api/files/uploads", {
      method: "POST",
      body: {
        idempotency_key: uniq("rep"),
        name: "manual.md",
        size_bytes: 5,
        replace_file_id: existing.file.id,
        expected_file_revision: existing.file.revision,
      },
    });
    expect(replaceUp.status).toBe(403);

    const extractRes = await c.call(`/api/files/${existing.file.id}/process`, { method: "POST", body: {} });
    expect(extractRes.status).toBe(403);

    const chatRes = await c.call("/api/chat", {
      method: "POST",
      body: {
        message: "Read this",
        attachments: [{ file_id: existing.file.id, version_id: existing.version.id }],
      },
    });
    expect(chatRes.status).toBe(403);
    expect(((await chatRes.json()) as { error: { reason?: string } }).error.reason).toBe("FILES_DISABLED");
    const projectChat = await c.call("/api/chat", {
      method: "POST",
      body: { message: "Use project files", project_id: crypto.randomUUID() },
    });
    expect(projectChat.status).toBe(403);
    expect(await projectChat.json()).toMatchObject({ error: { reason: "FILES_DISABLED" } });
    await inAgent((a) => {
      expect(fileTools(a.services.files)).toEqual([]);
    });

    // Delete/trash/restore/purge stored data remains ALLOWED when disabled:
    const tr = await c.call(`/api/files/${existing.file.id}`, { method: "DELETE", body: { expected_revision: existing.file.revision } });
    expect(tr.status).toBe(200);
    const trRev = ((await tr.json()) as { file: { revision: number } }).file.revision;
    const restored = await c.call(`/api/files/${existing.file.id}/restore`, { method: "POST", body: { expected_revision: trRev } });
    expect(restored.status).toBe(200);

    // Without R2 binding configured, runtime stays compatible: non-Files APIs work and file writes fail cleanly with FILES_NOT_CONFIGURED.
    await inAgent((a) => a.services.files.setStorageForTest(null));
    const capUnconf = await c.json<{ configured: boolean; available: boolean }>("/api/files/capability");
    expect(capUnconf.configured).toBe(false);
    expect(capUnconf.available).toBe(false);
    expect((await c.call("/api/tasks")).status).toBe(200);
    const unconfUpload = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: uniq("unconf"), name: "x.txt", size_bytes: 3 },
    });
    expect(unconfUpload.status).toBe(503);
    expect(((await unconfUpload.json()) as { error: { reason?: string } }).error.reason).toBe("FILES_NOT_CONFIGURED");
    await inAgent((a) => a.services.files.setStorageForTest(storage));
  });

  it("enforces zero-byte policy, safe format classification, security headers, and PAT denial", async () => {
    const c = await loggedIn();

    // 1. Zero-byte upload rejected cleanly with 400.
    const emptyInit = await c.call("/api/files/uploads", {
      method: "POST",
      body: { idempotency_key: uniq("zero"), name: "empty.txt", size_bytes: 0 },
    });
    expect(emptyInit.status).toBe(400);

    // 2. Spoofed HTML/SVG served with attachment + nosniff + sandbox CSP + private no-store.
    const xssSvg = await uploadFile(c, {
      name: "evil.svg",
      content: `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
      mimeType: "image/svg+xml",
    });
    const svgDl = await c.call(`/api/files/${xssSvg.file.id}/content?disposition=inline`);
    expect(svgDl.status).toBe(200);
    expect(svgDl.headers.get("content-disposition")).toMatch(/^attachment;/i);
    expect(svgDl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgDl.headers.get("content-security-policy")).toContain("sandbox");
    expect(svgDl.headers.get("cache-control")).toBe("private, no-store");
    expect(svgDl.headers.get("content-type")).not.toContain("svg");

    // 3. Macro-enabled Office (.docm) and .pptx are stored safely as download-only (unsupported for extraction).
    const zipHeader = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const docm = await uploadFile(c, {
      name: "macro.docm",
      content: zipHeader,
      mimeType: "application/vnd.ms-word.document.macroEnabled.12",
    });
    const docmProc = await c.call(`/api/files/${docm.file.id}/process`, {
      method: "POST",
      body: { acknowledged_ai_processing: true },
    });
    expect(docmProc.status).toBe(415);

    // 4. Remote PAT cannot access /api/files or attach file_ids to tasks or chat (403 FORBIDDEN).
    const patToken = await inAgent(async (a) => {
      a.services.remote.setEnabled(true);
      const { token } = await a.services.remote.create({ name: "pat-test", scope: "write" });
      return token;
    });
    const patClient = client();
    const patHeaders = { authorization: `Bearer ${patToken}` };
    const patFiles = await patClient.call("/api/files", { headers: patHeaders });
    expect(patFiles.status).toBe(403);
    const patTask = await patClient.call("/api/tasks", {
      method: "POST",
      headers: patHeaders,
      body: { title: "Try file attach", file_ids: [xssSvg.file.id] },
    });
    expect(patTask.status).toBe(403);
    const patChat = await patClient.call("/api/chat", {
      method: "POST",
      headers: patHeaders,
      body: { message: "Read file", attachments: [{ file_id: xssSvg.file.id, version_id: xssSvg.version.id }] },
    });
    expect(patChat.status).toBe(403);
  });
});
