import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { getZonedParts, zonedTimeToUtc, type Task, type TaskCategory, type TaskPriority } from "@talorys/shared";
import { ArrowUpRight, CalendarDays, CheckCircle2, Circle, CircleDot, Flag, Plus, Search, X } from "lucide-react";
import { TaskEditor } from "../components/TaskEditor";
import { Badge, Button, EmptyState, ErrorNotice, Input, PageHeader, Select, Skeleton } from "../components/ui";
import { taskDataKeys, useApiMutation, useProjects, useTask, useTaskCategory, useTimezone } from "../hooks/queries";
import { useToast } from "../hooks/toast";
import { api } from "../lib/api";
import { cn, formatDue } from "../lib/utils";
import { type MessageKey, useI18n } from "../lib/i18n";

export function endOfLocalDay(tz: string, now = new Date()): string {
  return endOfLocalDayOffset(tz, 0, now);
}

function endOfLocalDayOffset(tz: string, daysOffset: number, now = new Date()): string {
  const p = getZonedParts(now, tz);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1 + daysOffset));
  const nextMidnight = zonedTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz);
  return new Date(nextMidnight.getTime() - 1).toISOString();
}

type QuickDue = "today" | "tomorrow" | "none";

const PRIORITY_TONE: Record<TaskPriority, "neutral" | "accent" | "warning" | "danger"> = {
  low: "neutral",
  medium: "neutral",
  high: "warning",
  urgent: "danger",
};

const PRIORITY_KEYS = {
  low: "tasks.priorityLow",
  medium: "tasks.priorityMedium",
  high: "tasks.priorityHigh",
  urgent: "tasks.priorityUrgent",
} as const satisfies Record<TaskPriority, MessageKey>;

const TAB_KEYS = {
  today: "tasks.tabToday",
  overdue: "tasks.tabOverdue",
  upcoming: "tasks.tabUpcoming",
  unscheduled: "tasks.tabUnscheduled",
  open: "tasks.tabOpen",
  completed: "tasks.tabCompleted",
} as const satisfies Record<TaskCategory, MessageKey>;

const TABS = Object.keys(TAB_KEYS) as TaskCategory[];
const EMPTY_KEYS = {
  today: "tasks.emptyToday",
  overdue: "tasks.emptyOverdue",
  upcoming: "tasks.emptyUpcoming",
  unscheduled: "tasks.emptyUnscheduled",
  open: "tasks.emptyOpen",
  completed: "tasks.emptyCompleted",
} as const satisfies Record<TaskCategory, MessageKey>;

function defaultDueForTab(tab: TaskCategory): QuickDue {
  if (tab === "today" || tab === "overdue") return "today";
  if (tab === "upcoming") return "tomorrow";
  return "none";
}

