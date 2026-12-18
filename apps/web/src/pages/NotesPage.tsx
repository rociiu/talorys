import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { Note, Project } from "@talorys/shared";
import { ArrowLeft, ChevronDown, CircleCheck, Crosshair, Eye, FoldHorizontal, FolderKanban, Keyboard, ListTodo, NotebookPen, Pencil, Plus, Search, Trash2, UnfoldHorizontal } from "lucide-react";
import { Markdown } from "../components/Markdown";
import { WriterEditor, type WriterHandle, taskStats, toggleTaskLine } from "../components/WriterEditor";
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, ErrorNotice, Input, Select, Spinner } from "../components/ui";
import { keys, taskDataKeys, useApiMutation, useNotePages, useProjects } from "../hooks/queries";
import { api, ApiError } from "../lib/api";
import { cn, relativeTime } from "../lib/utils";
import { useSession } from "../hooks/session";
import { useToast } from "../hooks/toast";
import { type NoteDraft, DEFAULT_NOTE_TITLE, displayNoteTitle, isNoteDirty, normalizeSavedNoteTitle } from "../lib/noteTitle";
import { i18nNow, useI18n } from "../lib/i18n";

export default function NotesPage() {
  const i18n = useI18n();
  const { t } = i18n;
  const { noteId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const projectFilter = searchParams.get("project") ?? "";
  const setProjectFilter = useCallback(
    (nextId: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextId) next.set("project", nextId);
          else next.delete("project");
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const [projectsOpen, setProjectsOpen] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const projects = useProjects();
  const projectMap = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p.name])), [projects.data]);
  const validProjectFilter = projectFilter && projects.isSuccess && !projectMap.has(projectFilter) ? "" : projectFilter;

  // Reset the sidebar project filter if the selected project was deleted.
  useEffect(() => {
    if (projectFilter && projects.isSuccess && !projectMap.has(projectFilter)) {
      setProjectFilter("");
    }
  }, [projectFilter, projects.isSuccess, projectMap, setProjectFilter]);

  const { data, isLoading, error, refetch, hasNextPage, fetchNextPage, isFetchingNextPage } = useNotePages(debounced, validProjectFilter);
  const notes = useMemo(() => data?.pages.flatMap((page) => page.items) ?? [], [data]);
  const sidebarTasks = useMemo(() => new Map((notes ?? []).map((n) => [n.id, taskStats(n.content)])), [notes]);

  const noteUrl = useCallback(
    (id: string, edit = false) => {
      const params = new URLSearchParams();
      if (validProjectFilter) params.set("project", validProjectFilter);
      if (edit) params.set("edit", "1");
      const qs = params.toString();
      return qs ? `/notes/${id}?${qs}` : `/notes/${id}`;
    },
    [validProjectFilter],
  );

  const create = useApiMutation(
    (projectId: string | null) =>
      api<{ note: Note }>("/notes", {
        method: "POST",
        body: { title: DEFAULT_NOTE_TITLE, content: "", ...(projectId ? { project_id: projectId } : {}) },
      }),
    {
      invalidate: [["notes"], keys.today, keys.projectDetails],
      onSuccess: (r) => navigate(noteUrl(r.note.id, true)),
    },
  );

  return (
    <div className="flex h-full min-h-[calc(100vh-3.5rem)] md:min-h-full">
      <aside className={cn("w-full shrink-0 flex-col border-r border-border md:flex md:w-80", noteId ? "hidden" : "flex")}>
        <div className="space-y-3 p-4">
          <div className="flex items-center justify-between">
            <h1 className="text-2xl font-semibold tracking-tight">{t("notes.title")}</h1>
            <div className="flex gap-1">
              <Button variant="ghost" size="icon" onClick={() => setProjectsOpen(true)} aria-label={t("notes.manageProjects")}>
                <FolderKanban className="h-4 w-4" />
              </Button>
              <Button
                size="icon"
                onClick={() => create.mutate(validProjectFilter || null)}
                loading={create.isPending}
                aria-label={t("notes.newNote")}
              >
                {!create.isPending && <Plus className="h-4 w-4" />}
              </Button>
            </div>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("notes.search")} className="h-9 pl-9 text-sm" aria-label={t("notes.search")} />
          </div>
          {(projects.data?.length ?? 0) > 0 && (
            <Select value={validProjectFilter} onChange={(e) => setProjectFilter(e.target.value)} className="h-8 text-xs" aria-label={t("notes.allProjects")}>
              <option value="">{t("notes.allProjects")}</option>
              {projects.data!.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
        </div>
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 pb-4">
          {error ? (
            <div className="p-2">
              <ErrorNotice error={error} onRetry={() => void refetch()} />
            </div>
          ) : isLoading ? (
            <div className="flex justify-center py-10">
              <Spinner />
            </div>
          ) : !notes.length ? (
            <EmptyState icon={<NotebookPen className="h-8 w-8" />} title={debounced || projectFilter ? t("notes.noMatches") : t("notes.emptyTitle")}>
              {debounced || projectFilter ? t("notes.emptySearch") : t("notes.emptyBody")}
            </EmptyState>
          ) : (
            <ul className="space-y-0.5">
              {notes.map((n) => {
                const tasks = sidebarTasks.get(n.id) ?? { done: 0, total: 0 };
                const isUntitled = n.title === DEFAULT_NOTE_TITLE;
                const proj = n.project_id ? projectMap.get(n.project_id) : undefined;
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      onClick={() => navigate(noteUrl(n.id))}
                      className={cn(
                        "w-full cursor-pointer rounded-lg px-3 py-2.5 text-left transition-colors",
                        n.id === noteId ? "bg-muted" : "hover:bg-muted/60",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <p className={cn("min-w-0 flex-1 truncate text-sm font-medium", isUntitled && "italic text-fg-muted")}>
                          {displayNoteTitle(n.title, t)}
                        </p>
                        {tasks.total > 0 && (
                          <span className={cn("flex shrink-0 items-center gap-1 text-[11px] tabular-nums", tasks.done === tasks.total ? "text-success" : "text-fg-subtle")}>
                            <CircleCheck className="h-3 w-3" />
                            {t("notes.todosCount", { done: tasks.done, total: tasks.total })}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-xs leading-5 text-fg-subtle">
                        {relativeTime(n.updated_at, i18n)}
                        {proj ? ` · ${proj}` : ""}
                        {n.content ? ` · ${n.content.replace(/[#*_`>\-[\]]/g, "").slice(0, 120)}` : ""}
                      </p>
                    </button>
                  </li>
                );
              })}
              {hasNextPage && (
                <li><Button variant="ghost" loading={isFetchingNextPage} onClick={() => void fetchNextPage()}>{t("common.loadMore")}</Button></li>
              )}
            </ul>
          )}
        </div>
      </aside>

      <section className={cn("min-w-0 flex-1", !noteId && "hidden md:block")}>
        {noteId ? (
          <NoteEditor key={noteId} id={noteId} onBack={() => navigate(validProjectFilter ? `/notes?project=${encodeURIComponent(validProjectFilter)}` : "/notes")} />
        ) : (
          <EmptyState icon={<NotebookPen className="h-9 w-9" />} title={t("notes.selectTitle")}>
            {t("notes.selectBody")}
          </EmptyState>
        )}
      </section>
      <ProjectsDialog open={projectsOpen} onClose={() => setProjectsOpen(false)} />
    </div>
  );
}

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

function NoteEditor({ id, onBack }: { id: string; onBack: () => void }) {
  const { t } = useI18n();
  const projects = useProjects();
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
  const dirty = !recovery && (isNoteDirty(note, draft) || isNoteDirty(saving, draft));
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
      if (error instanceof ApiError && error.status === 409) {
        const current = (error.details as { note?: Note } | undefined)?.note;
        if (current && current.id === id) {
          setRecovery(pending.current.body);
          setNote(current);
          setTitle(current.title);
          setContent(current.content);
          setProjectId(current.project_id ?? "");
          return;
        }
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
  const pending = useRef<{ dirty: boolean; body: typeof body }>({ dirty, body });
  pending.current = { dirty, body };
  const deleted = useRef(false);
  const qc = useQueryClient();
  useEffect(
    () => () => {
      if (!pending.current.dirty || deleted.current) return;
      const snapshot = pending.current.body;
      const flush: Promise<NoteDraft | null> = queueSave(snapshot).then(
        () => {
          if (drafts.get(id) !== flush) return null;
          drafts.delete(id);
          void qc.invalidateQueries({ queryKey: ["notes"] });
          void qc.invalidateQueries({ queryKey: keys.today });
          return null;
        },
        () => {
          if (drafts.get(id) !== flush) return null;
          toast(i18nNow().t("notes.draftKept"), "error");
          return snapshot;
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
  useEffect(() => {
    if (!dirty || save.isPending) return;
    const t = setTimeout(() => saveRef.current.mutate(undefined), autosaveDelay(saveFailures.current));
    return () => clearTimeout(t);
  }, [dirty, title, content, projectId, save.isPending]);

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

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        if (dirty && !save.isPending) save.mutate(undefined);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [dirty, save]);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // Ask before resuming autosave: another device may have changed the server copy.
  if (recovery) {
    const finish = (restore: boolean) => {
      if (note) revision.current = note.revision;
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
                  <div className="absolute left-0 top-full z-20 mt-1.5 w-60 rounded-xl border border-border bg-surface p-3 text-xs shadow-lg animate-fade-in">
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
          <div className="mt-7">
            {mode === "edit" ? (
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

function ProjectsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { data: projects } = useProjects();
  const [name, setName] = useState("");
  const [deleting, setDeleting] = useState<Project | null>(null);
  const create = useApiMutation(() => api("/projects", { method: "POST", body: { name } }), {
    invalidate: [keys.projects, keys.projectDetails, keys.today],
    onSuccess: () => setName(""),
  });
  const update = useApiMutation((v: { id: string; status: Project["status"] }) => api(`/projects/${v.id}`, { method: "PATCH", body: { status: v.status } }), {
    invalidate: [keys.projects, keys.projectDetails, keys.today],
  });
  const remove = useApiMutation((id: string) => api(`/projects/${id}`, { method: "DELETE" }), {
    invalidate: [keys.projects, ...taskDataKeys, ["notes"]],
    success: t("projects.deleted"),
    onSuccess: () => setDeleting(null),
  });
  return (
    <>
      <Dialog open={open && !deleting} onClose={onClose} title={t("projects.title")}>
        <p className="mb-4 text-sm text-fg-muted">{t("projects.dialogDescription")}</p>
        <form
          className="mb-4 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate(undefined);
          }}
        >
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("projects.newName")} maxLength={200} aria-label={t("projects.nameLabel")} />
          <Button type="submit" loading={create.isPending} disabled={!name.trim()}>
            {t("common.add")}
          </Button>
        </form>
        {!projects?.length ? (
          <p className="py-4 text-center text-sm text-fg-subtle">{t("projects.emptyShort")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {projects.map((p) => (
              <li key={p.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-2 sm:grid-cols-[minmax(0,1fr)_8rem_auto]">
                <span className="col-span-2 min-w-0 text-sm [overflow-wrap:anywhere] sm:col-span-1">{p.name}</span>
                <Select value={p.status} onChange={(e) => update.mutate({ id: p.id, status: e.target.value as Project["status"] })} className="text-xs" aria-label={t("projects.statusOf", { name: p.name })}>
                  <option value="active">{t("projects.statusActive")}</option>
                  <option value="paused">{t("projects.statusPaused")}</option>
                  <option value="completed">{t("projects.statusCompleted")}</option>
                  <option value="archived">{t("projects.statusArchived")}</option>
                </Select>
                <Button variant="ghost" size="icon" onClick={() => setDeleting(p)} aria-label={t("projects.deleteName", { name: p.name })}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Dialog>
      <ConfirmDialog
        open={!!deleting}
        title={t("projects.deleteTitle")}
        message={t("projects.deleteMessage", { name: deleting?.name ?? "" })}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        loading={remove.isPending}
      />
    </>
  );
}
