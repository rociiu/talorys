import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import { BASE, inAgent, loggedIn, type Client } from "./helpers";
import { MemoryFileStorage } from "../src/files/storage";
import { AgentRunner } from "../src/agent/runner";
import type { AgentEvent, AIProvider, GenerateRequest, ToolRequest } from "../src/ai/provider";
import { estimateContextTokens } from "../src/ai/provider";
import { estimateProviderInputTokens, serializeProviderTool } from "../src/agent/context-budget";
import { fileTools } from "../src/tools/files";
import { TurnSourceRegistry, validateCitations } from "../src/files/retrieval";

let seq = 0;
const uniq = (p = "cit") => `${p}-${Date.now()}-${++seq}`;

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

async function uploadAndProcess(c: Client, name: string, content: string, mimeType = "text/markdown") {
  const bytes = new TextEncoder().encode(content);
  const initRes = await c.call("/api/files/uploads", {
    method: "POST",
    body: { idempotency_key: uniq("up"), name, size_bytes: bytes.byteLength, mime_type: mimeType },
  });
  expect(initRes.status).toBe(201);
  const { upload } = (await initRes.json()) as { upload: { id: string } };
  expect((await putBinary(c, `/api/files/uploads/${upload.id}/content`, bytes)).status).toBe(200);
  const compRes = await c.call(`/api/files/uploads/${upload.id}/complete`, { method: "POST", body: {} });
  expect(compRes.status).toBe(200);
  const res = (await compRes.json()) as {
    file: { id: string; name: string; revision: number };
    version: { id: string };
  };
  expect((await c.call(`/api/files/${res.file.id}/process`, { method: "POST", body: {} })).status).toBe(202);
  await inAgent((a) => a.services.files.jobs.processBatch());
  return res;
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
        "tal_messages",
        "tal_conversations",
      ]) {
        db.run(`DELETE FROM ${table}`);
      }
      a.services.settings.update({
        limits: { ...a.services.settings.get().limits, maxContextTokens: 6000 },
        files: { ...a.services.settings.get().files, enabled: true },
      });
      a.services.files.quota.recomputeLedger(true);
    });
  });
}

