import {
  type EventCondition,
  type EventConditionGroup,
  type EventDuePreset,
  type EventRule,
  type EventRuleAction,
  type EventRulePreviewAction,
  type EventRulePreviewResult,
  getZonedParts,
  memoryCreateSchema,
  noteCreateSchema,
  taskCreateSchema,
  zonedTimeToUtc,
} from "@talorys/shared";
import { matchesEventTypePattern } from "./normalization";
import { type EventTemplateContext, renderEventTemplate, resolveEventField } from "./templates";

const MAX_EVAL_DEPTH = 4;

/** Evaluates a single deterministic condition against an event. Never uses eval or regex. */
export function evaluateCondition(condition: EventCondition, event: EventTemplateContext): boolean {
  const actual = resolveEventField(event, condition.field);
  const expected = condition.value;

  switch (condition.operator) {
    case "exists":
      return actual !== undefined && actual !== null && actual !== "";
    case "not_exists":
      return actual === undefined || actual === null || actual === "";
    case "equals":
      if (actual === undefined || actual === null) return false;
      if (typeof actual === "number" && typeof expected === "number") return actual === expected;
      if (typeof actual === "boolean" && typeof expected === "boolean") return actual === expected;
      return String(actual).toLowerCase() === String(expected ?? "").toLowerCase();
    case "not_equals":
      if (actual === undefined || actual === null) return true;
      if (typeof actual === "number" && typeof expected === "number") return actual !== expected;
      if (typeof actual === "boolean" && typeof expected === "boolean") return actual !== expected;
      return String(actual).toLowerCase() !== String(expected ?? "").toLowerCase();
    case "contains":
      if (Array.isArray(actual)) {
        const needle = String(expected ?? "").toLowerCase();
        return actual.some((item) => String(item).toLowerCase() === needle);
      }
      if (actual === undefined || actual === null) return false;
      return String(actual).toLowerCase().includes(String(expected ?? "").toLowerCase());
    case "starts_with":
      if (actual === undefined || actual === null) return false;
      return String(actual).toLowerCase().startsWith(String(expected ?? "").toLowerCase());
    case "ends_with":
      if (actual === undefined || actual === null) return false;
      return String(actual).toLowerCase().endsWith(String(expected ?? "").toLowerCase());
    case "gt": {
      const a = typeof actual === "number" ? actual : Number(actual);
      const b = typeof expected === "number" ? expected : Number(expected);
      return Number.isFinite(a) && Number.isFinite(b) && a > b;
    }
    case "lt": {
      const a = typeof actual === "number" ? actual : Number(actual);
      const b = typeof expected === "number" ? expected : Number(expected);
      return Number.isFinite(a) && Number.isFinite(b) && a < b;
    }
    case "in": {
      if (actual === undefined || actual === null) return false;
      const list = Array.isArray(expected)
        ? expected
        : typeof expected === "string"
          ? expected.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      const needle = String(actual).toLowerCase();
      return list.some((item) => String(item).toLowerCase() === needle);
    }
  }
}

/** Evaluates a bounded AND/OR condition group deterministically. */
export function evaluateConditionGroup(group: EventConditionGroup, event: EventTemplateContext, depth = 1): boolean {
  if (depth > MAX_EVAL_DEPTH) return false;
  if (!group.conditions || group.conditions.length === 0) return true;
  if (group.logic === "and") {
    return group.conditions.every((node) =>
      "logic" in node ? evaluateConditionGroup(node, event, depth + 1) : evaluateCondition(node, event),
    );
  }
  return group.conditions.some((node) =>
    "logic" in node ? evaluateConditionGroup(node, event, depth + 1) : evaluateCondition(node, event),
  );
}

/** Checks whether a rule's trigger (source_id, source_type, event_type) and conditions match an event. */
export function matchRule(
  rule: Pick<EventRule, "source_id" | "source_type" | "event_type" | "conditions">,
  event: EventTemplateContext,
): { matched: boolean; reason: string } {
  if (rule.source_id && rule.source_id !== event.source_id) {
    return { matched: false, reason: "Source ID does not match rule filter." };
  }
  if (rule.source_type && rule.source_type !== event.source_type) {
    return { matched: false, reason: `Source type "${event.source_type}" does not match "${rule.source_type}".` };
  }
  if (!matchesEventTypePattern(event.event_type, rule.event_type)) {
    return { matched: false, reason: `Event type "${event.event_type}" does not match "${rule.event_type}".` };
  }
  if (!evaluateConditionGroup(rule.conditions, event)) {
    return { matched: false, reason: "Rule conditions did not evaluate to true." };
  }
  return { matched: true, reason: "Rule trigger and conditions matched." };
}

