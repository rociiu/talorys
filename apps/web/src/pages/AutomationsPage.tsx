import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { type Automation, type AutomationKind, type AutomationRun, type ScheduleSpec, getZonedParts, scheduleSpecSchema, upcomingRuns } from "@talorys/shared";
import { AlarmClock, Bell, Bot, CalendarClock, ChevronDown, History, ListChecks, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { Badge, Button, Card, ConfirmDialog, Dialog, EmptyState, ErrorNotice, Input, Label, PageHeader, Select, Skeleton, Spinner, Switch, Textarea } from "../components/ui";
import { keys, useApiMutation, useAutomationRuns, useAutomations } from "../hooks/queries";
import { api } from "../lib/api";
import { cn, formatDateTime, relativeTime } from "../lib/utils";
import { type PlainMessageKey, useI18n } from "../lib/i18n";
import { translateZodError } from "../lib/i18n/errors";
import { formatSchedule, shortWeekdays } from "../lib/i18n/schedule";

const KIND_META: Record<AutomationKind, { label: PlainMessageKey; icon: typeof Bell; hint: PlainMessageKey }> = {
  reminder: { label: "automations.kindReminder", icon: Bell, hint: "automations.kindReminderHint" },
  task_digest: { label: "automations.kindTaskDigest", icon: ListChecks, hint: "automations.kindTaskDigestHint" },
  agent_prompt: { label: "automations.kindAgentPrompt", icon: Bot, hint: "automations.kindAgentPromptHint" },
};

export default function AutomationsPage() {
  const i18n = useI18n();
  const { t } = i18n;
  const { data, isLoading, error, refetch } = useAutomations();
  const [searchParams, setSearchParams] = useSearchParams();
  const creating = searchParams.get("new") === "1";
  const editing = data?.automations.find((a) => a.id === searchParams.get("edit")) ?? null;
  const [deleting, setDeleting] = useState<Automation | null>(null);
  const [history, setHistory] = useState<Automation | null>(null);
  const [runFilter, setRunFilter] = useState<RunFilter>("all");
  const tz = data?.timezone ?? "UTC";

  const openForm = (id?: string) => {
    const next = new URLSearchParams(searchParams);
    next.delete("new");
    next.delete("edit");
    next.set(id ? "edit" : "new", id ?? "1");
    setSearchParams(next);
  };
  const closeForm = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("new");
    next.delete("edit");
    setSearchParams(next, { replace: true });
  };

  const toggle = useApiMutation(
    (a: Automation) => api(`/automations/${a.id}`, { method: "PATCH", body: { enabled: !a.enabled } }),
    { invalidate: [keys.automations, keys.today] },
  );
  const remove = useApiMutation((id: string) => api(`/automations/${id}`, { method: "DELETE" }), {
    invalidate: [keys.automations, keys.today],
    success: t("automations.deleted"),
    onSuccess: () => setDeleting(null),
  });

  const runNow = useApiMutation(
    (a: Automation) => api<{ run: AutomationRun }>(`/automations/${a.id}/run`, { method: "POST" }),
    {
      invalidate: [keys.automations, keys.notifications],
      success: ({ run }) =>
        run.status === "error"
          ? t("automations.runFailed", { error: run.error ?? t("automations.unknownError") })
          : run.status === "skipped"
            ? t("automations.runSkipped")
            : t("automations.runSucceeded"),
    },
  );

  const recentRuns = useMemo(() => {
    if (!data) return [];
    if (runFilter === "error") return data.failed_runs;
    return runFilter === "all" ? data.runs : data.runs.filter((r) => r.status === runFilter);
  }, [data, runFilter]);
  const byId = useMemo(() => new Map((data?.automations ?? []).map((a) => [a.id, a])), [data]);

  const { active, inactive, upcoming } = useMemo(() => {
    const all = data?.automations ?? [];
    return {
      active: all.filter((a) => a.enabled),
      inactive: all.filter((a) => !a.enabled),
      upcoming: all
        .filter((a) => a.enabled && a.next_run)
        .sort((a, b) => a.next_run!.localeCompare(b.next_run!))
        .slice(0, 5),
    };
  }, [data]);

  const row = (a: Automation) => {
    const meta = KIND_META[a.kind];
    const Icon = meta.icon;
    return (
      <li key={a.id} className="flex flex-wrap items-start gap-3 px-4 py-3 transition-colors hover:bg-subtle/60 sm:flex-nowrap">
        <div className={cn("mt-0.5 rounded-lg p-2", a.enabled ? "bg-accent-soft text-accent" : "bg-muted text-fg-subtle")}>
          <Icon className="h-4 w-4" />
        </div>
        {/* On a phone the text takes the whole row and the actions drop below it, so they can't crush the name. */}
        <div className="min-w-0 flex-1 basis-[calc(100%-3.25rem)] sm:basis-0">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => openForm(a.id)} className="max-w-full cursor-pointer truncate text-left font-medium hover:text-accent">
              {a.name}
            </button>
            {a.status === "failed" && <Badge tone="danger">{t("automations.lastRunFailed")}</Badge>}
            {a.status === "completed" && <Badge>{t("automations.statusCompleted")}</Badge>}
            {a.status === "running" && <Badge tone="accent">{t("automations.statusRunning")}</Badge>}
          </div>
          <p className="mt-0.5 text-sm text-fg-muted">{formatSchedule(a.schedule, i18n)}</p>
          <p className="mt-0.5 text-xs text-fg-subtle">
            {a.next_run && a.enabled
              ? t("automations.nextRun", { when: formatDateTime(a.next_run, tz, i18n.locale), relative: relativeTime(a.next_run, i18n) })
              : a.status === "completed"
                ? t("automations.finished")
                : a.enabled
                  ? t("automations.notScheduled")
                  : t("automations.paused")}
            {a.last_run && ` · ${t("automations.lastRun", { when: relativeTime(a.last_run, i18n) })}`}
            {a.run_count > 0 && ` · ${t("automations.runCount", { count: a.run_count })}`}
          </p>
          {a.last_error && <p className="mt-1 text-xs text-danger">{a.last_error}</p>}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => runNow.mutate(a)}
            disabled={a.status === "running" || (runNow.isPending && runNow.variables?.id === a.id)}
            aria-label={t("automations.runNowLabel", { name: a.name })}
            title={t("automations.runNowTitle")}
          >
            {runNow.isPending && runNow.variables?.id === a.id ? <Spinner className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </Button>
          <Button variant="ghost" size="icon" onClick={() => setHistory(a)} aria-label={t("automations.runHistoryLabel", { name: a.name })} title={t("automations.runHistoryTitle")}>
            <History className="h-4 w-4" />
          </Button>
          {a.status !== "completed" && (
            <Switch checked={a.enabled} onChange={() => toggle.mutate(a)} label={a.enabled ? t("automations.pauseName", { name: a.name }) : t("automations.resumeName", { name: a.name })} />
          )}
          <span className="mx-0.5 hidden h-4 w-px bg-border sm:block" aria-hidden />
          <Button variant="ghost" size="icon" onClick={() => openForm(a.id)} aria-label={t("automations.editName", { name: a.name })} title={t("common.edit")}>
            <Pencil className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" className="hover:text-danger" onClick={() => setDeleting(a)} aria-label={t("automations.deleteName", { name: a.name })} title={t("common.delete")}>
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </li>
    );
  };

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8 md:px-8">
      <PageHeader
        title={t("automations.title")}
        description={t("automations.description", { tz })}
        actions={
          <Button onClick={() => openForm()}>
            <Plus className="h-4 w-4" /> {t("automations.new")}
          </Button>
        }
      />

      {error ? (
        <ErrorNotice error={error} onRetry={() => void refetch()} />
      ) : isLoading ? (
        <div className="space-y-4" role="status" aria-label={t("common.loading")}>
          <div className="flex gap-2">
            <Skeleton className="h-24 flex-1 rounded-xl" />
            <Skeleton className="h-24 flex-1 rounded-xl" />
            <Skeleton className="hidden h-24 flex-1 rounded-xl sm:block" />
          </div>
          <div className="space-y-2 rounded-xl border border-border bg-surface p-4">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
          <span className="sr-only">{t("common.loading")}</span>
        </div>
      ) : !data?.automations.length && !data?.runs.length ? (
        <EmptyState
          icon={<CalendarClock className="h-9 w-9" />}
          title={t("automations.emptyTitle")}
          action={<Button variant="outline" onClick={() => openForm()}>{t("automations.emptyAction")}</Button>}
        >
          {t("automations.emptyBody")}
        </EmptyState>
      ) : (
        <div className="space-y-8">
          {upcoming.length > 0 && (
            <section>
              <h2 className="mb-2 text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("automations.upcoming")}</h2>
              <div className="flex gap-2 overflow-x-auto pb-1">
                {upcoming.map((a) => (
                  <button
                    type="button"
                    key={a.id}
                    onClick={() => openForm(a.id)}
                    className="min-w-44 cursor-pointer rounded-xl border border-border bg-surface px-4 py-3 text-left transition-colors hover:border-border-strong hover:bg-subtle"
                  >
                    <AlarmClock className="h-4 w-4 text-accent" />
                    <p className="mt-2 truncate text-sm font-medium text-fg">{a.name}</p>
                    <p className="text-xs text-fg-subtle">{relativeTime(a.next_run, i18n)}</p>
                    <p className="text-xs text-fg-subtle">{formatDateTime(a.next_run, tz, i18n.locale)}</p>
                  </button>
                ))}
              </div>
            </section>
          )}
          {active.length > 0 && (
            <section>
              <h2 className="mb-2 text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("automations.activeSchedules")}</h2>
              <Card>
                <ul className="divide-y divide-border">{active.map(row)}</ul>
              </Card>
            </section>
          )}
          {inactive.length > 0 && (
            <section>
              <h2 className="mb-2 text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("automations.pausedCompleted")}</h2>
              <Card>
                <ul className="divide-y divide-border">{inactive.map(row)}</ul>
              </Card>
            </section>
          )}
          <section>
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("automations.recentExecutions")}</h2>
              <RunFilterTabs value={runFilter} onChange={setRunFilter} />
            </div>
            {!recentRuns.length ? (
              <p className="text-sm text-fg-subtle">
                {runFilter === "all" ? t("automations.nothingRunYet") : runFilter === "error" ? t("automations.noFailedRuns") : t("automations.noSkippedRuns")}
              </p>
            ) : (
              <Card>
                <ul className="divide-y divide-border">
                  {recentRuns.slice(0, 20).map((r) => {
                    const owner = byId.get(r.automation_id);
                    return <RunItem key={r.id} run={r} tz={tz} showName onOpenHistory={owner ? () => setHistory(owner) : undefined} />;
                  })}
                </ul>
              </Card>
            )}
          </section>
        </div>
      )}

      <AutomationForm key={editing?.id ?? "new"} open={creating || !!editing} onClose={closeForm} tz={tz} automation={editing} />
      <RunHistoryDialog key={history?.id ?? "none"} automation={history} tz={tz} onClose={() => setHistory(null)} />
      <ConfirmDialog
        open={!!deleting}
        title={t("automations.deleteTitle")}
        message={t("automations.deleteMessage", { name: deleting?.name ?? "" })}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        loading={remove.isPending}
      />
    </div>
  );
}

