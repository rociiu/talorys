import { describe, expect, it } from "vitest";
import { LANGUAGES, type Language } from "@talorys/shared";
import { translate } from "../src/lib/i18n/core";
import { DEFAULT_NOTE_TITLE, displayNoteTitle, isNoteDirty, normalizeSavedNoteTitle } from "../src/lib/noteTitle";

const makeT = (lang: Language) => (key: Parameters<typeof translate>[2], ...params: Parameters<typeof translate> extends [Language, string, unknown, ...infer P] ? P : never) =>
  translate(lang, lang, key, ...(params as []));

describe("note title data integrity", () => {
  it("keeps an existing Untitled note clean across all languages", () => {
    const note = { title: DEFAULT_NOTE_TITLE, content: "hello", project_id: null };
    expect(isNoteDirty(note, { title: DEFAULT_NOTE_TITLE, content: "hello", projectId: "" })).toBe(false);
    for (const lang of LANGUAGES) {
      const t = translate.bind(null, lang, lang);
      // Display presentation is localized, but persisted title state is untouched.
      expect(displayNoteTitle(note.title, t as never)).toBe(translate(lang, lang, "notes.untitled"));
      expect(isNoteDirty(note, { title: note.title, content: note.content, projectId: "" })).toBe(false);
    }
  });

  it.each([
    ["pl", "Bez tytułu"],
    ["ko", "제목 없음"],
    ["zh-CN", "无标题"],
    ["zh-TW", "未命名"],
  ] as const)("preserves a user-chosen title matching the %s default label (%s)", (lang, localizedDefault) => {
    expect(translate(lang, lang, "notes.untitled")).toBe(localizedDefault);

    // Intentionally saving the localized default string stores it verbatim, never as "Untitled".
    expect(normalizeSavedNoteTitle(localizedDefault)).toBe(localizedDefault);
    expect(normalizeSavedNoteTitle(`  ${localizedDefault}  `)).toBe(localizedDefault);

    // Opening a note whose persisted title equals the localized default does not mark it dirty.
    const note = { title: localizedDefault, content: "", project_id: null };
    expect(isNoteDirty(note, { title: localizedDefault, content: "", projectId: "" })).toBe(false);

    // Display keeps the user's actual title even when viewed in English or another language.
    for (const viewLang of LANGUAGES) {
      const t = makeT(viewLang) as never;
      expect(displayNoteTitle(localizedDefault, t)).toBe(localizedDefault);
    }
  });

  it("preserves established default-title behavior only for empty or whitespace-only titles", () => {
    expect(normalizeSavedNoteTitle("")).toBe(DEFAULT_NOTE_TITLE);
    expect(normalizeSavedNoteTitle("   \t\n  ")).toBe(DEFAULT_NOTE_TITLE);
    expect(normalizeSavedNoteTitle("  My note  ")).toBe("My note");
  });

  it("keeps dirty state and unsaved edits invariant across language switches", () => {
    const note = { title: DEFAULT_NOTE_TITLE, content: "Initial", project_id: null };
    const unsavedDraft = { title: "Bez tytułu", content: "Unsaved body", projectId: "" };

    const results = LANGUAGES.map(() => ({
      dirty: isNoteDirty(note, unsavedDraft),
      saved: normalizeSavedNoteTitle(unsavedDraft.title),
    }));

    for (const r of results) {
      expect(r.dirty).toBe(true);
      expect(r.saved).toBe("Bez tytułu");
    }
  });
});
