import {
  type EventActionType,
  getZonedParts,
  type TodayEventItem,
  type TodayEventsSummary,
  type TodayOverview,
  type TodaySuggestion,
  zonedTimeToUtc,
} from "@talorys/shared";
import type { Services } from "./container";
import { localDayBounds } from "./time";

function localDate(at: Date, timezone: string): string {
  const p = getZonedParts(at, timezone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function suggestion(counts: TodayOverview["counts"], projects: TodayOverview["projects"]): TodaySuggestion | null {
  if (counts.overdue > 0) return { kind: "review_overdue", count: counts.overdue };
  const approaching = projects.find((p) => p.due_soon_tasks > 0 || p.overdue_tasks > 0);
  if (approaching) {
    return {
      kind: "plan_project",
      project_id: approaching.id,
      project_name: approaching.name,
      count: approaching.due_soon_tasks + approaching.overdue_tasks,
    };
  }
  const active = projects.find((p) => p.open_tasks > 0);
  if (active) return { kind: "review_project", project_id: active.id, project_name: active.name, count: active.open_tasks };
  if (counts.open === 0) return { kind: "create_first_task" };
  return null;
}

/** Bounded event activity summary for Today. Deterministic SQL only; never triggers AI. */
function buildTodayEvents(s: Services): TodayEventsSummary {
  s.eventExecutor.expireStaleApprovalsAndReconcile();
  const activeSources = s.eventSourcesRepo.countActive();
  const failedCount = s.eventsRepo.countByStatus("failed") + s.eventsRepo.countByStatus("partially_failed");
  const pendingApprovals = s.eventActionRunsRepo.countAwaitingApproval();
  const pendingEvents = s.eventsRepo.countPending();

  interface RecentRow {
    id: string;
    source_name: string;
    source_type: TodayEventItem["source_type"];
    event_type: string;
    title: string;
    status: TodayEventItem["status"];
    received_at: string;
    action_types_csv: string | null;
    created_task_id: string | null;
    created_note_id: string | null;
  }

  const rows = s.db.all<RecentRow>(
    `SELECT e.id, e.source_name, e.source_type, e.event_type, e.title, e.status, e.received_at,
       (SELECT group_concat(r.action_type) FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.status IN ('succeeded','awaiting_approval')) AS action_types_csv,
       (SELECT r.target_entity_id FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.target_entity_type = 'task' AND r.status = 'succeeded' LIMIT 1) AS created_task_id,
       (SELECT r.target_entity_id FROM tal_event_action_runs r WHERE r.event_id = e.id AND r.target_entity_type = 'note' AND r.status = 'succeeded' LIMIT 1) AS created_note_id
     FROM tal_events e
     WHERE e.status != 'ignored'
     ORDER BY e.received_at DESC, e.id DESC
     LIMIT 5`,
  );

  return {
    active_sources: activeSources,
    failed_count: failedCount,
    pending_approvals: pendingApprovals,
    pending_events: pendingEvents,
    recent: rows.map((row) => ({
      id: row.id,
      source_name: row.source_name,
      source_type: row.source_type,
      event_type: row.event_type,
      title: row.title,
      status: row.status,
      received_at: row.received_at,
      action_types: row.action_types_csv
        ? ([...new Set(row.action_types_csv.split(",").filter(Boolean))] as EventActionType[])
        : [],
      created_task_id: row.created_task_id,
      created_note_id: row.created_note_id,
    })),
  };
}

/** A bounded, read-only daily overview. No AI provider or inference is involved. */
export function buildToday(s: Services, at = new Date()): TodayOverview {
  const timezone = s.settings.get().timezone;
  const nowIso = at.toISOString();
  const bounds = { now: nowIso, nextDay: localDayBounds(timezone, at).end };
  const local = getZonedParts(at, timezone);
  const soonDate = new Date(Date.UTC(local.year, local.month - 1, local.day + 8));
  const soonEnd = zonedTimeToUtc(soonDate.getUTCFullYear(), soonDate.getUTCMonth() + 1, soonDate.getUTCDate(), 0, 0, timezone).toISOString();
  const { open, overdue, today, upcoming } = s.tasks.counts(bounds);
  const counts = { open, overdue, today, upcoming };
  const projects = s.projects.dashboard(nowIso, soonEnd, 3);
  const automations = s.automations
    .list()
    .filter((a) => a.enabled && a.next_run)
    .sort((a, b) => a.next_run!.localeCompare(b.next_run!))
    .slice(0, 4);

  return {
    generated_at: nowIso,
    timezone,
    local_date: localDate(at, timezone),
    counts,
    focus: s.tasks.focus(bounds, 3),
    tasks: {
      overdue: s.tasks.listCategory("overdue", bounds, 5),
      today: s.tasks.listCategory("today", bounds, 8),
      upcoming: s.tasks.listCategory("upcoming", bounds, 5),
    },
    projects,
    automations,
    suggestion: suggestion(counts, projects),
    events: buildTodayEvents(s),
  };
}
