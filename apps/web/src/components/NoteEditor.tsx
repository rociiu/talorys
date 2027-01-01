import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FILE_NOTE_LINK_SCHEME, type EntityFileLink, type Note, type Project } from "@talorys/shared";
import { ArrowLeft, ChevronDown, Crosshair, Eye, FoldHorizontal, FolderKanban, Keyboard, ListTodo, Paperclip, Pencil, Trash2, UnfoldHorizontal } from "lucide-react";
import { Markdown } from "./Markdown";
import { WriterEditor, type WriterHandle, taskStats, toggleTaskLine } from "./WriterEditor";
import { Badge, Button, ConfirmDialog, ErrorNotice, Spinner } from "./ui";
import { keys, useApiMutation, useProjects } from "../hooks/queries";
import { fileKeys, useEntityFiles, useFileCapability } from "../hooks/files";
import { FileAttachmentList } from "./files/FileAttachmentList";
import { FilePicker, type PickedFileRef } from "./files/FilePicker";
import { api, ApiError } from "../lib/api";
import { cn, relativeTime } from "../lib/utils";
import { useSession } from "../hooks/session";
import { useToast } from "../hooks/toast";
import { type NoteDraft, displayNoteTitle, isNoteDirty, normalizeSavedNoteTitle } from "../lib/noteTitle";
import { i18nNow, useI18n } from "../lib/i18n";

/** Milliseconds to wait before autosaving: quick normally, backing off to a minute while saves keep failing. */
export function autosaveDelay(failures: number): number {
  return Math.min(1000 * 2 ** failures, 60_000);
}

function readStoredFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeStoredFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {}
}

function conflictingNote(error: unknown, id: string): Note | undefined {
  if (!(error instanceof ApiError) || error.status !== 409) return;
  const current = (error.details as { note?: Note } | undefined)?.note;
  return current?.id === id ? current : undefined;
}

// An unchanged project assignment follows a concurrent move or deletion.
// Restoring the text must not also restore the deleted project ID.
function conflictDraft(local: NoteDraft, project: Note["project_id"] | undefined, current: Note): NoteDraft {
  return local.project_id === project ? { ...local, project_id: current.project_id } : local;
}

