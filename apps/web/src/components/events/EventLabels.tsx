import type {
  EventActionType,
  EventConditionOperator,
  EventDuePreset,
  EventSourceStatus,
  EventSourceType,
  EventStatus,
} from "@talorys/shared";
import { Badge } from "../ui";
import { useI18n } from "../../lib/i18n";

export function eventStatusTone(status: EventStatus): "neutral" | "accent" | "danger" | "warning" | "success" {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
      return "danger";
    case "partially_failed":
    case "awaiting_approval":
    case "retry_scheduled":
      return "warning";
    case "processing":
    case "pending":
      return "accent";
    default:
      return "neutral";
  }
}

export function eventStatusKey(status: EventStatus) {
  switch (status) {
    case "pending":
      return "events.statusPending" as const;
    case "processing":
      return "events.statusProcessing" as const;
    case "completed":
      return "events.statusCompleted" as const;
    case "partially_failed":
      return "events.statusPartiallyFailed" as const;
    case "ignored":
      return "events.statusIgnored" as const;
    case "awaiting_approval":
      return "events.statusAwaitingApproval" as const;
    case "retry_scheduled":
      return "events.statusRetryScheduled" as const;
    case "failed":
      return "events.statusFailed" as const;
    case "cancelled":
      return "events.statusCancelled" as const;
  }
}

export function sourceTypeKey(type: EventSourceType) {
  switch (type) {
    case "generic":
      return "events.sourceTypeGeneric" as const;
    case "github":
      return "events.sourceTypeGithub" as const;
    case "home_assistant":
      return "events.sourceTypeHomeAssistant" as const;
    case "ios_shortcuts":
      return "events.sourceTypeIosShortcuts" as const;
    case "custom":
      return "events.sourceTypeCustom" as const;
  }
}

export function sourceStatusMeta(status: EventSourceStatus) {
  switch (status) {
    case "healthy":
      return { key: "events.sourceStatusHealthy" as const, tone: "success" as const };
    case "error":
      return { key: "events.sourceStatusError" as const, tone: "danger" as const };
    case "rate_limited":
      return { key: "events.sourceStatusRateLimited" as const, tone: "warning" as const };
    default:
      return { key: "events.sourceStatusIdle" as const, tone: "neutral" as const };
  }
}

export function actionTypeKey(type: EventActionType) {
  switch (type) {
    case "create_task":
      return "events.actionCreateTask" as const;
    case "create_note":
      return "events.actionCreateNote" as const;
    case "send_notification":
      return "events.actionSendNotification" as const;
    case "propose_memory":
      return "events.actionProposeMemory" as const;
    case "record_activity":
      return "events.actionRecordActivity" as const;
    case "ignore_event":
      return "events.actionIgnoreEvent" as const;
  }
}

export function operatorKey(op: EventConditionOperator) {
  switch (op) {
    case "equals":
      return "events.opEquals" as const;
    case "not_equals":
      return "events.opNotEquals" as const;
    case "contains":
      return "events.opContains" as const;
    case "starts_with":
      return "events.opStartsWith" as const;
    case "ends_with":
      return "events.opEndsWith" as const;
    case "gt":
      return "events.opGt" as const;
    case "lt":
      return "events.opLt" as const;
    case "exists":
      return "events.opExists" as const;
    case "not_exists":
      return "events.opNotExists" as const;
    case "in":
      return "events.opIn" as const;
  }
}

export function duePresetKey(preset: EventDuePreset) {
  switch (preset) {
    case "none":
      return "events.dueNone" as const;
    case "today":
      return "events.dueToday" as const;
    case "tomorrow":
      return "events.dueTomorrow" as const;
    case "in_3_days":
      return "events.dueIn3Days" as const;
    case "in_7_days":
      return "events.dueIn7Days" as const;
  }
}

export function EventStatusBadge({ status }: { status: EventStatus }) {
  const { t } = useI18n();
  return <Badge tone={eventStatusTone(status)}>{t(eventStatusKey(status))}</Badge>;
}