export default function TasksPage() {
  const i18n = useI18n();
  const { t } = i18n;
  const toast = useToast();
  const tz = useTimezone();
  const [searchParams, setSearchParams] = useSearchParams();
  const projectId = searchParams.get("project");
  const tab = TABS.find((name) => name === searchParams.get("view")) ?? "today";
  const limit = tab === "completed" ? 200 : 500;
  const requestedPage = Number(searchParams.get("page"));
  const page = Number.isSafeInteger(requestedPage * limit) && Number.isInteger(requestedPage) ? Math.max(1, requestedPage) : 1;
  const offset = (page - 1) * limit;
  const [quick, setQuick] = useState("");
  const [quickDue, setQuickDue] = useState<QuickDue>(() => defaultDueForTab(tab));
  const [quickPriority, setQuickPriority] = useState<TaskPriority>("medium");
  const [quickFocused, setQuickFocused] = useState(false);
  const urlQ = (searchParams.get("q") ?? "").trim();
  const [search, setSearch] = useState(urlQ);
  const [debouncedSearch, setDebouncedSearch] = useState(urlQ);
  const lastCommittedQ = useRef(urlQ);

  // Sync local search input on browser back/forward navigation.
  useEffect(() => {
    if (urlQ !== lastCommittedQ.current) {
      lastCommittedQ.current = urlQ;
      setSearch(urlQ);
      setDebouncedSearch(urlQ);
    }
  }, [urlQ]);

  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed === debouncedSearch) return;
    const commit = () => {
      lastCommittedQ.current = trimmed;
      setDebouncedSearch(trimmed);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (trimmed) next.set("q", trimmed);
          else next.delete("q");
          next.delete("page");
          return next;
        },
        { replace: true },
      );
    };
    if (!trimmed) {
      commit();
      return;
    }
    const timer = setTimeout(commit, 250);
    return () => clearTimeout(timer);
  }, [search, debouncedSearch, setSearchParams]);

  const effectiveOffset = debouncedSearch !== urlQ ? 0 : offset;
  const { data, isLoading, error, refetch } = useTaskCategory(tab, projectId, limit, effectiveOffset, debouncedSearch);
  const editing = useTask(searchParams.get("task"));
  const projects = useProjects();
  const project = projects.data?.find((p) => p.id === projectId);

  useEffect(() => {
    setQuickDue(defaultDueForTab(tab));
  }, [tab]);

  const create = useApiMutation(
    (payload: { title: string; due: QuickDue; priority: TaskPriority }) => {
      const due_at = payload.due === "today" ? endOfLocalDay(tz) : payload.due === "tomorrow" ? endOfLocalDayOffset(tz, 1) : null;
      return api("/tasks", { method: "POST", body: { title: payload.title, due_at, priority: payload.priority, project_id: projectId } });
    },
    {
      invalidate: taskDataKeys,
      onSuccess: (_res, payload) => {
        setQuick("");
        setQuickPriority("medium");
        if (tab === "overdue" && payload.due === "today") changeTab("today");
        else if (tab === "today" && payload.due === "tomorrow") changeTab("upcoming");
        else if (tab === "upcoming" && payload.due === "none") changeTab("unscheduled");
      },
    },
  );
  const toggle = useApiMutation(
    (task: Task) => api(`/tasks/${task.id}`, { method: "PATCH", body: { status: task.status === "done" ? "todo" : "done" } }),
    {
      invalidate: taskDataKeys,
      onSuccess: (_res, task) => {
        if (task.status !== "done") {
          toast(t("today.completed"), {
            action: {
              label: t("common.undo"),
              onClick: () => undoToggle.mutate({ id: task.id, status: task.status === "in_progress" ? "in_progress" : "todo" }),
            },
          });
        }
      },
    },
  );
  const undoToggle = useApiMutation(
    ({ id, status }: { id: string; status: Task["status"] }) => api(`/tasks/${id}`, { method: "PATCH", body: { status } }),
    { invalidate: taskDataKeys },
  );

  function submitQuick(e: FormEvent) {
    e.preventDefault();
    if (quick.trim()) create.mutate({ title: quick.trim(), due: quickDue, priority: quickPriority });
  }

  function openTask(task: Task) {
    const next = new URLSearchParams(searchParams);
    next.set("task", task.id);
    setSearchParams(next);
  }

  function closeTask() {
    const next = new URLSearchParams(searchParams);
    next.delete("task");
    setSearchParams(next, { replace: true });
  }

  function changeTab(nextTab: TaskCategory) {
    if (tab === nextTab) return;
    const next = new URLSearchParams(searchParams);
    next.set("view", nextTab);
    next.delete("page");
    setSearchParams(next);
  }

  function changeProjectFilter(nextProjectId: string) {
    const next = new URLSearchParams(searchParams);
    if (nextProjectId) next.set("project", nextProjectId);
    else next.delete("project");
    next.delete("page");
    setSearchParams(next);
  }

  function changePage(nextPage: number) {
    const next = new URLSearchParams(searchParams);
    if (nextPage === 1) next.delete("page");
    else next.set("page", String(nextPage));
    setSearchParams(next);
  }

  const list = data?.tasks ?? [];
  const total = data?.counts[tab];
  const hasAnyTasks = data ? data.counts.open > 0 || data.counts.completed > 0 : false;
  const projectName = (id: string | null) => projects.data?.find((p) => p.id === id)?.name;
  const now = Date.now();
  const showQuickMeta = quickFocused || quick.trim().length > 0 || quickPriority !== "medium" || quickDue !== defaultDueForTab(tab);

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8 md:px-8">
      <PageHeader
        title={project ? project.name : t("tasks.title")}
        description={project ? project.description || t("tasks.projectTasks") : t("tasks.description")}
        actions={project ? <Link to={`/projects/${project.id}`} className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-sm font-medium hover:bg-subtle">{t("tasks.viewProject")} <ArrowUpRight className="h-4 w-4" /></Link> : undefined}
      />

      {projectId && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg bg-subtle px-3 py-2 text-sm">
          <span className="truncate">{t("tasks.filteredProject", { name: project?.name ?? projectId })}</span>
          <Link to="/tasks" className="inline-flex shrink-0 items-center gap-1 font-medium text-accent hover:underline"><X className="h-3.5 w-3.5" />{t("tasks.clearFilter")}</Link>
        </div>
      )}

      <div role="tablist" className="scrollbar-thin mb-5 flex gap-1 overflow-x-auto rounded-lg bg-muted p-1">
        {TABS.map((name) => (
          <button
            type="button"
            key={name}
            role="tab"
            aria-selected={tab === name}
            onClick={() => changeTab(name)}
            className={cn(
              "shrink-0 grow cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              tab === name ? "bg-surface text-fg shadow-sm" : "text-fg-muted hover:text-fg",
            )}
          >
            {t(TAB_KEYS[name])}{data && <span className="ml-1.5 text-xs text-fg-subtle">{data.counts[name]}</span>}
          </button>
        ))}
      </div>

      {tab !== "completed" && (
        <form
          onSubmit={submitQuick}
          onFocus={() => setQuickFocused(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setQuickFocused(false);
          }}
          className="mb-4 space-y-2"
        >
          <div className="flex gap-2">
            <Input
              value={quick}
              onChange={(e) => setQuick(e.target.value)}
              placeholder={quickDue === "today" ? t("tasks.addForToday") : t("tasks.addOne")}
              maxLength={300}
              aria-label={t("tasks.newTitle")}
              autoFocus={searchParams.get("new") === "1"}
            />
            <Button type="submit" loading={create.isPending} disabled={!quick.trim()} aria-label={t("tasks.addTask")}>
              <Plus className="h-4 w-4" /><span className="hidden sm:inline">{t("tasks.add")}</span>
            </Button>
          </div>
          {showQuickMeta && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs animate-fade-in">
              {(
                [
                  ["today", "tasks.dueToday"],
                  ["tomorrow", "tasks.dueTomorrow"],
                  ["none", "tasks.dueNone"],
                ] as const
              ).map(([value, labelKey]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setQuickDue(value)}
                  aria-pressed={quickDue === value}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 font-medium transition-colors",
                    quickDue === value ? "border-accent/40 bg-accent-soft text-accent" : "border-border bg-surface text-fg-muted hover:bg-subtle",
                  )}
                >
                  <CalendarDays className="h-3 w-3" aria-hidden />
                  {t(labelKey)}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setQuickPriority((p) => (p === "medium" ? "high" : p === "high" ? "urgent" : "medium"))}
                aria-pressed={quickPriority !== "medium"}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 font-medium transition-colors",
                  quickPriority === "urgent"
                    ? "border-danger/40 bg-danger-soft text-danger"
                    : quickPriority === "high"
                      ? "border-warning/40 bg-warning/15 text-warning"
                      : "border-border bg-surface text-fg-muted hover:bg-subtle",
                )}
              >
                <Flag className="h-3 w-3" aria-hidden />
                {t(PRIORITY_KEYS[quickPriority])}
              </button>
            </div>
          )}
        </form>
      )}

      {(hasAnyTasks || search || debouncedSearch || projectId || (projects.data?.length ?? 0) > 0) && (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative min-w-44 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-subtle" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("tasks.search")}
              aria-label={t("tasks.search")}
              className="h-9 pl-8 pr-8 text-sm"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label={t("common.dismiss")}
                className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-fg-subtle hover:text-fg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          {(projects.data?.length ?? 0) > 0 && (
            <div className="w-44">
              <Select
                value={projectId ?? ""}
                onChange={(e) => changeProjectFilter(e.target.value)}
                aria-label={t("tasks.fieldProject")}
                className="h-9 text-sm"
              >
                <option value="">{t("tasks.allProjects")}</option>
                {projects.data!.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      )}

      {error ? (
        <ErrorNotice error={error} onRetry={() => void refetch()} />
      ) : isLoading ? (
        <div className="space-y-2 rounded-xl border border-border bg-surface p-4" role="status" aria-label={t("common.loading")}>
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-4/5" />
          <span className="sr-only">{t("common.loading")}</span>
        </div>
      ) : list.length === 0 ? (
        <EmptyState icon={<CheckCircle2 className="h-9 w-9" />} title={debouncedSearch ? t("tasks.noMatches") : tab === "completed" ? t("tasks.emptyCompletedTitle") : t("tasks.emptyTitle")}>
          {debouncedSearch ? undefined : offset && total ? t("tasks.emptyPage") : t(EMPTY_KEYS[tab])}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
          {list.map((task) => {
            const overdue = task.status !== "done" && task.due_at && Date.parse(task.due_at) < now;
            const due = task.due_at ? formatDue(task.due_at, tz, i18n.locale) : "";
            return (
              <li key={task.id} className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-subtle">
                <button
                  type="button"
                  onClick={() => toggle.mutate(task)}
                  disabled={toggle.isPending && toggle.variables?.id === task.id}
                  className="mt-0.5 cursor-pointer text-fg-subtle transition-colors hover:text-accent disabled:opacity-50"
                  aria-label={task.status === "done" ? t("tasks.markNotDone", { title: task.title }) : t("tasks.complete", { title: task.title })}
                >
                  {task.status === "done" ? <CheckCircle2 className="h-5 w-5 text-accent" /> : task.status === "in_progress" ? <CircleDot className="h-5 w-5 text-accent" /> : <Circle className="h-5 w-5" />}
                </button>
                <button type="button" onClick={() => openTask(task)} className="min-w-0 flex-1 cursor-pointer text-left">
                  <p className={cn("text-[15px] leading-6", task.status === "done" && "text-fg-subtle line-through")}>{task.title}</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
                    {task.due_at && <span className={cn("inline-flex items-center gap-1", overdue && "font-medium text-danger")}><CalendarDays className="h-3 w-3" />{overdue ? t("tasks.overdue", { due }) : due}</span>}
                    {projectName(task.project_id) && <span>{projectName(task.project_id)}</span>}
                    {task.description && <span className="max-w-[16rem] truncate">{task.description}</span>}
                  </div>
                </button>
                {(task.priority === "high" || task.priority === "urgent") && task.status !== "done" && (
                  <Badge tone={PRIORITY_TONE[task.priority]} className="mt-0.5"><Flag className="mr-1 h-3 w-3" />{t(PRIORITY_KEYS[task.priority])}</Badge>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!error && total !== undefined && (page > 1 || total > limit) && (
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" disabled={page === 1} onClick={() => changePage(page - 1)}>{t("tasks.previousPage")}</Button>
          <Button variant="secondary" disabled={offset + limit >= total} onClick={() => changePage(page + 1)}>{t("tasks.nextPage")}</Button>
        </div>
      )}
      {editing.error && (
        <div className="mt-4 space-y-2">
          <ErrorNotice error={editing.error} onRetry={() => void editing.refetch()} />
          <Button variant="secondary" onClick={closeTask}>{t("common.close")}</Button>
        </div>
      )}
      <TaskEditor task={editing.data ?? null} onClose={closeTask} tz={tz} />
    </div>
  );
}