export function NoteEditor({ id, onBack }: { id: string; onBack: () => void }) {
  const { t } = useI18n();
  const projects = useProjects();
  const fileCap = useFileCapability();
  const noteFiles = useEntityFiles("note", id, !!fileCap.data?.configured);
  const [pickerOpen, setPickerOpen] = useState(false);
  const { noteDrafts: drafts } = useSession();
  const toast = useToast();
  const revision = useRef(0);
  const [recovery, setRecovery] = useState<NoteDraft | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [projectId, setProjectId] = useState("");
  const [mode, setMode] = useState<"edit" | "preview">(() => (new URLSearchParams(location.search).get("edit") ? "edit" : "preview"));
  const [focusMode, setFocusMode] = useState(() => readStoredFlag("talorys.notes.focus"));
  const [wideMode, setWideMode] = useState(() => readStoredFlag("talorys.notes.wide"));
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<WriterHandle>(null);
  const shortcutsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!shortcutsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!shortcutsRef.current?.contains(e.target as Node)) setShortcutsOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShortcutsOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [shortcutsOpen]);

  useEffect(() => {
    writeStoredFlag("talorys.notes.focus", focusMode);
  }, [focusMode]);

  useEffect(() => {
    writeStoredFlag("talorys.notes.wide", wideMode);
  }, [wideMode]);

  useEffect(() => {
    // Ignore a superseded load: a late response must not overwrite what the owner already typed.
    let stale = false;
    const load = async () => {
      const draft = await drafts.get(id);
      if (stale) return;
      if (draft) setRecovery(draft);
      try {
        const r = await api<{ note: Note }>(`/notes/${id}`);
        if (stale) return;
        revision.current = r.note.revision;
        setNote(r.note);
        setTitle(r.note.title);
        setContent(r.note.content);
        setProjectId(r.note.project_id ?? "");
        if (!r.note.content) setMode("edit");
      } catch (error) {
        if (!stale) setLoadError(error);
      }
    };
    void load();
    return () => {
      stale = true;
    };
  }, [id, drafts]);

  // If the note's assigned project is deleted while the editor is open, clear it so autosave stays valid.
  useEffect(() => {
    if (!projectId || !projects.isSuccess) return;
    if (!projects.data?.some((p) => p.id === projectId)) {
      setProjectId("");
      setNote((prev) => (prev && prev.project_id === projectId ? { ...prev, project_id: null } : prev));
    }
  }, [projectId, projects.isSuccess, projects.data]);

  // Keep the persisted title as the source of truth: trim whitespace and only fall back to
  // DEFAULT_NOTE_TITLE when empty, never by comparing against localized text.
  const savedTitle = normalizeSavedNoteTitle(title);
  // Reverting to the acknowledged note still needs a write if a different edit is in flight.
  const [saving, setSaving] = useState<Pick<Note, "title" | "content" | "project_id"> | null>(null);
  const draft = { title, content, projectId };
  const dirty = isNoteDirty(note, draft) || isNoteDirty(saving, draft);
  const canAutosave = !recovery && dirty;
  const hasUnsavedChanges = !!recovery || dirty;
  const body = { title: savedTitle, content, project_id: projectId || null };

  const saveFailures = useRef(0);
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const queueSave = useCallback(
    (nextBody: typeof body) => {
      const request = saveQueue.current.catch(() => {}).then(async () => {
        // Read at dispatch, so a navigation flush follows the prior acknowledgement.
        const result = await api<{ note: Note }>(`/notes/${id}`, {
          method: "PATCH", body: { ...nextBody, expected_revision: revision.current },
        });
        revision.current = result.note.revision;
        return result;
      });
      saveQueue.current = request;
      return request;
    },
    [id],
  );
  // Quiet: autosave retries by itself, so the failure is a status in the toolbar, not a toast per attempt.
  const save = useApiMutation(() => {
    setSaving(body);
    return queueSave(body);
  }, {
    invalidate: [["notes"], keys.today],
    quiet: true,
    onError: (error) => {
      setSaving(null);
      const current = conflictingNote(error, id);
      if (current) {
        saveFailures.current = 0;
        setRecovery(conflictDraft(pending.current.body, pending.current.project, current));
        void qc.invalidateQueries({ queryKey: keys.projects });
        setNote(current);
        setTitle(current.title);
        setContent(current.content);
        setProjectId(current.project_id ?? "");
        return;
      }
      saveFailures.current++;
    },
    onSuccess: (r) => {
      setSaving(null);
      saveFailures.current = 0;
      setNote(r.note);
    },
  });

  // Flush pending edits when leaving the note (switching notes or pages) before autosave fires.
  const latest = { canAutosave, body, project: note?.project_id };
  const pending = useRef(latest);
  pending.current = latest;
  const deleted = useRef(false);
  const qc = useQueryClient();
  useEffect(
    () => () => {
      if (!pending.current.canAutosave || deleted.current) return;
      const { body: snapshot, project } = pending.current;
      const flush: Promise<NoteDraft | null> = queueSave(snapshot).then(
        () => {
          if (drafts.get(id) !== flush) return null;
          drafts.delete(id);
          void qc.invalidateQueries({ queryKey: ["notes"] });
          void qc.invalidateQueries({ queryKey: keys.today });
          return null;
        },
        (error: unknown) => {
          if (drafts.get(id) !== flush) return null;
          toast(i18nNow().t("notes.draftKept"), "error");
          const current = conflictingNote(error, id);
          if (current) void qc.invalidateQueries({ queryKey: keys.projects });
          return current ? conflictDraft(snapshot, project, current) : snapshot;
        },
      );
      drafts.set(id, flush);
    },
    [id, qc, queueSave, drafts, toast],
  );

  // Keep the conflict draft while navigating. Only explicit recovery can
  // advance the revision to the server version displayed alongside it.
  useEffect(() => {
    if (recovery) drafts.set(id, Promise.resolve(recovery));
  }, [recovery, drafts, id]);

  // Autosave shortly after typing stops.
  const saveRef = useRef(save);
  saveRef.current = save;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Every draft change resets the debounce timer.
  useEffect(() => {
    if (!canAutosave || save.isPending) return;
    const t = setTimeout(() => saveRef.current.mutate(undefined), autosaveDelay(saveFailures.current));
    return () => clearTimeout(t);
  }, [canAutosave, title, content, projectId, save.isPending]);

  const toggleTask = useCallback((line: number) => setContent((c) => toggleTaskLine(c, line)), []);
  const remove = useApiMutation(
    async () => {
      await api(`/notes/${id}`, { method: "DELETE" });
      deleted.current = true;
    },
    {
      invalidate: [["notes"]],
      success: t("notes.deleted"),
      onSuccess: onBack,
    },
  );
  const attachFiles = useApiMutation(
    async (picked: PickedFileRef[]) => {
      for (const f of picked) {
        await api(`/notes/${encodeURIComponent(id)}/files`, {
          method: "POST",
          body: { file_id: f.file_id, version_id: null },
        });
      }
    },
    {
      invalidate: [fileKeys.entityFiles("note", id), fileKeys.all],
      success: t("files.attached"),
    },
  );
  const unlinkFile = useApiMutation(
    (linkId: string) => api(`/notes/${encodeURIComponent(id)}/files/${encodeURIComponent(linkId)}`, { method: "DELETE" }),
    {
      invalidate: [fileKeys.entityFiles("note", id), fileKeys.all],
      success: t("files.unlinked"),
    },
  );

  const insertFileReference = useCallback((link: EntityFileLink) => {
    if (!link.file_id || !link.file_name) return;
    const safeLabel = link.file_name.replaceAll("[", "").replaceAll("]", "");
    const refMd = `[${safeLabel}](${FILE_NOTE_LINK_SCHEME}${link.file_id})`;
    setContent((prev) => (prev.trim() ? `${prev}\n${refMd}` : refMd));
    setMode("edit");
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        if (canAutosave && !save.isPending) save.mutate(undefined);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [canAutosave, save]);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnsavedChanges]);

  // Ask before resuming autosave: another device may have changed the server copy.
  if (recovery) {
    const finish = (restore: boolean) => {
      if (note) revision.current = note.revision;
      saveFailures.current = 0;
      if (restore) {
        setTitle(recovery.title);
        setContent(recovery.content);
        setProjectId(recovery.project_id ?? "");
        setMode("edit");
      }
      drafts.delete(id);
      setRecovery(null);
    };
    return (
      <div className="mx-auto h-full max-w-2xl space-y-4 overflow-y-auto p-5">
        <h2 className="font-semibold">{t("notes.draftKept")}</h2>
        <p className="break-words">{recovery.title}</p>
        <textarea aria-label={t("notes.contentLabel")} readOnly value={recovery.content} className="h-64 w-full rounded border border-border bg-surface p-3" />
        {note && (
          <details>
            <summary className="cursor-pointer">{t("notes.serverCopy")} · {note.title}</summary>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{note.content}</pre>
          </details>
        )}
        {loadError ? <ErrorNotice error={loadError} /> : null}
        <div className="flex flex-wrap gap-2">
          <Button disabled={!note} onClick={() => finish(true)}>{t("notes.restoreDraft")}</Button>
          <Button variant="outline" onClick={() => finish(false)}>{t("notes.discardDraft")}</Button>
          <Button variant="ghost" onClick={onBack}>{t("notes.backToNotes")}</Button>
        </div>
      </div>
    );
  }
  if (loadError) return <div className="p-6"><ErrorNotice error={loadError} /></div>;
  if (!note) return <div className="flex justify-center py-16"><Spinner /></div>;

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="icon" onClick={onBack} className="md:hidden" aria-label={t("notes.backToNotes")}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="flex rounded-lg bg-muted p-0.5">
            <button type="button" onClick={() => setMode("edit")} aria-pressed={mode === "edit"} className={cn("flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium", mode === "edit" ? "bg-surface shadow-sm" : "text-fg-muted hover:text-fg")}>
              <Pencil className="h-3 w-3" /> <span className="max-sm:sr-only">{t("notes.write")}</span>
            </button>
            <button type="button" onClick={() => setMode("preview")} aria-pressed={mode === "preview"} className={cn("flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium", mode === "preview" ? "bg-surface shadow-sm" : "text-fg-muted hover:text-fg")}>
              <Eye className="h-3 w-3" /> <span className="max-sm:sr-only">{t("notes.preview")}</span>
            </button>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setWideMode((w) => !w)}
            aria-label={t("notes.wideWidth")}
            aria-pressed={wideMode}
            title={t("notes.wideWidthHint")}
            className={cn("max-[1359px]:hidden", wideMode && "text-accent")}
          >
            {wideMode ? <FoldHorizontal className="h-4 w-4" /> : <UnfoldHorizontal className="h-4 w-4" />}
          </Button>
          {mode === "edit" && (
            <>
              <Button variant="ghost" size="icon" onClick={() => setFocusMode((f) => !f)} aria-label={t("notes.focusMode")} aria-pressed={focusMode} title={t("notes.focusModeHint")} className={cn(focusMode && "text-accent")}>
                <Crosshair className="h-4 w-4" />
              </Button>
              <Button variant="ghost" size="icon" onClick={() => editorRef.current?.insertTask()} aria-label={t("notes.addTodo")} title={t("notes.addTodoHint")}>
                <ListTodo className="h-4 w-4" />
              </Button>
              <div ref={shortcutsRef} className="relative hidden sm:block">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setShortcutsOpen((o) => !o)}
                  aria-label={t("notes.shortcutsTitle")}
                  aria-expanded={shortcutsOpen}
                  title={t("notes.shortcutsTitle")}
                  className={cn(shortcutsOpen && "text-accent")}
                >
                  <Keyboard className="h-4 w-4" />
                </Button>
                {shortcutsOpen && (
                  <div className="absolute right-0 top-full z-20 mt-1.5 w-60 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-surface p-3 text-xs shadow-lg animate-fade-in lg:left-0 lg:right-auto">
                    <p className="mb-2 font-semibold text-fg">{t("notes.shortcutsTitle")}</p>
                    <dl className="space-y-1.5 text-fg-muted">
                      {[
                        [t("notes.shortcutTodo"), "⌘ / Ctrl + ↵"],
                        [t("notes.shortcutBold"), "⌘ / Ctrl + B"],
                        [t("notes.shortcutItalic"), "⌘ / Ctrl + I"],
                        [t("notes.shortcutIndent"), "Tab / ⇧Tab"],
                        [t("notes.shortcutSave"), "⌘ / Ctrl + S"],
                      ].map(([label, keysLabel]) => (
                        <div key={label} className="flex items-center justify-between gap-2">
                          <dt>{label}</dt>
                          <dd className="rounded border border-border bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg">{keysLabel}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            </>
          )}
          <span role="status" className="ml-1 flex items-center gap-1.5">
            {saveFailures.current > 0 && dirty ? (
              <Badge tone="danger">{t("notes.couldNotSave")}</Badge>
            ) : save.isPending ? (
              <span className="text-xs text-fg-subtle">{t("notes.saving")}</span>
            ) : dirty ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-fg-subtle">
                <span className="h-1.5 w-1.5 rounded-full bg-accent/70" aria-hidden />
                {t("notes.unsaved")}
              </span>
            ) : (
              <span className="hidden text-xs text-fg-subtle sm:inline">{t("notes.saved")}</span>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {fileCap.data?.configured && (
            <Button variant="ghost" size="icon" onClick={() => setPickerOpen(true)} aria-label={t("files.attachFile")} title={t("files.attachFile")}>
              <Paperclip className="h-4 w-4" />
            </Button>
          )}
          <Button variant="ghost" size="icon" className="hover:text-danger" onClick={() => setConfirmDelete(true)} aria-label={t("notes.deleteNote")}>
            <Trash2 className="h-4 w-4" />
          </Button>
          {/* Autosave handles routine saves; keep manual Save calm unless an error needs retry. */}
          <Button
            size="sm"
            variant={saveFailures.current > 0 && dirty ? "primary" : "outline"}
            onClick={() => save.mutate(undefined)}
            disabled={!dirty}
            loading={save.isPending}
            className={cn(!dirty && "max-sm:hidden")}
          >
            {t("common.save")}
          </Button>
        </div>
      </div>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className={cn("mx-auto w-full px-5 py-8 transition-[max-width] duration-200 md:px-8 md:py-14", wideMode ? "max-w-6xl" : "max-w-3xl")}>
          <input
            ref={titleRef}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={300}
            placeholder={t("notes.untitled")}
            aria-label={t("notes.titleLabel")}
            className="w-full bg-transparent text-2xl font-semibold tracking-tight placeholder:text-fg-subtle focus:outline-none"
          />
          <NoteMeta
            content={content}
            updatedAt={note.updated_at}
            projectId={projectId}
            onProjectChange={setProjectId}
            projects={projects.data ?? []}
          />
          {fileCap.data?.configured && (noteFiles.data?.length ?? 0) > 0 && (
            <div className="mt-4">
              <FileAttachmentList
                links={noteFiles.data ?? []}
                onInsertLink={insertFileReference}
                onUnlink={(linkId) => unlinkFile.mutate(linkId)}
                unlinkingId={unlinkFile.isPending ? (unlinkFile.variables ?? null) : null}
                compact
              />
            </div>
          )}
          <div className="mt-7">
            {mode === "edit" ? (
              // biome-ignore lint/a11y/useKeyWithClickEvents: The editor is already tabbable. Clicking its padding also focuses it.
              <div className="min-h-[55vh] cursor-text pb-[30vh]" onClick={(e) => e.target === e.currentTarget && editorRef.current?.focus()}>
                <WriterEditor
                  ref={editorRef}
                  value={content}
                  onChange={setContent}
                  focusMode={focusMode}
                  placeholder={t("notes.contentPlaceholder")}
                  aria-label={t("notes.contentLabel")}
                />
              </div>
            ) : content ? (
              <div onDoubleClick={() => setMode("edit")}>
                <Markdown content={content} onToggleTask={toggleTask} />
              </div>
            ) : (
              <p className="text-sm text-fg-subtle">{t("notes.emptyNote")}</p>
            )}
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title={t("notes.deleteTitle")}
        message={t("notes.deleteMessage", { title: displayNoteTitle(note.title, t) })}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => remove.mutate(undefined)}
        loading={remove.isPending}
      />
      <FilePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        alreadySelectedIds={(noteFiles.data ?? []).map((l) => l.file_id).filter((x): x is string => Boolean(x))}
        onConfirm={(picked) => attachFiles.mutate(picked)}
      />
    </div>
  );
}

function NoteMeta({
  content,
  updatedAt,
  projectId,
  onProjectChange,
  projects,
}: {
  content: string;
  updatedAt: string;
  projectId: string;
  onProjectChange: (id: string) => void;
  projects: Project[];
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const words = useMemo(() => (content.trim() ? content.trim().split(/\s+/).length : 0), [content]);
  const tasks = useMemo(() => taskStats(content), [content]);
  const pct = tasks.total ? Math.round((tasks.done / tasks.total) * 100) : 0;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-fg-subtle">
      <span>{t("notes.edited", { when: relativeTime(updatedAt, i18n) })}</span>
      <span>{t("notes.words", { count: words })} · {t("notes.minRead", { minutes: Math.max(1, Math.round(words / 230)) })}</span>
      {tasks.total > 0 && (
        <span className="flex items-center gap-2">
          <span className="h-1 w-16 overflow-hidden rounded-full bg-muted">
            <span className="block h-full rounded-full bg-success transition-all" style={{ width: `${pct}%` }} />
          </span>
          {t("notes.todosDone", { done: tasks.done, total: tasks.total })}
        </span>
      )}
      <div className="relative inline-flex items-center">
        <FolderKanban className="pointer-events-none absolute left-2 h-3 w-3 text-fg-subtle" aria-hidden />
        <select
          value={projectId}
          onChange={(e) => onProjectChange(e.target.value)}
          aria-label={t("notes.projectLabel")}
          className={cn(
            "cursor-pointer appearance-none rounded-full border border-border bg-subtle py-0.5 pl-6 pr-6 text-xs transition-colors hover:border-border-strong focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20",
            projectId ? "font-medium text-fg" : "text-fg-subtle",
          )}
        >
          <option value="">{t("notes.noProject")}</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-1.5 h-3 w-3 text-fg-subtle" aria-hidden />
      </div>
    </div>
  );
}
