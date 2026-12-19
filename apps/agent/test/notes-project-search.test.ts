import { describe, expect, it } from "vitest";
import { BACKUP_FORMAT, type Note } from "@talorys/shared";
import { MIGRATIONS, migrate } from "../src/db/migrations";
import { NoteRepository } from "../src/db/repositories/notes";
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
  const first = await patch(note.revision, "newer");
  expect(first.ok).toBe(true);
  const updated = ((await first.json()) as { note: Note }).note;
  expect(updated.revision).toBeGreaterThan(note.revision);
  const stale = await patch(note.revision, "original");
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { details: { note: { content: "newer", revision: updated.revision } } } });
  expect((await c.json(path)).note.content).toBe("newer");
  expect((await patch(updated.revision, "merged")).ok).toBe(true);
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

describe("monotonic note revisions prevent ABA reuse across delete and backup restore", () => {
  it("rejects a stale editor after delete and backup restore, never reuses revisions, and accepts current or legacy writes", async () => {
    const owner = await loggedIn();
    const editor = await loggedIn();

    // 1-2. Create a note and load it in a simulated editor.
    const { note: created } = await owner.json("/api/notes", {
      method: "POST",
      body: { title: "Travel plan", content: "v1 original" },
    });
    const path = `/api/notes/${created.id}`;
    const staleLoaded = (await editor.json(path)).note;
    expect(staleLoaded.revision).toBeGreaterThanOrEqual(1);

    // 3-4. Another client updates the note and exports a backup containing the updated note.
    const updatedRes = await owner.json(path, {
      method: "PATCH",
      body: { title: "Travel plan", content: "v2 updated", expected_revision: staleLoaded.revision },
    });
    const updated = updatedRes.note;
    expect(updated.revision).toBeGreaterThan(staleLoaded.revision);
    const backup = await owner.json("/api/export");
    expect(backup.data.notes.some((n: { id: string; content: string }) => n.id === created.id && n.content === "v2 updated")).toBe(true);

    // 5-6. Delete the note and restore it from backup (even if backup payload tries to spoof an old revision).
    expect((await owner.call(path, { method: "DELETE" })).ok).toBe(true);
    const spoofedBackup = {
      ...backup,
      data: {
        ...backup.data,
        notes: backup.data.notes.map((n: Record<string, unknown>) =>
          n.id === created.id ? { ...n, revision: staleLoaded.revision } : n,
        ),
      },
    };
    expect((await owner.call("/api/import", { method: "POST", body: spoofedBackup })).ok).toBe(true);
    const restored = (await owner.json(path)).note;
    expect(restored).toMatchObject({ id: created.id, title: "Travel plan", content: "v2 updated" });
    expect(restored.revision).toBeGreaterThan(updated.revision);

    // 7-8. Original stale editor submits its original expected_revision -> HTTP 409, no overwrite.
    const stalePatch = await editor.call(path, {
      method: "PATCH",
      body: { title: "Stale title", content: "stale overwrite", expected_revision: staleLoaded.revision },
    });
    expect(stalePatch.status).toBe(409);
    expect(await stalePatch.json()).toMatchObject({
      error: { code: "CONFLICT", details: { note: restored } },
    });
    expect((await owner.json(path)).note).toEqual(restored);

    // Repeated delete/restore cycles never reuse any previously issued revision.
    const seenRevisions = new Set<number>([staleLoaded.revision, updated.revision, restored.revision]);
    let latest = restored;
    for (let i = 0; i < 3; i++) {
      expect((await owner.call(path, { method: "DELETE" })).ok).toBe(true);
      expect((await owner.call("/api/import", { method: "POST", body: backup })).ok).toBe(true);
      const nextRestored = (await owner.json(path)).note;
      expect(seenRevisions.has(nextRestored.revision)).toBe(false);
      expect(nextRestored.revision).toBeGreaterThan(latest.revision);
      seenRevisions.add(nextRestored.revision);
      latest = nextRestored;
    }
    for (const oldRev of seenRevisions) {
      if (oldRev === latest.revision) continue;
      const rejected = await editor.call(path, {
        method: "PATCH",
        body: { content: `stale-${oldRev}`, expected_revision: oldRev },
      });
      expect(rejected.status).toBe(409);
    }

    // Editor using the restored note's current revision saves successfully.
    const savedRes = await editor.call(path, {
      method: "PATCH",
      body: { content: "merged after restore", expected_revision: latest.revision },
    });
    expect(savedRes.ok).toBe(true);
    const saved = ((await savedRes.json()) as { note: Note }).note;
    expect(saved.content).toBe("merged after restore");
    expect(saved.revision).toBeGreaterThan(latest.revision);

    // Legacy unconditional PATCH still succeeds and advances revision.
    const legacyRes = await editor.call(path, {
      method: "PATCH",
      body: { content: "legacy update" },
    });
    expect(legacyRes.ok).toBe(true);
    const legacy = ((await legacyRes.json()) as { note: Note }).note;
    expect(legacy.content).toBe("legacy update");
    expect(legacy.revision).toBeGreaterThan(saved.revision);
  });

  it("advances revisions on newer backup imports and preserves revisions on older or identical imports", async () => {
    const owner = await loggedIn();
    const { note } = await owner.json("/api/notes", {
      method: "POST",
      body: { title: "Import merge", content: "initial" },
    });
    const path = `/api/notes/${note.id}`;
    const baseTime = Date.parse(note.updated_at);
    const makeBackup = (content: string, updatedAtMs: number) => ({
      format: BACKUP_FORMAT,
      version: 1,
      exported_at: new Date().toISOString(),
      data: {
        notes: [
          {
            id: note.id,
            title: note.title,
            content,
            project_id: null,
            created_at: note.created_at,
            updated_at: new Date(updatedAtMs).toISOString(),
          },
        ],
      },
    });

    // Identical and older backup imports leave note content and revision untouched.
    const seqBeforeNoop = await inAgent(({ services: s }) =>
      s.db.one<{ next_revision: number }>(`SELECT next_revision FROM tal_note_revision_seq WHERE id = 1`)!.next_revision,
    );
    expect((await owner.call("/api/import", { method: "POST", body: makeBackup("identical", baseTime) })).ok).toBe(true);
    expect((await owner.call("/api/import", { method: "POST", body: makeBackup("older", baseTime - 60_000) })).ok).toBe(true);
    expect((await owner.json(path)).note).toEqual(note);
    const seqAfterNoop = await inAgent(({ services: s }) =>
      s.db.one<{ next_revision: number }>(`SELECT next_revision FROM tal_note_revision_seq WHERE id = 1`)!.next_revision,
    );
    expect(seqAfterNoop).toBe(seqBeforeNoop);

    // Newer backup import updates the note and advances its revision.
    expect((await owner.call("/api/import", { method: "POST", body: makeBackup("newer backup", baseTime + 60_000) })).ok).toBe(true);
    const imported = (await owner.json(path)).note;
    expect(imported.content).toBe("newer backup");
    expect(imported.revision).toBeGreaterThan(note.revision);
    expect((await owner.call(path, { method: "PATCH", body: { content: "stale", expected_revision: note.revision } })).status).toBe(409);
  });

  it("advances revisions only for notes belonging to a deleted project", async () => {
    const owner = await loggedIn();
    const { project } = await owner.json("/api/projects", { method: "POST", body: { name: "Detach test" } });
    const { note: attached1 } = await owner.json("/api/notes", { method: "POST", body: { title: "Attached 1", project_id: project.id } });
    const { note: attached2 } = await owner.json("/api/notes", { method: "POST", body: { title: "Attached 2", project_id: project.id } });
    const { note: unrelated } = await owner.json("/api/notes", { method: "POST", body: { title: "Unrelated" } });

    expect((await owner.call(`/api/projects/${project.id}`, { method: "DELETE" })).ok).toBe(true);

    const after1 = (await owner.json(`/api/notes/${attached1.id}`)).note;
    const after2 = (await owner.json(`/api/notes/${attached2.id}`)).note;
    const afterUnrelated = (await owner.json(`/api/notes/${unrelated.id}`)).note;
    expect(after1.project_id).toBeNull();
    expect(after2.project_id).toBeNull();
    expect(after1.revision).toBeGreaterThan(attached1.revision);
    expect(after2.revision).toBeGreaterThan(attached2.revision);
    expect(after1.revision).not.toBe(after2.revision);
    expect(afterUnrelated).toEqual(unrelated);
  });

  it("migrates v16 databases safely and keeps monotonic allocation across service reinitialization", async () => {
    await inAgent(({ services: s }) => {
      const db = s.db;
      const legacyZeroId = crypto.randomUUID();
      const legacyHighId = crypto.randomUUID();
      const ts = new Date().toISOString();
      const savedSchema = db.one<{ version: number }>(`SELECT version FROM tal_schema WHERE id = 1`)!.version;
      const savedSeq = db.one<{ next_revision: number }>(`SELECT next_revision FROM tal_note_revision_seq WHERE id = 1`)!.next_revision;
      const highRev = savedSeq + 50;
      try {
        // Simulate a v16 database prior to migration 17.
        db.run(`DROP TABLE tal_note_revision_seq`);
        db.run(`UPDATE tal_schema SET version = 16 WHERE id = 1`);
        db.run(
          `INSERT INTO tal_notes (id, revision, title, content, project_id, created_at, updated_at) VALUES (?, 0, 'Legacy 0', 'v0', NULL, ?, ?)`,
          legacyZeroId, ts, ts,
        );
        db.run(
          `INSERT INTO tal_notes (id, revision, title, content, project_id, created_at, updated_at) VALUES (?, ?, 'Legacy high', 'vHigh', NULL, ?, ?)`,
          legacyHighId, highRev, ts, ts,
        );

        // Apply migration 17 (and verify idempotency on re-run).
        expect(migrate(db, MIGRATIONS)).toBe(MIGRATIONS.at(-1)!.version);
        expect(migrate(db, MIGRATIONS)).toBe(MIGRATIONS.at(-1)!.version);

        // Existing note revisions remain intact; allocator starts above max(revision).
        const repo1 = new NoteRepository(db);
        expect(repo1.require(legacyZeroId).revision).toBe(0);
        expect(repo1.require(legacyHighId).revision).toBe(highRev);

        const created = repo1.create({ title: "Post-migration" });
        expect(created.revision).toBe(highRev + 1);

        // Simulate Durable Object restart / service reinitialization over the same SQLite storage.
        const repo2 = new NoteRepository(db);
        const updatedLegacy = repo2.update(legacyZeroId, { content: "upgraded" }, 0);
        expect(updatedLegacy.revision).toBe(highRev + 2);
        repo2.delete(created.id);
        const createdAfterRestart = repo2.create({ title: "After restart" });
        expect(createdAfterRestart.revision).toBe(highRev + 3);
        repo2.delete(createdAfterRestart.id);
      } finally {
        db.run(`DELETE FROM tal_notes WHERE id IN (?, ?)`, legacyZeroId, legacyHighId);
        // Ensure schema version is restored if anything failed mid-test.
        if (db.one<{ version: number }>(`SELECT version FROM tal_schema WHERE id = 1`)?.version !== savedSchema) {
          migrate(db, MIGRATIONS);
        }
      }
    });
  });

  it("rolls back note content and revision allocator atomically when a transaction fails", async () => {
    const owner = await loggedIn();
    const { note } = await owner.json("/api/notes", {
      method: "POST",
      body: { title: "Rollback target", content: "committed" },
    });
    const path = `/api/notes/${note.id}`;
    const seqBefore = await inAgent(({ services: s }) =>
      s.db.one<{ next_revision: number }>(`SELECT next_revision FROM tal_note_revision_seq WHERE id = 1`)!.next_revision,
    );

    // 1. Failed backup import (invalid settings after updating the note inside the same transaction) rolls back both note and allocator.
    const badImport = await owner.call("/api/import", {
      method: "POST",
      body: {
        format: BACKUP_FORMAT,
        version: 1,
        exported_at: new Date().toISOString(),
        data: {
          notes: [
            {
              id: note.id,
              title: "Rolled back title",
              content: "should not commit",
              project_id: null,
              created_at: note.created_at,
              updated_at: new Date(Date.parse(note.updated_at) + 60_000).toISOString(),
            },
          ],
          settings: { timezone: "Not/A_Real_Timezone" },
        },
      },
    });
    expect(badImport.status).toBe(400);
    expect((await owner.json(path)).note).toEqual(note);
    const seqAfterBadImport = await inAgent(({ services: s }) =>
      s.db.one<{ next_revision: number }>(`SELECT next_revision FROM tal_note_revision_seq WHERE id = 1`)!.next_revision,
    );
    expect(seqAfterBadImport).toBe(seqBefore);

    // 2. Aborted direct transaction rolls back both the note update and sequence increment.
    await inAgent(({ services: s }) => {
      expect(() =>
        s.db.transaction(() => {
          s.notes.update(note.id, { content: "ephemeral" }, note.revision);
          throw new Error("simulated crash");
        }),
      ).toThrow("simulated crash");
      expect(s.notes.require(note.id)).toEqual(note);
      const seqAfterAbort = s.db.one<{ next_revision: number }>(`SELECT next_revision FROM tal_note_revision_seq WHERE id = 1`)!.next_revision;
      expect(seqAfterAbort).toBe(seqBefore);
    });
  });
});