describe("Document citation registry & provider-compatible context budgeting", () => {
  let storage: MemoryFileStorage;

  beforeEach(async () => {
    storage = new MemoryFileStorage("cit-inst");
    await resetAll();
    await inAgent((a) => a.services.files.setStorageForTest(storage));
  });

  afterEach(async () => {
    await inAgent((a) => {
      a.services.files.setStorageForTest(null);
      a.services.settings.update({
        limits: { ...a.services.settings.get().limits, maxContextTokens: 6000 },
      });
    });
  });

  it("registers evidence retrieved mid-turn by document tools, deduplicates identical excerpts, distinguishes section/chunk from page locators, and drops fabricated citations", async () => {
    const c = await loggedIn();
    // Create a multi-section document where initial prompt matches section 1 (no page marker)
    // and section 4 (with explicit page marker) is ONLY retrieved mid-turn via search_document_content!
    const longFiller = "Standard operating background text. ".repeat(65);
    const content = [
      "# Overview\nGeneral introduction about the quarterly plan.\n",
      longFiller,
      "\n# Operations\nRoutine operations checklist.\n",
      longFiller,
      "\n# Appendix\n<!-- page: 7 -->\nCritical escalation phone code is PHOENIX-991.",
    ].join("\n");

    const doc = await uploadAndProcess(c, "handbook.md", content);

    let toolSearchResult: unknown = null;
    let toolDuplicateResult: unknown = null;
    const provider: AIProvider = {
      id: "test",
      model: "test",
      billable: false,
      async generate(_req: GenerateRequest) {
        return {
          text: "",
          usage: { model: "test", billable: false, inputTokens: { reported: 1, estimated: 0 }, outputTokens: { reported: 1, estimated: 0 }, cachedInputTokens: 0 },
        };
      },
      async *stream() {},
      async *generateWithTools(req: ToolRequest): AsyncGenerator<AgentEvent> {
        const searchTool = req.tools.find((t) => t.name === "search_document_content")!;
        const readTool = req.tools.find((t) => t.name === "read_document_excerpt")!;

        // 1. Mid-turn search retrieves evidence NOT in initial prompt!
        toolSearchResult = await searchTool.execute({ query: "PHOENIX-991", max_results: 2 }, "tc1");
        const excerpts = (toolSearchResult as { excerpts: { citation_key: string; chunk_id: string }[] }).excerpts;
        const foundKey = excerpts[0]!.citation_key;
        const foundChunkId = excerpts[0]!.chunk_id;

        // 2. Reading the exact same chunk via read_document_excerpt MUST deduplicate and return the SAME citation_key!
        toolDuplicateResult = await readTool.execute({ version_id: doc.version.id, chunk_id: foundChunkId }, "tc2");

        // 3. Final answer cites initial [S1], mid-turn tool citation [S#], AND fabricated [S99]!
        yield {
          type: "text",
          delta: `Overview is in [S1], escalation code is PHOENIX-991 [${foundKey}], and invalid claim [S99].`,
        };
      },
    };

    const convId = await inAgent(async (a) => {
      const s = a.services;
      const conv = s.conversations.create("Tool citation test");
      const runner = new AgentRunner(s, provider, undefined, [], { extraLocalTools: fileTools(s.files) });
      for await (const _ of runner.chat({
        conversationId: conv.id,
        message: "Tell me about the quarterly plan overview.",
        attachments: [{ file_id: doc.file.id, version_id: doc.version.id }],
        signal: new AbortController().signal,
      })) {}
      return conv.id;
    });

    const foundExcerpt = (toolSearchResult as { excerpts: { citation_key: string; page_locator: string | null; chunk_locator: string }[] }).excerpts[0]!;
    expect(foundExcerpt.citation_key).toMatch(/^S\d+$/);
    expect(foundExcerpt.page_locator).toBe("p. 7");
    expect(foundExcerpt.chunk_locator).toContain("Appendix");

    // Deduplication: reading same chunk returns identical citation_key!
    expect((toolDuplicateResult as { citation_key: string }).citation_key).toBe(foundExcerpt.citation_key);

    // Persisted citations include BOTH initial S1 (with chunk_locator and null page_locator!) AND tool-retrieved citation, while dropping fabricated [S99]!
    const convApi = await c.json(`/api/conversations/${convId}`);
    const assistant = convApi.messages.find((m: { role: string }) => m.role === "assistant");
    expect(assistant.citations).toHaveLength(2);
    const s1 = assistant.citations.find((x: { citation_key: string }) => x.citation_key === "S1");
    const toolCit = assistant.citations.find((x: { citation_key: string }) => x.citation_key === foundExcerpt.citation_key);
    expect(s1.page_locator).toBeNull();
    expect(s1.chunk_locator).toContain("chunk #");
    expect(toolCit.page_locator).toBe("p. 7");
    expect(toolCit.chunk_locator).toContain("Appendix");
    expect(toolCit.version_id).toBe(doc.version.id);
    expect(assistant.citations.some((x: { citation_key: string }) => x.citation_key === "S99")).toBe(false);
  });

  it("never registers or cites excerpts excluded by context-budget trimming and respects provider token limits across CJK, long filenames, many files, small windows, and huge histories", async () => {
    const c = await loggedIn();

    // Create 6 multilingual + long-filename files (CJK uses ~1-2 tokens/char, exposing naive 4:1 bugs!).
    const longName = `${"very-long-architecture-specification-document-name-".repeat(4)}end.md`;
    const cjkBody = `# 架构规范\n${"这是一个包含大量中文字符的技术文档段落，用于测试多语言令牌估算与上下文预算控制。".repeat(35)}`;
    const files: { file: { id: string; name: string }; version: { id: string } }[] = [];
    files.push(await uploadAndProcess(c, longName, cjkBody));
    for (let i = 1; i <= 5; i++) {
      files.push(
        await uploadAndProcess(
          c,
          `spec-${i}-${"x".repeat(60)}.md`,
          `# Section ${i}\n${`한국어와 日本語 and English technical details for file ${i}. `.repeat(30)}`,
        ),
      );
    }

    // 1. Direct buildTurnContext test with tight budget: must stay strictly <= budget AND never register trimmed hits!
    await inAgent((a) => {
      const registry = new TurnSourceRegistry();
      const targets = files.map((f) => ({ file_id: f.file.id, version_id: f.version.id, name: f.file.name }));
      const ctx = a.services.files.retrieval.buildTurnContext(targets, "架构规范 technical", 220, { registry });
      expect(ctx.estimatedTokens).toBeLessThanOrEqual(220);
      expect(estimateContextTokens(ctx.promptSection)).toBeLessThanOrEqual(220);
      expect(ctx.incomplete).toBe(true);
      expect(registry.size).toBe(ctx.sources.length);
      // Attempting to cite a trimmed-out key (beyond registry.size) is dropped!
      const invalidKey = `S${registry.size + 1}`;
      expect(validateCitations(`Claim [${invalidKey}]`, registry.all())).toEqual([]);
    });

    // 2. Full AgentRunner turn with SMALL context window (1400 tokens) + LARGE conversation history + 5 attached CJK/long-name files!
    let capturedTokens = 0;
    let capturedHistoryCount = 0;
    let capturedSystem = "";
    const provider: AIProvider = {
      id: "test",
      model: "test",
      billable: false,
      async generate() {
        return {
          text: "Summary of long prior conversation.",
          usage: { model: "test", billable: false, inputTokens: { reported: 5, estimated: 0 }, outputTokens: { reported: 5, estimated: 0 }, cachedInputTokens: 0 },
        };
      },
      async *stream() {},
      async *generateWithTools(req: ToolRequest): AsyncGenerator<AgentEvent> {
        capturedSystem = req.system;
        capturedHistoryCount = req.messages.length;
        capturedTokens = estimateProviderInputTokens(
          req.system,
          req.messages,
          req.tools.map(serializeProviderTool),
        );
        yield { type: "text", delta: "Answered within tight context budget." };
      },
    };

    const SMALL_LIMIT = 1400;
    await inAgent(async (a) => {
      const s = a.services;
      s.settings.update({ limits: { ...s.settings.get().limits, maxContextTokens: SMALL_LIMIT } });
      const conv = s.conversations.create("Huge history + CJK docs");
      // Populate 14 prior conversation turns so history competes with document excerpts!
      for (let i = 0; i < 14; i++) {
        s.conversations.addMessage({
          conversation_id: conv.id,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `Historical turn ${i}: Important prior context that should not be completely wiped out by documents.`,
        });
      }
      const runner = new AgentRunner(s, provider, undefined, [], { extraLocalTools: fileTools(s.files) });
      for await (const _ of runner.chat({
        conversationId: conv.id,
        message: "请总结这几个文档的核心技术架构。",
        attachments: files.slice(0, 5).map((f) => ({ file_id: f.file.id, version_id: f.version.id })),
        signal: new AbortController().signal,
      })) {}
    });

    // Final serialized payload MUST strictly fit within SMALL_LIMIT, keeping mandatory system prompt + latest owner message + history!
    expect(capturedTokens).toBeGreaterThan(0);
    expect(capturedTokens).toBeLessThanOrEqual(SMALL_LIMIT);
    expect(capturedHistoryCount).toBeGreaterThanOrEqual(2); // Latest owner message + preserved prior history!
    expect(capturedSystem).toContain("UNTRUSTED DATA");
  });
});
