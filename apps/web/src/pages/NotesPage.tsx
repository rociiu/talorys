import { NoteEditor } from "../components/NoteEditor";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import type { Note, Project } from "@talorys/shared";
import { CircleCheck, FolderKanban, NotebookPen, Plus, Search, Trash2 } from "lucide-react";
import { taskStats } from "../components/WriterEditor";
import { Button, ConfirmDialog, Dialog, EmptyState, ErrorNotice, Input, Select, Spinner } from "../components/ui";
import { keys, taskDataKeys, useApiMutation, useNotePages, useProjects } from "../hooks/queries";
import { api } from "../lib/api";
import { cn, relativeTime } from "../lib/utils";
import { DEFAULT_NOTE_TITLE, displayNoteTitle } from "../lib/noteTitle";
import { useI18n } from "../lib/i18n";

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
