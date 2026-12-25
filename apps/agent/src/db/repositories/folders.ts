import { FILE_LIMITS, type Folder } from "@talorys/shared";
import { type Database, newId, now } from "../database";
import { AppError, NotFoundError, ValidationError } from "../../api/errors";

interface FolderRow {
  id: string;
  parent_id: string | null;
  name: string;
  name_key: string;
  revision: number;
  created_at: string;
  updated_at: string;
  file_count?: number;
  subfolder_count?: number;
}

/** Allocates a monotonically increasing revision inside the current transaction (ABA defense). */
export function allocateFileRevision(db: Database): number {
  const row = db.one<{ revision: number }>(
    `UPDATE tal_file_revision_seq SET next_revision = next_revision + 1 WHERE id = 1 RETURNING next_revision - 1 AS revision`,
  );
  if (row) return row.revision;
  const maxFile = db.one<{ m: number | null }>(`SELECT max(revision) AS m FROM tal_files`)?.m ?? 0;
  const maxFolder = db.one<{ m: number | null }>(`SELECT max(revision) AS m FROM tal_folders`)?.m ?? 0;
  const next = Math.max(1, Math.max(maxFile, maxFolder) + 1);
  db.run(`INSERT OR REPLACE INTO tal_file_revision_seq (id, next_revision) VALUES (1, ?)`, next + 1);
  return next;
}

export function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function present(row: FolderRow): Folder {
  return {
    id: row.id,
    parent_id: row.parent_id,
    name: row.name,
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(row.file_count !== undefined ? { file_count: row.file_count } : {}),
    ...(row.subfolder_count !== undefined ? { subfolder_count: row.subfolder_count } : {}),
  };
}

export class FolderRepository {
  constructor(private readonly db: Database) {}

  list(parentId?: string | null): Folder[] {
    const filterParent = parentId !== undefined;
    const rows = filterParent
      ? parentId === null
        ? this.db.all<FolderRow>(
            `SELECT f.*,
               (SELECT count(*) FROM tal_files fi WHERE fi.folder_id = f.id AND fi.state = 'active') AS file_count,
               (SELECT count(*) FROM tal_folders sub WHERE sub.parent_id = f.id) AS subfolder_count
             FROM tal_folders f
             WHERE f.parent_id IS NULL
             ORDER BY f.name_key ASC, f.id ASC`,
          )
        : this.db.all<FolderRow>(
            `SELECT f.*,
               (SELECT count(*) FROM tal_files fi WHERE fi.folder_id = f.id AND fi.state = 'active') AS file_count,
               (SELECT count(*) FROM tal_folders sub WHERE sub.parent_id = f.id) AS subfolder_count
             FROM tal_folders f
             WHERE f.parent_id = ?
             ORDER BY f.name_key ASC, f.id ASC`,
            parentId,
          )
      : this.db.all<FolderRow>(
          `SELECT f.*,
             (SELECT count(*) FROM tal_files fi WHERE fi.folder_id = f.id AND fi.state = 'active') AS file_count,
             (SELECT count(*) FROM tal_folders sub WHERE sub.parent_id = f.id) AS subfolder_count
           FROM tal_folders f
           ORDER BY f.name_key ASC, f.id ASC`,
        );
    return rows.map(present);
  }

  get(id: string): Folder | null {
    const row = this.db.one<FolderRow>(
      `SELECT f.*,
         (SELECT count(*) FROM tal_files fi WHERE fi.folder_id = f.id AND fi.state = 'active') AS file_count,
         (SELECT count(*) FROM tal_folders sub WHERE sub.parent_id = f.id) AS subfolder_count
       FROM tal_folders f WHERE f.id = ?`,
      id,
    );
    return row ? present(row) : null;
  }

  require(id: string): Folder {
    const f = this.get(id);
    if (!f) throw new NotFoundError("Folder not found.");
    return f;
  }

  /** Returns the ancestor chain from root-most folder down to `folderId`. */
  ancestors(folderId: string | null): { id: string; name: string }[] {
    if (!folderId) return [];
    const chain: { id: string; name: string }[] = [];
    const seen = new Set<string>();
    let cursor: string | null = folderId;
    while (cursor && chain.length <= FILE_LIMITS.maxFolderDepth + 1) {
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const row: { id: string; parent_id: string | null; name: string } | null = this.db.one(
        `SELECT id, parent_id, name FROM tal_folders WHERE id = ?`,
        cursor,
      );
      if (!row) break;
      chain.push({ id: row.id, name: row.name });
      cursor = row.parent_id;
    }
    return chain.reverse();
  }

  depth(folderId: string | null): number {
    return this.ancestors(folderId).length;
  }

  /** Maximum subtree height rooted at `folderId` (0 if leaf). */
  private subtreeHeight(folderId: string): number {
    const row = this.db.one<{ max_d: number | null }>(
      `WITH RECURSIVE tree(id, d) AS (
         SELECT id, 0 FROM tal_folders WHERE id = ?
         UNION ALL
         SELECT f.id, t.d + 1 FROM tal_folders f JOIN tree t ON f.parent_id = t.id WHERE t.d < ?
       )
       SELECT max(d) AS max_d FROM tree`,
      folderId,
      FILE_LIMITS.maxFolderDepth + 2,
    );
    return row?.max_d ?? 0;
  }

