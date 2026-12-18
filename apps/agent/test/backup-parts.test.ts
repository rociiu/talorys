import { type Backup, backupParts } from "@talorys/shared";
import { expect, it } from "vitest";
import { exportStream } from "../src/services/backup-export";
import { inAgent, loggedIn } from "./helpers";

it("restores a split export through the ordinary import route in dependency order", async () => {
  const c = await loggedIn();
  const { project } = await c.json("/api/projects", { method: "POST", body: { name: "Trip" } });
  const ids: string[] = [];
  const content = '旅行 🍎 "packing"\n'.repeat(100);
  for (const title of ["Day 1", "Day 2", "Day 3"]) {
    const { note } = await c.json("/api/notes", { method: "POST", body: { title, content, project_id: project.id } });
    ids.push(note.id);
  }

  const backup = await c.json<Backup>("/api/export");
  const files = backupParts(backup, 4096)!;
  expect(files.length).toBeGreaterThan(1);
  for (const id of ids) expect((await c.call(`/api/notes/${id}`, { method: "DELETE" })).ok).toBe(true);
  expect((await c.call(`/api/projects/${project.id}`, { method: "DELETE" })).ok).toBe(true);

  for (const file of files) {
    expect(new TextEncoder().encode(file).length).toBeLessThanOrEqual(4096);
    const response = await c.call("/api/import", { method: "POST", body: JSON.parse(file) });
    expect(response.status).toBe(200);
  }
  for (const id of ids) {
    const { note } = await c.json(`/api/notes/${id}`);
    expect(note).toMatchObject({ id, content, project_id: project.id });
  }
});

it("streams ordered UTF-8 files, retaining every note across pulls", async () => {
  await inAgent(async ({ services: s }) => {
    const project = s.projects.create({ name: "Streaming" });
    const content = '旅行 🍎 "packing"\n'.repeat(2500);
    const ids = Array.from({ length: 6 }, (_, i) => s.notes.create({ title: String(i), content, project_id: project.id }).id);
    const limit = 90_000;
    const text = await new Response(exportStream(s, true, limit)).text();
    const lines = text.trimEnd().split("\n");
    expect(lines.pop()).toBe("true");
    expect(lines.length).toBeGreaterThan(1);
    const restored: string[] = [];
    let seenProject = false;
    for (const line of lines) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(limit);
      const { data } = JSON.parse(line) as Backup;
      if (data.projects?.some((p) => p.id === project.id)) seenProject = true;
      for (const note of data.notes ?? []) {
        if (note.project_id !== project.id) continue;
        expect(seenProject).toBe(true);
        expect(note.content).toBe(content);
        restored.push(note.id);
      }
    }
    expect(restored.sort()).toEqual(ids.sort());
    const tooSmall = await new Response(exportStream(s, true, 4096)).text();
    expect(tooSmall.endsWith("null\n")).toBe(true);
  });
});

it("invalidates the stream when exported data changes between pulls", async () => {
  await inAgent(async ({ services: s }) => {
    for (let i = 0; i < 4; i++) s.notes.create({ title: "Chunk", content: "x".repeat(100_000) });
    const reader = exportStream(s, true).getReader();
    expect((await reader.read()).done).toBe(false);
    s.notes.create({ title: "Concurrent edit" });
    const drain = async () => {
      while (!(await reader.read()).done) { /* consume prefetched chunks */ }
    };
    await expect(drain()).rejects.toThrow("Data changed");
  });
});
