import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { EVENT_STATUSES, type EventStatus, type EventSummary } from "@talorys/shared";
import { Activity, Check, RotateCw, Search, ShieldAlert, Trash2, X } from "lucide-react";
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorNotice, Input, Select, Spinner } from "../ui";
import {
  keys,
  taskDataKeys,
  useApiMutation,
  useEventApprovals,
  useEventSources,
  useEventsList,
} from "../../hooks/queries";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { EventDetailDialog } from "./EventDetailDialog";
import { actionTypeKey, EventStatusBadge, eventStatusKey } from "./EventLabels";

const PAGE_SIZE = 20;

export function EventActivityTab({ onGoToSources }: { onGoToSources: () => void }) {
  const qc = useQueryClient();
  const i18n = useI18n();
  const { t } = i18n;
  const [sourceId, setSourceId] = useState("");
  const [eventType, setEventType] = useState("");
  const [status, setStatus] = useState<EventStatus | "all">("all");
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const sources = useEventSources();
  const approvals = useEventApprovals();
  const list = useEventsList({
    source_id: sourceId || undefined,
    event_type: eventType || undefined,
    status,
    q: q.trim() || undefined,
    limit: PAGE_SIZE,
    offset,
  });

  const retry = useApiMutation((id: string) => api(`/events/${id}/retry`, { method: "POST", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.eventApprovals, keys.today, keys.notifications, ...taskDataKeys],
    success: t("events.retried"),
    onError: () => {
      void qc.invalidateQueries({ queryKey: keys.events });
      void qc.invalidateQueries({ queryKey: keys.eventStats });
      void qc.invalidateQueries({ queryKey: keys.eventApprovals });
    },
  });

  const remove = useApiMutation((id: string) => api(`/events/${id}`, { method: "DELETE" }), {
    invalidate: [keys.events, keys.eventStats, keys.today],
    success: t("events.deleted"),
  });

  const clearHistory = useApiMutation(() => api<{ deleted: number }>("/events", { method: "DELETE", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.today],
    success: (r) => t("events.clearedHistory", { count: r.deleted }),
    onSuccess: () => {
      setConfirmClear(false);
      setOffset(0);
    },
  });

  const approve = useApiMutation((runId: string) => api(`/events/approvals/${runId}/approve`, { method: "POST", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.eventApprovals, keys.today, keys.notifications, ...taskDataKeys],
    success: t("events.approved"),
    onError: () => {
      void qc.invalidateQueries({ queryKey: keys.eventApprovals });
      void qc.invalidateQueries({ queryKey: keys.events });
      void qc.invalidateQueries({ queryKey: keys.eventStats });
    },
  });

  const reject = useApiMutation((runId: string) => api(`/events/approvals/${runId}/reject`, { method: "POST", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.eventApprovals, keys.today],
    success: t("events.rejected"),
  });

  const hasFilters = !!(sourceId || eventType || status !== "all" || q.trim());
  const data = list.data;
  const events = data?.events ?? [];
  const total = data?.total ?? 0;

  return (
    <div className="space-y-6">
      {(approvals.data?.length ?? 0) > 0 && (
        <Card className="border-warning/40">
          <div className="border-b border-border px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <ShieldAlert className="h-4 w-4 text-warning" />
              {t("events.approvalsTitle")}
              <Badge tone="warning">{approvals.data!.length}</Badge>
            </div>
            <p className="mt-0.5 text-xs text-fg-muted">{t("events.approvalsHint")}</p>
          </div>
          <ul className="divide-y divide-border">
            {approvals.data!.map(({ run, event }) => (
              <li key={run.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    <Badge tone="accent">{t(actionTypeKey(run.action_type))}</Badge>
                    <button type="button" onClick={() => setSelectedId(event.id)} className="truncate text-left hover:underline">
                      {event.title}
                    </button>
                  </div>
                  <p className="mt-0.5 text-xs text-fg-subtle">
                    {event.source_name} · <span className="font-mono">{event.event_type}</span> · {relativeTime(run.created_at, i18n)}
                  </p>
                  {run.rendered_preview && (
                    <p className="mt-1 line-clamp-2 break-words text-xs text-fg-muted">
                      {String(run.rendered_preview.content ?? run.rendered_preview.title ?? run.rendered_preview.body ?? "")}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button size="sm" onClick={() => approve.mutate(run.id)} loading={approve.isPending && approve.variables === run.id}>
                    <Check className="h-3.5 w-3.5" /> {t("events.approve")}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => reject.mutate(run.id)} loading={reject.isPending && reject.variables === run.id}>
                    <X className="h-3.5 w-3.5" /> {t("events.reject")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* Filter Bar */}
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,1fr))_auto]">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-fg-subtle" />
          <Input
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setOffset(0);
            }}
            placeholder={t("events.searchPlaceholder")}
            aria-label={t("events.searchPlaceholder")}
            className="pl-9"
          />
        </div>
        <Select
          value={sourceId}
          onChange={(e) => {
            setSourceId(e.target.value);
            setOffset(0);
          }}
          aria-label={t("events.filterAllSources")}
        >
          <option value="">{t("events.filterAllSources")}</option>
          {(sources.data?.sources ?? []).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
        <Select
          value={eventType}
          onChange={(e) => {
            setEventType(e.target.value);
            setOffset(0);
          }}
          aria-label={t("events.filterAllTypes")}
        >
          <option value="">{t("events.filterAllTypes")}</option>
          {(data?.event_types ?? []).map((et) => (
            <option key={et} value={et}>
              {et}
            </option>
          ))}
        </Select>
        <Select
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as EventStatus | "all");
            setOffset(0);
          }}
          aria-label={t("events.filterAllStatuses")}
        >
          <option value="all">{t("events.filterAllStatuses")}</option>
          {EVENT_STATUSES.map((st) => (
            <option key={st} value={st}>
              {t(eventStatusKey(st))}
            </option>
          ))}
        </Select>
        {total > 0 && (
          <Button variant="outline" size="md" onClick={() => setConfirmClear(true)}>
            {t("events.clearHistory")}
          </Button>
        )}
      </div>

      {list.error ? (
        <ErrorNotice error={list.error} onRetry={() => void list.refetch()} />
      ) : list.isLoading && !data ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : events.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Activity className="h-8 w-8" />}
            title={hasFilters ? t("events.emptyFiltered") : t("events.emptyTitle")}
            action={
              !hasFilters ? (
                <Button variant="outline" onClick={onGoToSources}>
                  {t("events.goToSources")}
                </Button>
              ) : undefined
            }
          >
            {!hasFilters ? t("events.emptyBody") : undefined}
          </EmptyState>
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-border">
            {events.map((ev) => (
              <EventRow
                key={ev.id}
                event={ev}
                onOpen={() => setSelectedId(ev.id)}
                onRetry={() => retry.mutate(ev.id)}
                retrying={retry.isPending && retry.variables === ev.id}
                onDelete={() => remove.mutate(ev.id)}
              />
            ))}
          </ul>
          {total > PAGE_SIZE && (
            <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-fg-muted">
              <span>
                {t("events.paginationShowing", {
                  from: offset + 1,
                  to: Math.min(offset + events.length, total),
                  total,
                })}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
                  {t("events.prevPage")}
                </Button>
                <Button variant="outline" size="sm" disabled={!data?.has_more} onClick={() => setOffset(offset + PAGE_SIZE)}>
                  {t("events.nextPage")}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}

      <EventDetailDialog eventId={selectedId} onClose={() => setSelectedId(null)} />

      <ConfirmDialog
        open={confirmClear}
        title={t("events.clearHistoryTitle")}
        message={t("events.clearHistoryBody")}
        confirmLabel={t("events.clearHistory")}
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => clearHistory.mutate(undefined)}
        loading={clearHistory.isPending}
      />
    </div>
  );
}

