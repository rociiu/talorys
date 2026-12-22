import type { Note, Project } from "@talorys/shared";
import { type Database, ftsQuery, likePattern, newId, now } from "../database";
import { AppError, NotFoundError, ValidationError } from "../../api/errors";
import { DUE, stripUndefined } from "./tasks";

/**
 * Allocates the next globally monotonic note revision inside the active SQLite
 * transaction. Because the counter persists independently of `tal_notes` rows,
 * deleting and restoring a note from a backup can never reuse an earlier revision.
 */
export function allocateNoteRevision(db: Database): number {
  const row = db.one<{ revision: number }>(
    `UPDATE tal_note_revision_seq SET next_revision = next_revision + 1 WHERE id = 1 RETURNING next_revision - 1 AS revision`,
  );
  if (row) return row.revision;
  const next = Math.max(1, (db.one<{ max_rev: number | null }>(`SELECT max(revision) AS max_rev FROM tal_notes`)?.max_rev ?? 0) + 1);
  db.run(`INSERT INTO tal_note_revision_seq (id, next_revision) VALUES (1, ?)`, next + 1);
  return next;
}

export class NoteRepository {
  constructor(private readonly db: Database) {}

  list(opts: { q?: string; project_id?: string; limit?: number; offset?: number } = {}): Note[] {
    if (opts.q) return this.search(opts.q, opts.limit ?? 50, opts.project_id, opts.offset);
    const params: unknown[] = [];
    let where = "";
    if (opts.project_id) {
      where = "WHERE project_id = ?";
      params.push(opts.project_id);
    }
    return this.db.all<Note>(`SELECT * FROM tal_notes ${where} ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`, ...params, opts.limit ?? 500, opts.offset ?? 0);
  }

  search(q: string, limit = 20, projectId?: string, offset = 0): Note[] {
    const projectParams = projectId ? [projectId] : [];
    const match = ftsQuery(q);
    if (match) {
      return this.db.all<Note>(
        `SELECT n.* FROM tal_notes_fts f JOIN tal_notes n ON n.rowid = f.rowid
         WHERE tal_notes_fts MATCH ?${projectId ? " AND n.project_id = ?" : ""} ORDER BY bm25(tal_notes_fts, 2.0, 1.0), n.id LIMIT ? OFFSET ?`,
        match,
        ...projectParams,
        limit,
        offset,
      );
    }
    return this.db.all<Note>(
      `SELECT * FROM tal_notes WHERE (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')${projectId ? " AND project_id = ?" : ""} ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`,
      likePattern(q), likePattern(q), ...projectParams, limit, offset,
    );
  }

  get(id: string): Note | null {
    return this.db.one<Note>(`SELECT * FROM tal_notes WHERE id = ?`, id);
  }

  require(id: string): Note {
    const n = this.get(id);
    if (!n) throw new NotFoundError("Note not found");
    return n;
  }

  private assertProject(projectId?: string | null): void {
    if (projectId && !this.db.one("SELECT 1 FROM tal_projects WHERE id = ?", projectId)) {
      throw new ValidationError("Project does not exist.");
    }
  }