/** Computes a due timestamp from a relative preset in the owner's timezone (17:00 local time). */
export function resolveDuePreset(preset: EventDuePreset | undefined, timezone: string, at = new Date()): string | null {
  if (!preset || preset === "none") return null;
  const offsetDays = preset === "today" ? 0 : preset === "tomorrow" ? 1 : preset === "in_3_days" ? 3 : 7;
  const p = getZonedParts(at, timezone);
  const target = new Date(Date.UTC(p.year, p.month - 1, p.day + offsetDays));
  const due = zonedTimeToUtc(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate(), 17, 0, timezone);
  return due.toISOString();
}

/** Renders and validates a single action without performing any side effects. */
export function renderAndValidateAction(
  action: EventRuleAction,
  event: EventTemplateContext,
  timezone: string,
): EventRulePreviewAction {
  const provenance = `Source: ${event.source_name} (${event.event_type})`;
  switch (action.type) {
    case "create_task": {
      const title = renderEventTemplate(action.title, event, 300).trim();
      const rawDesc = renderEventTemplate(action.description ?? "", event, 9000).trim();
      const description = rawDesc ? `${rawDesc}\n\n${provenance}` : provenance;
      const due_at = resolveDuePreset(action.due_preset, timezone);
      const rendered = {
        title,
        description,
        priority: action.priority ?? "medium",
        project_id: action.project_id ?? null,
        due_at,
      };
      const check = taskCreateSchema.safeParse(rendered);
      return {
        action_id: action.id,
        type: action.type,
        valid: check.success,
        ...(check.success ? {} : { error: check.error.issues[0]?.message ?? "Invalid task fields." }),
        rendered,
      };
    }
    case "create_note": {
      const title = renderEventTemplate(action.title, event, 300).trim();
      const rawContent = renderEventTemplate(action.content ?? "", event, 50_000).trim();
      const content = rawContent ? `${rawContent}\n\n---\n_${provenance}_` : `_${provenance}_`;
      const rendered = {
        title,
        content,
        project_id: action.project_id ?? null,
      };
      const check = noteCreateSchema.safeParse(rendered);
      return {
        action_id: action.id,
        type: action.type,
        valid: check.success,
        ...(check.success ? {} : { error: check.error.issues[0]?.message ?? "Invalid note fields." }),
        rendered,
      };
    }
    case "send_notification": {
      const title = renderEventTemplate(action.title, event, 200).trim();
      const body = renderEventTemplate(action.message, event, 2000).trim();
      const destination = action.destination || "/events";
      const valid = title.length > 0 && body.length > 0;
      return {
        action_id: action.id,
        type: action.type,
        valid,
        ...(valid ? {} : { error: "Notification title and message must be non-empty after template rendering." }),
        rendered: { title, body, destination },
      };
    }
    case "propose_memory": {
      const content = renderEventTemplate(action.content, event, 2000).trim();
      const category = action.category ?? "other";
      const rendered = {
        content,
        category,
        source_name: event.source_name,
        event_type: event.event_type,
      };
      const check = memoryCreateSchema.safeParse({ content, category });
      return {
        action_id: action.id,
        type: action.type,
        valid: check.success,
        ...(check.success ? {} : { error: check.error.issues[0]?.message ?? "Invalid memory proposal." }),
        rendered,
      };
    }
    case "record_activity": {
      const renderedSummary = action.summary
        ? renderEventTemplate(action.summary, event, 400).trim()
        : `${event.source_name}: ${event.title}`.slice(0, 400);
      const summary = renderedSummary || `${event.source_name}: ${event.event_type}`;
      return {
        action_id: action.id,
        type: action.type,
        valid: true,
        rendered: { summary },
      };
    }
    case "ignore_event": {
      const reason = action.reason ? renderEventTemplate(action.reason, event, 200).trim() : "Ignored by rule";
      return {
        action_id: action.id,
        type: action.type,
        valid: true,
        rendered: { reason },
      };
    }
  }
}

/** Previews a rule against a sample event without persisting or executing any side effects. */
export function previewRule(
  rule: Pick<EventRule, "source_id" | "source_type" | "event_type" | "conditions" | "actions">,
  event: EventTemplateContext,
  timezone: string,
): EventRulePreviewResult {
  const { matched, reason } = matchRule(rule, event);
  const actions = rule.actions.map((action) => renderAndValidateAction(action, event, timezone));
  return { matched, reason, actions };
}
