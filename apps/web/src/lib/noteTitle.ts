import type { Note } from "@talorys/shared";
import type { I18n } from "./i18n";

export type NoteDraft = Pick<Note, "title" | "content" | "project_id">;
/** A returning editor waits for the last navigation write. Only failed writes retain their draft. */
export type NoteDrafts = Map<string, Promise<NoteDraft | null>>;

/** Fixed persisted title used when a note is created or saved with an empty title. */
export const DEFAULT_NOTE_TITLE = "Untitled";

/** Returns the persisted title to store: trimmed user input, or DEFAULT_NOTE_TITLE only when empty. */
export function normalizeSavedNoteTitle(rawTitle: string): string {
  return rawTitle.trim() || DEFAULT_NOTE_TITLE;
}

/** True only when the persisted title is the fixed default title sentinel. */
export function isDefaultNoteTitle(storedTitle: string): boolean {
  return storedTitle === DEFAULT_NOTE_TITLE;
}

/** Presentation-only title for lists and dialogs; never used as editable/persisted state. */
export function displayNoteTitle(storedTitle: string, t: I18n["t"]): string {
  return isDefaultNoteTitle(storedTitle) ? t("notes.untitled") : storedTitle;
}

/** Pure dirty check against the persisted note, completely independent of the active UI language. */
export function isNoteDirty(
  note: Pick<Note, "title" | "content" | "project_id"> | null,
  draft: { title: string; content: string; projectId: string },
): boolean {
  if (!note) return false;
  const savedTitle = normalizeSavedNoteTitle(draft.title);
  return savedTitle !== note.title || draft.content !== note.content || draft.projectId !== (note.project_id ?? "");
}
