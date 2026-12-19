import { describe, expect, it } from "vitest";
import { inAgent, loggedIn } from "./helpers";

describe("project-filtered note search", () => {
  it.each(["FTS", "LIKE fallback"])("combines the project and query filters for %s", async (kind) => {
    const c = await loggedIn();
    const term = `tomato${crypto.randomUUID().replaceAll("-", "")}`;
    const { project: garden } = await c.json("/api/projects", { method: "POST", body: { name: `Garden ${term}` } });
    const { project: work } = await c.json("/api/projects", { method: "POST", body: { name: `Work ${term}` } });
    const ids: string[] = [];
    for (const project_id of [garden.id, work.id, null]) {
      const { note } = await c.json("/api/notes", {
        method: "POST",
        body: { title: `${term} 100%`, content: "The same search term in every project", project_id },
      });
      ids.push(note.id);
    }
    const q = kind === "FTS" ? term : "%";
    const filtered = (await c.json(`/api/notes?${new URLSearchParams({ q, project_id: garden.id })}`)).notes;
    const actual = filtered.map((note: { id: string }) => note.id);
    expect(actual, JSON.stringify({ query: q, project: garden.id, expected: [ids[0]], actual })).toEqual([ids[0]]);
    expect((await c.json(`/api/notes?${new URLSearchParams({ q })}`)).notes.map((note: { id: string }) => note.id))
      .toEqual(expect.arrayContaining(ids));
    expect((await c.json(`/api/notes?${new URLSearchParams({ q, project_id: crypto.randomUUID() })}`)).notes).toEqual([]);
    // A caller requesting one result still receives the matching project note.
    expect(await inAgent((agent) => agent.services.notes.list({ q, project_id: garden.id, limit: 1 }).map((note) => note.id)))
      .toEqual([ids[0]]);
  });
});

it("rejects a stale editor's rename without replacing newer content", async () => {
  const c = await loggedIn();
  const { note } = await c.json("/api/notes", { method: "POST", body: { title: "A", content: "original" } });
  const path = `/api/notes/${note.id}`;
  const patch = (expected_revision: number, content: string) =>
    c.call(path, { method: "PATCH", body: { title: "B", content, expected_revision } });
  expect((await patch(note.revision, "newer")).ok).toBe(true);
  const stale = await patch(note.revision, "original");
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { details: { note: { content: "newer", revision: 1 } } } });
  expect((await c.json(path)).note.content).toBe("newer");
  expect((await patch(1, "merged")).ok).toBe(true);
});

it("pages within the selected project for lists and both search modes", async () => {
  const c = await loggedIn();
  const project = await inAgent(({ services: s }) => {
    const p = s.projects.create({ name: "Pages" });
    for (const title of ["Alpha 1%", "Alpha 2%", "Alpha 3%"]) s.notes.create({ title, project_id: p.id });
    s.notes.create({ title: "Alpha 4%" });
    return p;
  });
  for (const q of ["", "alpha", "%"]) {
    const get = async (offset: number) =>
      (await c.json(`/api/notes?${new URLSearchParams({ q, project_id: project.id, limit: "2", offset: String(offset) })}`)).notes;
    const first = await get(0);
    const second = await get(2);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(1);
    expect([...first, ...second].map((n) => n.title).sort()).toEqual(["Alpha 1%", "Alpha 2%", "Alpha 3%"]);
  }
});

it("checks a stale note revision before validating the deleted project, without mutating on errors", async () => {
  const owner = await loggedIn();
  const editor = await loggedIn();
  const { project } = await owner.json("/api/projects", { method: "POST", body: { name: "Temporary" } });
  const { note } = await owner.json("/api/notes", { method: "POST", body: { title: "Original", project_id: project.id } });
  const path = `/api/notes/${note.id}`;
  const original = (await editor.json(path)).note;
  expect((await owner.call(`/api/projects/${project.id}`, { method: "DELETE" })).ok).toBe(true);
  const current = (await editor.json(path)).note;
  expect(current).toMatchObject({ project_id: null, revision: original.revision + 1 });
  const patch = (body: unknown) => editor.call(path, { method: "PATCH", body });
  const stale = await patch({ title: "Stale", project_id: original.project_id, expected_revision: original.revision });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: "CONFLICT", details: { note: current } } });
  for (const revision of [current.revision, undefined]) {
    const invalid = await patch({ content: "Rejected", project_id: project.id, expected_revision: revision });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect((await editor.json(path)).note).toEqual(current);
  }
  expect((await patch({ project_id: null, expected_revision: current.revision })).ok).toBe(true);
  expect((await patch({ content: "Legacy" })).ok).toBe(true);
  expect((await editor.json(path)).note).toMatchObject({ revision: current.revision + 2, content: "Legacy", project_id: null });
});
