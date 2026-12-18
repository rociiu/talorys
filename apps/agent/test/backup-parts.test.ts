import { type Backup, backupParts } from "@talorys/shared";
import { expect, it } from "vitest";
import { loggedIn } from "./helpers";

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