  create(input: { title: string; content?: string; project_id?: string | null }): Note {
    return this.db.transaction(() => {
      this.assertProject(input.project_id);
      const revision = allocateNoteRevision(this.db);
      const ts = now();
      const note: Note = {
        revision,
        id: newId(),
        title: input.title.trim(),
        content: input.content ?? "",
        project_id: input.project_id ?? null,
        created_at: ts,
        updated_at: ts,
      };
      this.db.run(
        `INSERT INTO tal_notes (id, revision, title, content, project_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        note.id, note.revision, note.title, note.content, note.project_id, note.created_at, note.updated_at,
      );
      return note;
    });
  }

  update(id: string, patch: { title?: string; content?: string; project_id?: string | null }, expectedRevision?: number): Note {
    // All reads, revision allocation, and writes commit atomically on the same Durable Object.
    return this.db.transaction(() => {
      const existing = this.require(id);
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new AppError("CONFLICT", "This note changed elsewhere.", { note: existing });
      }
      // A concurrent project deletion detaches the note and bumps its revision.
      // Return that version before validating the stale editor's old project.
      this.assertProject(patch.project_id);
      const revision = allocateNoteRevision(this.db);
      const next = { ...existing, ...stripUndefined(patch), updated_at: now(), revision };
      this.db.run(
        `UPDATE tal_notes SET revision = ?, title = ?, content = ?, project_id = ?, updated_at = ? WHERE id = ?`,
        next.revision, next.title, next.content, next.project_id, next.updated_at, id,
      );
      return next;
    });
  }

  delete(id: string): void {
    this.require(id);
    this.db.transaction(() => {
      this.db.run(`DELETE FROM tal_note_files WHERE note_id = ?`, id);
      this.db.run(`DELETE FROM tal_notes WHERE id = ?`, id);
    });
  }
}

export class ProjectRepository {
  constructor(private readonly db: Database) {}

  list(opts: { status?: string } = {}): Project[] {
    if (opts.status) {
      return this.db.all<Project>(`SELECT * FROM tal_projects WHERE status = ? ORDER BY updated_at DESC`, opts.status);
    }
    return this.db.all<Project>(`SELECT * FROM tal_projects ORDER BY status = 'archived', updated_at DESC`);
  }

  dashboard(nowIso: string, soonEnd: string, limit = 3): import("@talorys/shared").TodayProject[] {
    return this.db.all<import("@talorys/shared").TodayProject>(
      `SELECT p.*,
        (SELECT count(*) FROM tal_tasks t WHERE t.project_id = p.id AND t.status != 'done') AS open_tasks,
        (SELECT count(*) FROM tal_tasks t WHERE t.project_id = p.id AND t.status != 'done' AND ${DUE} < ?) AS overdue_tasks,
        (SELECT count(*) FROM tal_tasks t WHERE t.project_id = p.id AND t.status != 'done' AND ${DUE} >= ? AND ${DUE} < ?) AS due_soon_tasks,
        (SELECT t.due_at FROM tal_tasks t WHERE t.project_id = p.id AND t.status != 'done' AND t.due_at IS NOT NULL
          ORDER BY ${DUE}, t.due_at LIMIT 1) AS next_due_at,
        max(p.updated_at,
          coalesce((SELECT max(t.updated_at) FROM tal_tasks t WHERE t.project_id = p.id), ''),
          coalesce((SELECT max(n.updated_at) FROM tal_notes n WHERE n.project_id = p.id), '')) AS last_activity_at
       FROM tal_projects p WHERE p.status = 'active'
       ORDER BY open_tasks = 0, overdue_tasks DESC, next_due_at IS NULL,
         (SELECT min(${DUE}) FROM tal_tasks t WHERE t.project_id = p.id AND t.status != 'done' AND t.due_at IS NOT NULL) ASC,
         last_activity_at DESC
       LIMIT ?`,
      nowIso, nowIso, soonEnd, limit,
    );
  }

  get(id: string): Project | null {
    return this.db.one<Project>(`SELECT * FROM tal_projects WHERE id = ?`, id);
  }

  require(id: string): Project {
    const p = this.get(id);
    if (!p) throw new NotFoundError("Project not found");
    return p;
  }

  resolve(ref: string): Project | null {
    return (
      this.get(ref) ??
      this.db.one<Project>(`SELECT * FROM tal_projects WHERE lower(name) = lower(?)`, ref.trim()) ??
      null
    );
  }

  create(input: { name: string; description?: string; status?: Project["status"] }): Project {
    const ts = now();
    const project: Project = {
      id: newId(),
      name: input.name.trim(),
      description: input.description ?? "",
      status: input.status ?? "active",
      created_at: ts,
      updated_at: ts,
    };
    this.db.run(
      `INSERT INTO tal_projects (id, name, description, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      project.id, project.name, project.description, project.status, project.created_at, project.updated_at,
    );
    return project;
  }

  update(id: string, patch: { name?: string; description?: string; status?: Project["status"] }): Project {
    const existing = this.require(id);
    const next = { ...existing, ...stripUndefined(patch), updated_at: now() };
    this.db.run(
      `UPDATE tal_projects SET name = ?, description = ?, status = ?, updated_at = ? WHERE id = ?`,
      next.name, next.description, next.status, next.updated_at, id,
    );
    return next;
  }

  delete(id: string): void {
    this.require(id);
    this.db.transaction(() => {
      this.db.run(`UPDATE tal_tasks SET project_id = NULL WHERE project_id = ?`, id);
      const affected = this.db.all<{ id: string }>(`SELECT id FROM tal_notes WHERE project_id = ?`, id);
      for (const note of affected) {
        const revision = allocateNoteRevision(this.db);
        this.db.run(`UPDATE tal_notes SET revision = ?, project_id = NULL WHERE id = ?`, revision, note.id);
      }
      this.db.run(`DELETE FROM tal_project_files WHERE project_id = ?`, id);
      this.db.run(`DELETE FROM tal_projects WHERE id = ?`, id);
    });
  }
}