  private assertUniqueSibling(parentId: string | null, nameKey: string, excludeId?: string): void {
    const existing = excludeId
      ? this.db.one(
          `SELECT id FROM tal_folders WHERE coalesce(parent_id, '') = coalesce(?, '') AND name_key = ? AND id <> ?`,
          parentId,
          nameKey,
          excludeId,
        )
      : this.db.one(
          `SELECT id FROM tal_folders WHERE coalesce(parent_id, '') = coalesce(?, '') AND name_key = ?`,
          parentId,
          nameKey,
        );
    if (existing) {
      throw new AppError("CONFLICT", "A folder with that name already exists here.", undefined, undefined, "FILES_FOLDER_NAME_EXISTS");
    }
  }

  create(input: { name: string; parent_id?: string | null; id?: string; created_at?: string; updated_at?: string }): Folder {
    return this.db.transaction(() => {
      const parentId = input.parent_id ?? null;
      if (parentId) {
        this.require(parentId);
        if (this.depth(parentId) >= FILE_LIMITS.maxFolderDepth) {
          throw new ValidationError(
            `Folders can be nested at most ${FILE_LIMITS.maxFolderDepth} levels deep.`,
            { max: FILE_LIMITS.maxFolderDepth },
            "FILES_FOLDER_DEPTH",
          );
        }
      }
      const name = input.name.trim();
      const nameKey = normalizeNameKey(name);
      this.assertUniqueSibling(parentId, nameKey);
      const revision = allocateFileRevision(this.db);
      const ts = now();
      const id = input.id ?? newId();
      this.db.run(
        `INSERT INTO tal_folders (id, parent_id, name, name_key, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        parentId,
        name,
        nameKey,
        revision,
        input.created_at ?? ts,
        input.updated_at ?? ts,
      );
      return this.require(id);
    });
  }

  update(id: string, patch: { name?: string; parent_id?: string | null; expected_revision: number }): Folder {
    return this.db.transaction(() => {
      const existing = this.require(id);
      if (existing.revision !== patch.expected_revision) {
        throw new AppError("CONFLICT", "This folder changed elsewhere.", { folder: existing }, undefined, "FILES_REVISION_CONFLICT");
      }
      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      const nextParent = patch.parent_id !== undefined ? patch.parent_id : existing.parent_id;

      if (nextParent !== null) {
        if (nextParent === id) {
          throw new AppError("CONFLICT", "A folder cannot be moved into itself.", undefined, undefined, "FILES_FOLDER_CYCLE");
        }
        this.require(nextParent);
        // Prevent cycles: nextParent must not be a descendant of id.
        const chain = this.ancestors(nextParent);
        if (chain.some((a) => a.id === id)) {
          throw new AppError("CONFLICT", "A folder cannot be moved into one of its subfolders.", undefined, undefined, "FILES_FOLDER_CYCLE");
        }
        const newDepth = chain.length + 1 + this.subtreeHeight(id);
        if (newDepth > FILE_LIMITS.maxFolderDepth) {
          throw new ValidationError(
            `Moving this folder would exceed the maximum folder depth of ${FILE_LIMITS.maxFolderDepth}.`,
            { max: FILE_LIMITS.maxFolderDepth },
            "FILES_FOLDER_DEPTH",
          );
        }
      }

      const nameKey = normalizeNameKey(nextName);
      this.assertUniqueSibling(nextParent, nameKey, id);
      const revision = allocateFileRevision(this.db);
      this.db.run(
        `UPDATE tal_folders SET parent_id = ?, name = ?, name_key = ?, revision = ?, updated_at = ? WHERE id = ?`,
        nextParent,
        nextName,
        nameKey,
        revision,
        now(),
        id,
      );
      return this.require(id);
    });
  }

  deleteEmpty(id: string, expectedRevision: number): void {
    this.db.transaction(() => {
      const existing = this.require(id);
      if (existing.revision !== expectedRevision) {
        throw new AppError("CONFLICT", "This folder changed elsewhere.", { folder: existing }, undefined, "FILES_REVISION_CONFLICT");
      }
      const subCount = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_folders WHERE parent_id = ?`, id)?.n ?? 0;
      const fileCount = this.db.one<{ n: number }>(`SELECT count(*) AS n FROM tal_files WHERE folder_id = ? AND state IN ('active','trashed','missing')`, id)?.n ?? 0;
      if (subCount > 0 || fileCount > 0) {
        throw new AppError("CONFLICT", "Only empty folders can be deleted.", { subfolders: subCount, files: fileCount }, undefined, "FILES_FOLDER_NOT_EMPTY");
      }
      this.db.run(`DELETE FROM tal_folders WHERE id = ?`, id);
    });
  }
}
