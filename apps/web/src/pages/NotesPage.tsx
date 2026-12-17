import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { Note, Project } from "@talorys/shared";
import { ArrowLeft, CircleCheck, Crosshair, Eye, FoldHorizontal, FolderKanban, ListTodo, NotebookPen, Pencil, Plus, Search, Trash2, UnfoldHorizontal } from "lucide-react";
import { Markdown } from "../components/Markdown";
import { WriterEditor, type WriterHandle, taskStats, toggleTaskLine } from "../components/WriterEditor";
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, ErrorNotice, Input, Select, Spinner } from "../components/ui";
import { keys, taskDataKeys, useApiMutation, useNotes, useProjects } from "../hooks/queries";
import { api } from "../lib/api";
import { cn, relativeTime } from "../lib/utils";
import { DEFAULT_NOTE_TITLE, displayNoteTitle, isNoteDirty, normalizeSavedNoteTitle } from "../lib/noteTitle";
import { useI18n } from "../lib/i18n";

export default function NotesPage() {
  const i18n = useI18n();
  const { t } = i18n;
  const { noteId } = useParams();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [projectsOpen, setProjectsOpen] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(t);
  }, [q]);
  const { data: notes, isLoading, error, refetch } = useNotes(debounced || undefined);
  const sidebarTasks = useMemo(() => new Map((notes ?? []).map((n) => [n.id, taskStats(n.content)])), [notes]);

  const create = useApiMutation(() => api<{ note: Note }>("/notes", { method: "POST", body: { title: DEFAULT_NOTE_TITLE, content: "" } }), {
    invalidate: [["notes"]],
    onSuccess: (r) => navigate(`/notes/${r.note.id}?edit=1`),
  });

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
              <Button size="icon" onClick={() => create.mutate(undefined)} loading={create.isPending} aria-label={t("notes.newNote")}>
                {!create.isPending && <Plus className="h-4 w-4" />}
              </Button>
            </div>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("notes.search")} className="h-9 pl-9 text-sm" aria-label={t("notes.search")} />
          </div>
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
          ) : !notes?.length ? (
            <EmptyState icon={<NotebookPen className="h-8 w-8" />} title={debounced ? t("notes.noMatches") : t("notes.emptyTitle")}>
              {debounced ? t("notes.emptySearch") : t("notes.emptyBody")}
            </EmptyState>
          ) : (
            <ul className="space-y-0.5">
              {notes.map((n) => {
                const tasks = sidebarTasks.get(n.id) ?? { done: 0, total: 0 };
                return (
                <li key={n.id}>
                  <button type="button"
                    onClick={() => navigate(`/notes/${n.id}`)}
                    className={cn(
                      "w-full rounded-lg px-3 py-2.5 text-left transition-colors",
                      n.id === noteId ? "bg-muted" : "hover:bg-muted/60",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <p className="min-w-0 flex-1 truncate text-sm font-medium">{displayNoteTitle(n.title, t)}</p>
                      {tasks.total > 0 && (
                        <span className={cn("flex shrink-0 items-center gap-1 text-[11px] tabular-nums", tasks.done === tasks.total ? "text-success" : "text-fg-subtle")}>
                          <CircleCheck className="h-3 w-3" />
                          {t("notes.todosCount", { done: tasks.done, total: tasks.total })}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-xs leading-5 text-fg-subtle">
                      {relativeTime(n.updated_at, i18n)}
                      {n.content ? ` · ${n.content.replace(/[#*_`>\-[\]]/g, "").slice(0, 120)}` : ""}
                    </p>
                  </button>
                </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      <section className={cn("min-w-0 flex-1", !noteId && "hidden md:block")}>
        {noteId ? (
          <NoteEditor key={noteId} id={noteId} onBack={() => navigate("/notes")} />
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
  const [note, setNote] = useState<Note | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [projectId, setProjectId] = useState("");
  const [mode, setMode] = useState<"edit" | "preview">(() => (new URLSearchParams(location.search).get("edit") ? "edit" : "preview"));
  const [focusMode, setFocusMode] = useState(() => readStoredFlag("talorys.notes.focus"));
  const [wideMode, setWideMode] = useState(() => readStoredFlag("talorys.notes.wide"));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<WriterHandle>(null);

  useEffect(() => {
    writeStoredFlag("talorys.notes.focus", focusMode);
  }, [focusMode]);

  useEffect(() => {
    writeStoredFlag("talorys.notes.wide", wideMode);
  }, [wideMode]);

  useEffect(() => {
    // Ignore a superseded load: a late response must not overwrite what the owner already typed.
    let stale = false;
    api<{ note: Note }>(`/notes/${id}`)
      .then((r) => {
        if (stale) return;
        setNote(r.note);
        setTitle(r.note.title);
        setContent(r.note.content);
        setProjectId(r.note.project_id ?? "");
        if (!r.note.content) setMode("edit");
      })
      .catch((error) => {
        if (!stale) setLoadError(error);
      });
    return () => {
      stale = true;
    };
  }, [id]);

  // Keep the persisted title as the source of truth: trim whitespace and only fall back to
  // DEFAULT_NOTE_TITLE when empty, never by comparing against localized text.
  const savedTitle = normalizeSavedNoteTitle(title);
  const dirty = isNoteDirty(note, { title, content, projectId });
  const body = { title: savedTitle, content, project_id: projectId || null };

  const saveFailures = useRef(0);
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const queueSave = useCallback(
    (nextBody: typeof body) => {
      const request = saveQueue.current.catch(() => {}).then(() => api<{ note: Note }>(`/notes/${id}`, { method: "PATCH", body: nextBody }));
      saveQueue.current = request;
      return request;
    },
    [id],
  );
  // Quiet: autosave retries by itself, so the failure is a status in the toolbar, not a toast per attempt.
  const save = useApiMutation(() => queueSave(body), {
    invalidate: [["notes"]],
    quiet: true,
    onError: () => {
      saveFailures.current++;
    },
    onSuccess: (r) => {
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
      void queueSave(pending.current.body)
        .then(() => qc.invalidateQueries({ queryKey: ["notes"] }))
        .catch(() => {});
    },
    [id, qc, queueSave],
  );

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
            <button type="button" onClick={() => setMode("edit")} aria-pressed={mode === "edit"} className={cn("flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium", mode === "edit" ? "bg-surface shadow-sm" : "text-fg-muted")}>
              <Pencil className="h-3 w-3" /> <span className="max-sm:sr-only">{t("notes.write")}</span>
            </button>
            <button type="button" onClick={() => setMode("preview")} aria-pressed={mode === "preview"} className={cn("flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium", mode === "preview" ? "bg-surface shadow-sm" : "text-fg-muted")}>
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
            </>
          )}
          <span role="status" className="ml-1 flex items-center">
            {saveFailures.current > 0 && dirty ? (
              <Badge tone="danger">{t("notes.couldNotSave")}</Badge>
            ) : save.isPending ? (
              <span className="text-xs text-fg-subtle">{t("notes.saving")}</span>
            ) : dirty ? (
              <Badge tone="warning">{t("notes.unsaved")}</Badge>
            ) : (
              <span className="hidden text-xs text-fg-subtle sm:inline">{t("notes.saved")}</span>
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="icon" onClick={() => setConfirmDelete(true)} aria-label={t("notes.deleteNote")}>
            <Trash2 className="h-4 w-4" />
          </Button>
          {/* Autosave makes this a retry; on a phone it only takes up room when there's something to save. */}
          <Button size="sm" onClick={() => save.mutate(undefined)} disabled={!dirty} loading={save.isPending} className={cn(!dirty && "max-sm:hidden")}>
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
          <NoteMeta content={content} updatedAt={note.updated_at} />
          <div className="mt-3 w-44 max-w-full">
            <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="h-8 text-xs" aria-label={t("notes.projectLabel")}>
              <option value="">{t("notes.noProject")}</option>
              {projects.data?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="mt-6">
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
              <Markdown content={content} onToggleTask={toggleTask} />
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

function NoteMeta({ content, updatedAt }: { content: string; updatedAt: string }) {
  const i18n = useI18n();
  const { t } = i18n;
  const words = useMemo(() => (content.trim() ? content.trim().split(/\s+/).length : 0), [content]);
  const tasks = useMemo(() => taskStats(content), [content]);
  const pct = tasks.total ? Math.round((tasks.done / tasks.total) * 100) : 0;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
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