function EventRow({
  event,
  onOpen,
  onRetry,
  retrying,
  onDelete,
}: {
  event: EventSummary;
  onOpen: () => void;
  onRetry: () => void;
  retrying: boolean;
  onDelete: () => void;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const canRetry = !event.is_imported && (event.status === "failed" || event.status === "partially_failed");
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3 hover:bg-subtle/60 sm:flex-nowrap">
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium text-fg">{event.title}</span>
          <EventStatusBadge status={event.status} />
          {event.plan_warning && <Badge tone="warning">{t("events.actionLimitBadge")}</Badge>}
          {event.is_test && <Badge tone="accent">{t("events.testBadge")}</Badge>}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-fg-subtle">
          <span className="font-medium text-fg-muted">{event.source_name}</span>
          <span className="font-mono">{event.event_type}</span>
          <span>{relativeTime(event.received_at, i18n)}</span>
          {event.action_summary.types.length > 0 && (
            <span className="text-fg-muted">
              · {event.action_summary.types.map((at) => t(actionTypeKey(at))).join(", ")}
            </span>
          )}
        </div>
        {event.last_error && <p className="mt-1 line-clamp-2 text-xs text-danger">{event.last_error}</p>}
      </button>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {canRetry && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onRetry}
            loading={retrying}
            aria-label={t("events.retry")}
            title={t("events.retry")}
          >
            <RotateCw className="h-4 w-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" onClick={onDelete} aria-label={t("events.deleteEvent")} title={t("events.deleteEvent")}>
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
    </li>
  );
}
