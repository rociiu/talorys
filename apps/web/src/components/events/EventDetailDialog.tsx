import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Check, RotateCw, Sparkles, Trash2, X } from "lucide-react";
import { Badge, Button, Dialog, ErrorNotice, Spinner } from "../ui";
import { keys, taskDataKeys, useApiMutation, useEventDetail, useTimezone } from "../../hooks/queries";
import { api } from "../../lib/api";
import { formatDateTime } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { actionTypeKey, EventStatusBadge, sourceTypeKey } from "./EventLabels";

export function EventDetailDialog({ eventId, onClose }: { eventId: string | null; onClose: () => void }) {
  const qc = useQueryClient();
  const i18n = useI18n();
  const { t } = i18n;
  const tz = useTimezone();
  const detail = useEventDetail(eventId);

  const retry = useApiMutation(() => api(`/events/${eventId}/retry`, { method: "POST", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.eventApprovals, keys.today, keys.notifications, ...taskDataKeys],
    success: t("events.retried"),
    onError: () => {
      void qc.invalidateQueries({ queryKey: keys.events });
      void qc.invalidateQueries({ queryKey: keys.eventStats });
      void qc.invalidateQueries({ queryKey: keys.eventApprovals });
      if (eventId) void qc.invalidateQueries({ queryKey: keys.eventDetail(eventId) });
    },
  });

  const remove = useApiMutation(() => api(`/events/${eventId}`, { method: "DELETE" }), {
    invalidate: [keys.events, keys.eventStats, keys.today],
    success: t("events.deleted"),
    onSuccess: onClose,
  });

  const approve = useApiMutation((runId: string) => api(`/events/approvals/${runId}/approve`, { method: "POST", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.eventApprovals, keys.today, keys.notifications, ...taskDataKeys],
    success: t("events.approved"),
    onError: () => {
      void qc.invalidateQueries({ queryKey: keys.eventApprovals });
      void qc.invalidateQueries({ queryKey: keys.events });
      void qc.invalidateQueries({ queryKey: keys.eventStats });
      if (eventId) void qc.invalidateQueries({ queryKey: keys.eventDetail(eventId) });
    },
  });

  const reject = useApiMutation((runId: string) => api(`/events/approvals/${runId}/reject`, { method: "POST", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.eventApprovals, keys.today],
    success: t("events.rejected"),
  });

  const data = detail.data;
  const ev = data?.event;
  const canRetry = !!ev && !ev.is_imported && (ev.status === "failed" || ev.status === "partially_failed");

  return (
    <Dialog
      open={!!eventId}
      onClose={onClose}
      title={ev ? ev.title : t("events.detailTitle")}
      wide
      footer={
        ev ? (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button variant="outline" size="sm" className="text-danger" onClick={() => remove.mutate(undefined)} loading={remove.isPending}>
              <Trash2 className="h-3.5 w-3.5" /> {t("events.deleteEvent")}
            </Button>
            <div className="flex items-center gap-2">
              {canRetry && (
                <Button variant="outline" size="sm" onClick={() => retry.mutate(undefined)} loading={retry.isPending}>
                  <RotateCw className="h-3.5 w-3.5" /> {t("events.retry")}
                </Button>
              )}
              <Button variant="secondary" size="sm" onClick={onClose}>
                {t("common.close")}
              </Button>
            </div>
          </div>
        ) : undefined
      }
    >
      {detail.error ? (
        <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />
      ) : detail.isLoading || !data || !ev ? (
        <div className="flex justify-center py-10">
          <Spinner />
        </div>
      ) : (
        <div className="space-y-5 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <EventStatusBadge status={ev.status} />
            <Badge>{t(sourceTypeKey(ev.source_type))}</Badge>
            <span className="font-mono text-xs text-fg-muted">{ev.event_type}</span>
            {ev.is_test && <Badge tone="accent">{t("events.testBadge")}</Badge>}
            {ev.is_imported && <Badge>{t("events.importedBadge")}</Badge>}
          </div>

          {ev.description && <p className="whitespace-pre-wrap break-words text-fg-muted">{ev.description}</p>}

          {ev.last_error && (
            <div role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
              <span className="font-semibold">{t("events.detailError")}: </span>
              {ev.last_error}
            </div>
          )}

          {ev.plan_warning && (
            <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-fg">
              <span className="font-semibold">{t("events.detailPlanWarning")}: </span>
              {ev.plan_warning}
            </div>
          )}

          {ev.last_schedule_error && (
            <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-fg">
              <span className="font-semibold">{t("events.detailScheduleError")}: </span>
              {ev.last_schedule_error}
            </div>
          )}

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-border bg-subtle p-3 text-xs sm:grid-cols-3">
            <div>
              <dt className="text-fg-subtle">{t("events.detailSource")}</dt>
              <dd className="mt-0.5 font-medium text-fg">{ev.source_name}</dd>
            </div>
            <div>
              <dt className="text-fg-subtle">{t("events.detailExternalId")}</dt>
              <dd className="mt-0.5 truncate font-mono text-fg" title={ev.external_id}>{ev.external_id}</dd>
            </div>
            <div>
              <dt className="text-fg-subtle">{t("events.detailAttempts")}</dt>
              <dd className="mt-0.5 font-medium tabular-nums text-fg">{ev.attempts}</dd>
            </div>
            <div>
              <dt className="text-fg-subtle">{t("events.detailReceived")}</dt>
              <dd className="mt-0.5 text-fg">{formatDateTime(ev.received_at, tz, i18n.locale)}</dd>
            </div>
            {ev.occurred_at && (
              <div>
                <dt className="text-fg-subtle">{t("events.detailOccurred")}</dt>
                <dd className="mt-0.5 text-fg">{formatDateTime(ev.occurred_at, tz, i18n.locale)}</dd>
              </div>
            )}
            {ev.processed_at && (
              <div>
                <dt className="text-fg-subtle">{t("events.detailProcessed")}</dt>
                <dd className="mt-0.5 text-fg">{formatDateTime(ev.processed_at, tz, i18n.locale)}</dd>
              </div>
            )}
          </dl>

          {ev.ai_classification && (
            <div className="space-y-1.5 rounded-lg border border-accent/25 bg-accent-soft/50 p-3">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-accent">
                <Sparkles className="h-3.5 w-3.5" /> {t("events.detailAiClassification")}
              </div>
              <p className="text-sm text-fg">{ev.ai_classification.summary}</p>
              <div className="flex flex-wrap gap-2 text-xs text-fg-muted">
                <Badge>{ev.ai_classification.category}</Badge>
                <Badge tone={ev.ai_classification.importance === "urgent" ? "danger" : ev.ai_classification.importance === "high" ? "warning" : "neutral"}>
                  {ev.ai_classification.importance}
                </Badge>
                <Badge tone="accent">{t(actionTypeKey(ev.ai_classification.suggested_action))}</Badge>
                <span>{Math.round(ev.ai_classification.confidence * 100)}%</span>
              </div>
            </div>
          )}

          <div>
            <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.detailMatchedRules")}</h3>
            {ev.matched_rules.length === 0 ? (
              <p className="text-xs text-fg-subtle">{t("events.detailNoMatchedRules")}</p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {ev.matched_rules.map((r) => (
                  <li key={`${r.rule_id}-${r.rule_version}`}>
                    <Badge tone="accent">
                      {r.rule_name} · {t("events.ruleVersion", { version: r.rule_version })}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.detailActions")}</h3>
            {data.action_runs.length === 0 ? (
              <p className="text-xs text-fg-subtle">{t("events.detailNoActions")}</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border">
                {data.action_runs.map((run) => (
                  <li key={run.id} className="space-y-1.5 px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{t(actionTypeKey(run.action_type))}</span>
                        <Badge
                          tone={
                            run.status === "succeeded"
                              ? "success"
                              : run.status === "failed"
                                ? "danger"
                                : run.status === "awaiting_approval"
                                  ? "warning"
                                  : "neutral"
                          }
                        >
                          {run.status}
                        </Badge>
                        {run.rule_name && (
                          <span className="text-xs text-fg-subtle">
                            {run.rule_name}
                            {run.rule_version > 0 ? ` (${t("events.ruleVersion", { version: run.rule_version })})` : ""}
                          </span>
                        )}
                      </div>
                      {run.status === "awaiting_approval" && (
                        <div className="flex items-center gap-1.5">
                          <Button size="sm" onClick={() => approve.mutate(run.id)} loading={approve.isPending && approve.variables === run.id}>
                            <Check className="h-3.5 w-3.5" /> {t("events.approve")}
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => reject.mutate(run.id)} loading={reject.isPending && reject.variables === run.id}>
                            <X className="h-3.5 w-3.5" /> {t("events.reject")}
                          </Button>
                        </div>
                      )}
                    </div>
                    {run.error && <p className="text-xs text-danger">{run.error}</p>}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {(data.linked_entities.tasks.length > 0 || data.linked_entities.notes.length > 0 || data.linked_entities.memories.length > 0) && (
            <div>
              <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.detailLinkedEntities")}</h3>
              <div className="flex flex-wrap gap-2">
                {data.linked_entities.tasks.map((task) => (
                  <Link
                    key={task.id}
                    to={`/tasks?view=open&task=${encodeURIComponent(task.id)}`}
                    onClick={onClose}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-subtle px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-muted"
                  >
                    {t("events.detailOpenTask")}: {task.title}
                    <ArrowUpRight className="h-3 w-3" />
                  </Link>
                ))}
                {data.linked_entities.notes.map((note) => (
                  <Link
                    key={note.id}
                    to={`/notes/${note.id}`}
                    onClick={onClose}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-subtle px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-muted"
                  >
                    {t("events.detailOpenNote")}: {note.title}
                    <ArrowUpRight className="h-3 w-3" />
                  </Link>
                ))}
                {data.linked_entities.memories.map((mem) => (
                  <Link
                    key={mem.id}
                    to="/memory"
                    onClick={onClose}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-subtle px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-muted"
                  >
                    {t("events.detailOpenMemory")}: {mem.content.slice(0, 60)}
                    <ArrowUpRight className="h-3 w-3" />
                  </Link>
                ))}
              </div>
            </div>
          )}

          <div>
            <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.detailPayload")}</h3>
            <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-subtle p-3 font-mono text-xs leading-5 text-fg">
              {JSON.stringify(ev.payload, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </Dialog>
  );
}