type RunFilter = "all" | "error" | "skipped";
const RUN_FILTERS: Record<RunFilter, PlainMessageKey> = { all: "automations.filterAll", error: "automations.filterFailed", skipped: "automations.filterSkipped" };
const RUN_TONE = { success: "success", error: "danger", skipped: "warning", running: "accent" } as const;
const RUN_LABEL: Record<AutomationRun["status"], PlainMessageKey> = {
  success: "automations.statusSuccess",
  error: "automations.statusFailed",
  skipped: "automations.statusSkipped",
  running: "automations.statusRunning",
};

function RunFilterTabs({ value, onChange }: { value: RunFilter; onChange: (v: RunFilter) => void }) {
  const { t } = useI18n();
  return (
    <div className="flex gap-1 rounded-lg bg-subtle p-0.5" role="group" aria-label={t("automations.filterRunsLabel")}>
      {(Object.keys(RUN_FILTERS) as RunFilter[]).map((f) => (
        <button
          type="button"
          key={f}
          onClick={() => onChange(f)}
          aria-pressed={value === f}
          className={cn("cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium", value === f ? "bg-surface text-fg shadow-sm" : "text-fg-muted hover:text-fg")}
        >
          {t(RUN_FILTERS[f])}
        </button>
      ))}
    </div>
  );
}

