import { useSearchParams } from "react-router";
import { Play } from "lucide-react";
import { Badge, Button, PageHeader } from "../components/ui";
import { EventActivityTab } from "../components/events/EventActivityTab";
import { EventRulesTab } from "../components/events/EventRulesTab";
import { EventSourcesTab } from "../components/events/EventSourcesTab";
import { keys, taskDataKeys, useApiMutation, useEventStats } from "../hooks/queries";
import { api } from "../lib/api";
import { cn } from "../lib/utils";
import { useI18n } from "../lib/i18n";

const TABS = ["activity", "sources", "rules"] as const;
type Tab = (typeof TABS)[number];

export default function EventsPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const param = searchParams.get("tab");
  const tab: Tab = TABS.find((x) => x === param) ?? "activity";
  const setTab = (next: Tab) => setSearchParams(next === "activity" ? {} : { tab: next }, { replace: true });

  const stats = useEventStats();
  const processNow = useApiMutation(() => api("/events/process", { method: "POST", body: {} }), {
    invalidate: [keys.events, keys.eventStats, keys.eventApprovals, keys.today, keys.notifications, ...taskDataKeys],
    success: t("events.processed"),
  });

  const s = stats.data;

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-8 md:px-8">
      <PageHeader
        title={t("events.title")}
        description={t("events.description")}
        actions={
          s && s.pending_count > 0 ? (
            <Button variant="outline" size="sm" onClick={() => processNow.mutate(undefined)} loading={processNow.isPending}>
              <Play className="h-3.5 w-3.5" /> {t("events.processNow")} ({s.pending_count})
            </Button>
          ) : undefined
        }
      />

      {s && (
        <div className="mb-5 flex flex-wrap items-center gap-2 text-xs">
          <Badge>{t("events.statsToday", { count: s.accepted_today, limit: s.daily_limit })}</Badge>
          {s.pending_count > 0 && <Badge tone="accent">{t("events.statsPending", { count: s.pending_count })}</Badge>}
          {s.failed_count > 0 && <Badge tone="danger">{t("events.statsFailed", { count: s.failed_count })}</Badge>}
          {s.partially_failed_count > 0 && (
            <Badge tone="warning">{t("events.statsPartiallyFailed", { count: s.partially_failed_count })}</Badge>
          )}
          {s.awaiting_approval_count > 0 && (
            <Badge tone="warning">{t("events.statsApprovals", { count: s.awaiting_approval_count })}</Badge>
          )}
        </div>
      )}

      <div className="mb-6 flex gap-1 overflow-x-auto border-b border-border" role="tablist" aria-label={t("events.title")}>
        {(
          [
            ["activity", "events.tabActivity"],
            ["sources", "events.tabSources"],
            ["rules", "events.tabRules"],
          ] as const
        ).map(([id, labelKey]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn(
              "-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              tab === id ? "border-accent text-fg" : "border-transparent text-fg-muted hover:text-fg",
            )}
          >
            {t(labelKey)}
          </button>
        ))}
      </div>

      <div className="animate-fade-in">
        {tab === "activity" && <EventActivityTab onGoToSources={() => setTab("sources")} />}
        {tab === "sources" && <EventSourcesTab />}
        {tab === "rules" && <EventRulesTab />}
      </div>
    </div>
  );
}
