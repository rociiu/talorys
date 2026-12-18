import { describe, expect, it } from "vitest";
import { BACKUP_FORMAT, BACKUP_VERSION, backupParts, backupSchema } from "../src";

const date = "2026-01-01T00:00:00.000Z";
const stamp = { created_at: date, updated_at: date };
const fixture = (data: Record<string, unknown>) =>
  backupSchema.parse({ format: BACKUP_FORMAT, version: BACKUP_VERSION, exported_at: date, data });
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("portable backup files", () => {
  it("keeps an exact fit intact and respects a limit one byte smaller", () => {
    const backup = fixture({ notes: [{ ...stamp, id: "a", title: "旅行", content: "🍎".repeat(80) }] });
    const json = JSON.stringify(backup);
    expect(backupParts(backup, bytes(json))).toEqual([json]);
    const files = backupParts(backup, bytes(json) - 1)!;
    for (const file of files) expect(bytes(file)).toBeLessThan(bytes(json));
    expect(files.flatMap((s) => backupSchema.parse(JSON.parse(s)).data.notes)).toEqual(backup.data.notes);
  });

  it("preserves rows, settings, parent order and memory links across small files", () => {
    const backup = fixture({
      settings: { timezone: "UTC" },
      projects: [{ ...stamp, id: "p", name: "Writing" }],
      conversations: [{ ...stamp, id: "c", title: "Chat" }],
      messages: [{ id: "m", conversation_id: "c", role: "user", content: "x".repeat(280), created_at: date }],
      memories: [
        { ...stamp, id: "a", content: "old".repeat(60), category: "fact", superseded_by: "b" },
        { ...stamp, id: "b", content: "new".repeat(60), category: "fact" },
      ],
      notes: Array.from({ length: 5 }, (_, i) => ({
        ...stamp, id: String(i), title: "🍎", content: '漢字"\n'.repeat(22), project_id: "p",
      })),
    });
    const files = backupParts(backup, 550)!;
    expect(files.length).toBeGreaterThan(1);
    const parts = files.map((file) => {
      expect(bytes(file)).toBeLessThanOrEqual(550);
      return backupSchema.parse(JSON.parse(file)).data;
    });
    expect(parts[0]!.settings).toEqual(backup.data.settings);
    expect(parts.flatMap((p) => p.memories)).toEqual([...backup.data.memories].reverse());
    expect(parts.filter((p) => p.memories.length)).toHaveLength(2);
    expect(parts.findIndex((p) => p.projects.length)).toBeLessThanOrEqual(parts.findIndex((p) => p.notes.length));
    expect(parts.findIndex((p) => p.conversations.length)).toBeLessThanOrEqual(parts.findIndex((p) => p.messages.length));
    for (const key of ["notes", "projects", "conversations", "messages"] as const) {
      expect(parts.flatMap((p): unknown[] => p[key])).toEqual(backup.data[key]);
    }
  });

  it("never returns a partial backup for an indivisible oversized record", () => {
    const backup = fixture({ notes: [{ ...stamp, id: "a", title: "Long", content: "漢".repeat(300) }] });
    expect(backupParts(backup, 512)).toBeNull();
  });
});