function duration(run: AutomationRun): string {
  if (!run.finished_at) return "";
  const ms = Date.parse(run.finished_at) - Date.parse(run.started_at);
  if (!(ms >= 0)) return "";
  return ms < 1000 ? "<1s" : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** One execution; click to expand the full output or error. */
function RunItem({ run, tz, showName, onOpenHistory }: { run: AutomationRun; tz: string; showName?: boolean; onOpenHistory?: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const [open, setOpen] = useState(false);
  const detail = run.error ?? run.result ?? (run.status === "running" ? t("automations.runningEllipsis") : "");
  const took = duration(run);
  return (
    <li className="text-sm">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-start gap-3 px-4 py-2.5 text-left hover:bg-subtle">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">
            {showName ? run.automation_name : formatDateTime(run.started_at, tz, i18n.locale)}
          </p>
          <p className={cn("text-xs", open ? "hidden" : "truncate", run.status === "error" ? "text-danger" : "text-fg-subtle")}>{detail}</p>
        </div>
        <div className="shrink-0 text-right">
          <Badge tone={RUN_TONE[run.status]}>{t(RUN_LABEL[run.status])}</Badge>
          <p className="mt-0.5 text-xs text-fg-subtle" title={formatDateTime(run.started_at, tz, i18n.locale)}>
            {relativeTime(run.started_at, i18n)}
            {took && ` · ${took}`}
          </p>
        </div>
        <ChevronDown className={cn("mt-1 h-4 w-4 shrink-0 text-fg-subtle transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="space-y-2 px-4 pb-3">
          {detail ? (
            <p className={cn("whitespace-pre-wrap break-words rounded-lg bg-subtle px-3 py-2 text-xs", run.status === "error" ? "text-danger" : "text-fg-muted")}>{detail}</p>
          ) : (
            <p className="text-xs text-fg-subtle">{t("automations.noOutput")}</p>
          )}
          <p className="text-xs text-fg-subtle">
            {t("automations.started", { when: formatDateTime(run.started_at, tz, i18n.locale) })}
            {run.finished_at && ` · ${t("automations.finishedAt", { when: formatDateTime(run.finished_at, tz, i18n.locale) })}`}
            {onOpenHistory && (
              <>
                {" · "}
                <button type="button" onClick={onOpenHistory} className="text-accent hover:underline">
                  {t("automations.allRunsOfAutomation")}
                </button>
              </>
            )}
          </p>
        </div>
      )}
    </li>
  );
}

function RunHistoryDialog({ automation, tz, onClose }: { automation: Automation | null; tz: string; onClose: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const [filter, setFilter] = useState<RunFilter>("all");
  const query = useAutomationRuns(automation?.id ?? null, filter === "all" ? undefined : filter);
  const runs = query.data?.pages.flatMap((p) => p.runs) ?? [];
  return (
    <Dialog open={!!automation} onClose={onClose} title={automation ? t("automations.runHistoryDialogTitle", { name: automation.name }) : t("automations.runHistoryTitle")}>
      {automation && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-fg-subtle">
              {formatSchedule(automation.schedule, i18n)}
              {automation.run_count > 0 && ` · ${t("automations.runsInTotal", { count: automation.run_count })}`}
            </p>
            <RunFilterTabs value={filter} onChange={setFilter} />
          </div>
          {query.error ? (
            <ErrorNotice error={query.error} onRetry={() => void query.refetch()} />
          ) : query.isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : !runs.length ? (
            <p className="py-6 text-center text-sm text-fg-subtle">
              {filter === "all" ? t("automations.neverRan") : filter === "error" ? t("automations.noFailedRuns") : t("automations.noSkippedRuns")}
            </p>
          ) : (
            <Card>
              <ul className="max-h-[50vh] divide-y divide-border overflow-y-auto">
                {runs.map((r) => (
                  <RunItem key={r.id} run={r} tz={tz} />
                ))}
              </ul>
            </Card>
          )}
          {query.hasNextPage && (
            <Button variant="outline" className="w-full" onClick={() => void query.fetchNextPage()} loading={query.isFetchingNextPage}>
              {t("common.loadMore")}
            </Button>
          )}
        </div>
      )}
    </Dialog>
  );
}

/**
 * "YYYY-MM-DDTHH:MM" for 09:00 on the next calendar day in `timeZone`.
 * A one-off schedule is read in the owner's timezone, which may not be this browser's,
 * and a 24-hour jump can land on the day after tomorrow when daylight saving starts.
 */
export function tomorrowAt9(timeZone: string, now = new Date()): string {
  const today = getZonedParts(now, timeZone);
  const next = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}T09:00`;
}

function AutomationForm({ open, onClose, tz, automation }: { open: boolean; onClose: () => void; tz: string; automation?: Automation | null }) {
  const i18n = useI18n();
  const { t } = i18n;
  const weekdays = useMemo(() => shortWeekdays(i18n.locale), [i18n.locale]);
  // Remounted per automation (via `key`), so editing starts from the saved values.
  const initial = automation?.schedule;
  const [kind, setKind] = useState<AutomationKind>(automation?.kind ?? "reminder");
  const [name, setName] = useState(automation?.name ?? "");
  const [message, setMessage] = useState(automation?.message ?? "");
  const [type, setType] = useState<ScheduleSpec["type"]>(initial?.type ?? "once");
  const [at, setAt] = useState(initial?.type === "once" ? initial.at : tomorrowAt9(tz));
  const [time, setTime] = useState(initial && "time" in initial ? initial.time : "09:00");
  const [days, setDays] = useState<number[]>(initial?.type === "weekly" ? initial.days : [1]);
  const [day, setDay] = useState(initial?.type === "monthly" ? initial.day : 1);
  const [minutes, setMinutes] = useState(initial?.type === "interval" ? initial.minutes : 60);

  const schedule: ScheduleSpec =
    type === "once"
      ? { type, at }
      : type === "daily"
        ? { type, time }
        : type === "weekly"
          ? { type, days, time }
          : type === "monthly"
            ? { type, day, time }
            : { type, minutes };

  const preview = useMemo(() => {
    const parsed = scheduleSpecSchema.safeParse(schedule);
    if (!parsed.success) {
      return {
        valid: false as const,
        spec: null,
        error: translateZodError(parsed.error, i18n, t("automations.invalidSchedule")),
        runs: [] as Date[],
      };
    }
    const runs = upcomingRuns(parsed.data, tz, new Date(), 3);
    if (!runs.length) {
      return {
        valid: true as const,
        spec: parsed.data,
        error: type === "once" ? t("errors.scheduleTimeInPast") : t("automations.neverRuns"),
        runs,
      };
    }
    return { valid: true as const, spec: parsed.data, error: null, runs };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(schedule), tz, i18n, t]);

  const reset = () => {
    setName("");
    setMessage("");
    setKind("reminder");
    setType("once");
    setAt(tomorrowAt9(tz));
  };
  const save = useApiMutation(
    () => {
      const finalName = name.trim() || message.trim().slice(0, 80) || t(KIND_META[kind].label);
      if (!automation) return api("/automations", { method: "POST", body: { name: finalName, kind, message, schedule } });
      // Saving a finished one-off with a new schedule brings it back to life.
      const revive = automation.status === "completed" ? { enabled: true } : {};
      return api(`/automations/${automation.id}`, { method: "PATCH", body: { name: finalName, message, schedule, ...revive } });
    },
    {
      invalidate: [keys.automations, keys.today],
      success: automation ? t("automations.savedToast") : t("automations.scheduledToast"),
      onSuccess: () => {
        if (!automation) reset();
        onClose();
      },
    },
  );
  const needsMessage = kind !== "task_digest";

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={automation ? t("automations.editTitle") : t("automations.newTitle")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" form="automation-form" loading={save.isPending} disabled={(needsMessage && !message.trim()) || !!preview.error}>
            {automation ? t("common.save") : t("common.create")}
          </Button>
        </>
      }
    >
      <form
        id="automation-form"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!((needsMessage && !message.trim()) || !!preview.error) && !save.isPending) save.mutate(undefined);
        }}
      >
        {!automation && (
          <div className="grid grid-cols-3 gap-2">
            {(Object.keys(KIND_META) as AutomationKind[]).map((k) => {
              const Icon = KIND_META[k].icon;
              return (
                <button type="button"
                  key={k}
                  onClick={() => setKind(k)}
                  className={cn(
                    "flex flex-col items-center gap-1.5 rounded-lg border px-2 py-3 text-xs font-medium transition-colors",
                    kind === k ? "border-accent bg-accent-soft text-accent" : "border-border text-fg-muted hover:bg-subtle",
                )}
              >
                <Icon className="h-4 w-4" />
                {t(KIND_META[k].label)}
              </button>
            );
          })}
        </div>
        )}
        <p className="text-xs text-fg-subtle">{t(KIND_META[kind].hint)}</p>
        <div>
          <Label htmlFor="auto-name" hint={t("common.optional")}>
            {t("automations.fieldName")}
          </Label>
          <Input id="auto-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder={kind === "task_digest" ? t("automations.namePlaceholderDigest") : t("automations.namePlaceholderReminder")} />
        </div>
        {needsMessage && (
          <div>
            <Label htmlFor="auto-message">{kind === "reminder" ? t("automations.fieldReminderMessage") : t("automations.fieldPrompt")}</Label>
            <Textarea
              id="auto-message"
              rows={kind === "agent_prompt" ? 3 : 2}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={4000}
              placeholder={kind === "reminder" ? t("automations.placeholderReminder") : t("automations.placeholderPrompt")}
            />
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2 sm:col-span-1">
            <Label htmlFor="auto-type">{t("automations.fieldRepeat")}</Label>
            <Select id="auto-type" value={type} onChange={(e) => setType(e.target.value as ScheduleSpec["type"])}>
              <option value="once">{t("automations.repeatOnce")}</option>
              <option value="daily">{t("automations.repeatDaily")}</option>
              <option value="weekly">{t("automations.repeatWeekly")}</option>
              <option value="monthly">{t("automations.repeatMonthly")}</option>
              <option value="interval">{t("automations.repeatInterval")}</option>
            </Select>
          </div>
          <div className="col-span-2 sm:col-span-1">
            {type === "once" ? (
              <>
                <Label htmlFor="auto-at">{t("automations.fieldWhen")}</Label>
                <Input id="auto-at" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
              </>
            ) : type === "interval" ? (
              <>
                <Label htmlFor="auto-min" hint={t("automations.minutesHint")}>{t("automations.fieldMinutes")}</Label>
                <Input id="auto-min" type="number" min={15} max={44640} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />
              </>
            ) : (
              <>
                <Label htmlFor="auto-time">{t("automations.fieldTime")}</Label>
                <Input id="auto-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
              </>
            )}
          </div>
        </div>
        {type === "weekly" && (
          <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {([
              ["automations.presetWeekdays", [1, 2, 3, 4, 5]],
              ["automations.presetWeekends", [0, 6]],
              ["automations.presetEveryDay", [0, 1, 2, 3, 4, 5, 6]],
            ] as const).map(([key, set]) => (
              <button
                type="button"
                key={key}
                onClick={() => setDays([...set])}
                className="rounded-full border border-border px-2.5 py-0.5 text-xs text-fg-muted hover:bg-subtle"
              >
                {t(key)}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("automations.daysOfWeek")}>
            {weekdays.map((d, i) => (
              <button type="button"
                key={i}
                onClick={() => setDays((cur) => (cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i]))}
                aria-pressed={days.includes(i)}
                className={cn(
                  "h-9 w-11 rounded-lg border text-xs font-medium",
                  days.includes(i) ? "border-accent bg-accent-soft text-accent" : "border-border text-fg-muted",
                )}
              >
                {d}
              </button>
            ))}
          </div>
          </div>
        )}
        {type === "monthly" && (
          <div>
            <Label htmlFor="auto-day" hint={t("automations.dayOfMonthHint")}>
              {t("automations.fieldDayOfMonth")}
            </Label>
            <Input id="auto-day" type="number" min={1} max={31} value={day} onChange={(e) => setDay(Number(e.target.value))} />
          </div>
        )}
        <p className="rounded-lg bg-subtle px-3 py-2 text-xs text-fg-muted">
          <span className="font-medium text-fg">
            {type === "weekly" && !days.length
              ? t("automations.noDaysSelected")
              : preview.spec
                ? formatSchedule(preview.spec, i18n)
                : t("automations.invalidSchedule")}
          </span>{" "}
          · {tz}
          {preview.error ? (
            <span className="mt-1 block text-danger">{preview.error}</span>
          ) : (
            <span className="mt-1 block">
              {preview.runs.length === 1
                ? t("automations.runsSingle", { runs: preview.runs.map((d) => `${formatDateTime(d.toISOString(), tz, i18n.locale)} (${relativeTime(d.toISOString(), i18n)})`).join(" · ") })
                : t("automations.nextRuns", { runs: preview.runs.map((d) => `${formatDateTime(d.toISOString(), tz, i18n.locale)} (${relativeTime(d.toISOString(), i18n)})`).join(" · ") })}
            </span>
          )}
        </p>
      </form>
    </Dialog>
  );
}
