import { z } from "zod";
import { MEMORY_CATEGORIES } from "./schemas";
import { TASK_PRIORITIES } from "./constants";

// ---------- Constants & Limits ----------

export const EVENT_SOURCE_TYPES = ["generic", "github", "home_assistant", "ios_shortcuts", "custom"] as const;
export type EventSourceType = (typeof EVENT_SOURCE_TYPES)[number];

export const EVENT_AUTH_TYPES = ["bearer", "github_hmac"] as const;
export type EventAuthType = (typeof EVENT_AUTH_TYPES)[number];

export const EVENT_SOURCE_STATUSES = ["idle", "healthy", "error", "rate_limited"] as const;
export type EventSourceStatus = (typeof EVENT_SOURCE_STATUSES)[number];

export const EVENT_STATUSES = [
  "pending",
  "processing",
  "completed",
  "partially_failed",
  "ignored",
  "awaiting_approval",
  "retry_scheduled",
  "failed",
  "cancelled",
] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export const EVENT_ACTION_TYPES = [
  "create_task",
  "create_note",
  "send_notification",
  "propose_memory",
  "record_activity",
  "ignore_event",
] as const;
export type EventActionType = (typeof EVENT_ACTION_TYPES)[number];

export const EVENT_ACTION_RUN_STATUSES = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "awaiting_approval",
  "cancelled",
] as const;
export type EventActionRunStatus = (typeof EVENT_ACTION_RUN_STATUSES)[number];

export const EVENT_CONDITION_OPERATORS = [
  "equals",
  "not_equals",
  "contains",
  "starts_with",
  "ends_with",
  "gt",
  "lt",
  "exists",
  "not_exists",
  "in",
] as const;
export type EventConditionOperator = (typeof EVENT_CONDITION_OPERATORS)[number];

export const EVENT_DUE_PRESETS = ["none", "today", "tomorrow", "in_3_days", "in_7_days"] as const;
export type EventDuePreset = (typeof EVENT_DUE_PRESETS)[number];

export const EVENT_AI_CATEGORIES = [
  "project_activity",
  "ci_alert",
  "home_alert",
  "personal_capture",
  "milestone",
  "media_activity",
  "system",
  "other",
] as const;
export type EventAiCategory = (typeof EVENT_AI_CATEGORIES)[number];

export const EVENT_AI_IMPORTANCE = ["low", "medium", "high", "urgent"] as const;
export type EventAiImportance = (typeof EVENT_AI_IMPORTANCE)[number];

/** Prefix for source-scoped webhook bearer tokens. Distinct from personal access tokens (`tal_`). */
export const EVENT_TOKEN_PREFIX = "tev_";

export const EVENT_LIMITS = {
  maxSources: 10,
  maxRules: 50,
  maxActionsPerRule: 5,
  maxActionsPerEvent: 15,
  maxConditionDepth: 3,
  maxConditionsPerRule: 20,
  defaultSourceRateLimitPerMin: 30,
  maxSourceRateLimitPerMin: 120,
  maxEventsPerDayGlobal: 500,
  maxPendingEvents: 200,
  maxProcessingAttempts: 3,
  retryDelaysMs: [60_000, 300_000] as readonly number[],
  defaultRetentionDays: 30,
  minRetentionDays: 1,
  maxRetentionDays: 90,
  maxRetainedEvents: 10_000,
  maxRetainedPayloadTotalBytes: 32 * 1024 * 1024,
  maxBodyBytesGeneric: 32 * 1024,
  maxBodyBytesGithub: 256 * 1024,
  maxNormalizedPayloadBytes: 16 * 1024,
  maxPayloadDepth: 8,
  maxPayloadKeysPerObject: 64,
  maxPayloadArrayLength: 50,
  maxPayloadStringLength: 4000,
  maxTitleLength: 200,
  maxDescriptionLength: 2000,
  maxEventTypeLength: 120,
  maxExternalIdLength: 200,
  maxAiClassificationsPerDay: 50,
  dispatcherBatchSize: 10,
  processingLeaseMs: 90_000,
  approvalExpiryMs: 7 * 86_400_000,
  dedupRetentionDays: 30,
} as const;

/** Safe internal navigation destinations allowed in event notifications. */
export const EVENT_NOTIFICATION_PATHS = [
  "/events",
  "/today",
  "/tasks",
  "/notes",
  "/memory",
  "/projects",
  "/automations",
] as const;

// ---------- Core Interfaces ----------

export interface EventSource {
  id: string;
  name: string;
  source_type: EventSourceType;
  description: string;
  enabled: boolean;
  auth_type: EventAuthType;
  has_credential: boolean;
  credential_hint: string;
  credential_revision: number;
  authorization_revision: number;
  allowed_event_types: string[];
  rate_limit_per_min: number;
  retention_days: number;
  ai_classification_enabled: boolean;
  last_event_at: string | null;
  last_status: EventSourceStatus;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventAiClassification {
  category: EventAiCategory;
  importance: EventAiImportance;
  summary: string;
  suggested_action: EventActionType;
  confidence: number;
  model?: string;
  classified_at?: string;
}

export interface EventMatchedRule {
  rule_id: string;
  rule_name: string;
  rule_version: number;
}

/** Lightweight event record returned in paginated list views (excludes full payload). */
export interface EventSummary {
  id: string;
  source_id: string;
  source_name: string;
  source_type: EventSourceType;
  event_type: string;
  external_id: string;
  title: string;
  description: string;
  occurred_at: string | null;
  received_at: string;
  processed_at: string | null;
  status: EventStatus;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  scheduling_state: "needed" | "scheduled" | "not_needed";
  last_schedule_error: string | null;
  source_auth_revision: number;
  plan_created_at: string | null;
  plan_warning: string | null;
  ai_classification: EventAiClassification | null;
  matched_rules: EventMatchedRule[];
  action_summary: {
    total: number;
    succeeded: number;
    failed: number;
    awaiting_approval: number;
    cancelled: number;
    types: EventActionType[];
  };
  is_test: boolean;
  is_imported: boolean;
}

export interface TalorysEvent {
  id: string;
  source_id: string;
  source_name: string;
  source_type: EventSourceType;
  event_type: string;
  external_id: string;
  title: string;
  description: string;
  payload: Record<string, unknown>;
  occurred_at: string | null;
  received_at: string;
  processed_at: string | null;
  status: EventStatus;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  scheduling_state: "needed" | "scheduled" | "not_needed";
  last_schedule_error: string | null;
  source_auth_revision: number;
  plan_created_at: string | null;
  plan_warning: string | null;
  ai_classification: EventAiClassification | null;
  matched_rules: EventMatchedRule[];
  is_test: boolean;
  is_imported: boolean;
}

export interface EventActionRun {
  id: string;
  event_id: string;
  rule_id: string | null;
  rule_name: string;
  rule_version: number;
  action_id: string;
  action_type: EventActionType;
  status: EventActionRunStatus;
  idempotency_key: string;
  attempts: number;
  target_entity_type: "task" | "note" | "notification" | "memory" | "activity" | null;
  target_entity_id: string | null;
  rendered_preview: Record<string, unknown> | null;
  source_auth_revision: number;
  approval_expires_at: string | null;
  is_imported: boolean;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface EventDetail {
  event: TalorysEvent;
  action_runs: EventActionRun[];
  linked_entities: {
    tasks: { id: string; title: string; status: string }[];
    notes: { id: string; title: string }[];
    memories: { id: string; content: string; category: string }[];
  };
}

export interface EventApprovalItem {
  run: EventActionRun;
  event: Pick<EventSummary, "id" | "source_id" | "source_name" | "source_type" | "event_type" | "title" | "received_at" | "ai_classification">;
}

// ---------- Rule Conditions & Actions ----------

const safeFieldPath = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((p) => /^[a-zA-Z0-9_.]+$/.test(p), { message: "Field path may contain only letters, digits, underscores, and dots.", params: { reason: "EVENT_INVALID_FIELD_PATH" } })
  .refine(
    (p) => !p.split(".").some((seg) => seg === "__proto__" || seg === "constructor" || seg === "prototype" || seg === ""),
    { message: "Invalid field path.", params: { reason: "EVENT_INVALID_FIELD_PATH" } },
  );

export const eventConditionSchema = z.object({
  field: safeFieldPath,
  operator: z.enum(EVENT_CONDITION_OPERATORS),
  value: z.union([z.string().max(500), z.number(), z.boolean(), z.array(z.union([z.string().max(200), z.number(), z.boolean()])).max(50)]).optional(),
});
export type EventCondition = z.infer<typeof eventConditionSchema>;

export interface EventConditionGroup {
  logic: "and" | "or";
  conditions: Array<EventCondition | EventConditionGroup>;
}

const conditionNodeSchema: z.ZodType<EventCondition | EventConditionGroup> = z.lazy(() =>
  z.union([eventConditionSchema, eventConditionGroupSchema]),
);

export const eventConditionGroupSchema: z.ZodType<EventConditionGroup> = z.object({
  logic: z.enum(["and", "or"]),
  conditions: z.array(conditionNodeSchema).max(EVENT_LIMITS.maxConditionsPerRule),
});

function validateConditionDepthAndCount(
  group: EventConditionGroup,
  depth = 1,
): { ok: boolean; count: number; reason?: string; code?: "EVENT_CONDITION_DEPTH" | "EVENT_CONDITION_LIMIT"; limit?: number } {
  if (depth > EVENT_LIMITS.maxConditionDepth) {
    return {
      ok: false,
      count: 0,
      reason: `Condition nesting exceeds maximum depth of ${EVENT_LIMITS.maxConditionDepth}.`,
      code: "EVENT_CONDITION_DEPTH",
      limit: EVENT_LIMITS.maxConditionDepth,
    };
  }
  let count = 0;
  for (const item of group.conditions) {
    if ("logic" in item) {
      const sub = validateConditionDepthAndCount(item, depth + 1);
      if (!sub.ok) return sub;
      count += sub.count;
    } else {
      count += 1;
    }
    if (count > EVENT_LIMITS.maxConditionsPerRule) {
      return {
        ok: false,
        count,
        reason: `Rules may have at most ${EVENT_LIMITS.maxConditionsPerRule} conditions.`,
        code: "EVENT_CONDITION_LIMIT",
        limit: EVENT_LIMITS.maxConditionsPerRule,
      };
    }
  }
  return { ok: true, count };
}

export const validatedConditionGroupSchema = eventConditionGroupSchema.superRefine((val, ctx) => {
  const check = validateConditionDepthAndCount(val);
  if (!check.ok) {
    ctx.addIssue({
      code: "custom",
      message: check.reason ?? "Invalid condition group.",
      params: check.code ? { reason: check.code, limit: check.limit } : undefined,
    });
  }
});

const actionIdSchema = z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/);

const safeInternalPathSchema = z
  .string()
  .trim()
  .max(120)
  .refine(
    (p) => p === "" || (p.startsWith("/") && !p.startsWith("//") && !p.includes("://") && EVENT_NOTIFICATION_PATHS.some((prefix) => p === prefix || p.startsWith(`${prefix}/`) || p.startsWith(`${prefix}?`))),
    { message: "Navigation path must be an internal Talorys page.", params: { reason: "EVENT_INVALID_NAVIGATION_PATH" } },
  );

export const eventRuleActionSchema = z.discriminatedUnion("type", [
  z.object({
    id: actionIdSchema,
    type: z.literal("create_task"),
    title: z.string().trim().min(1).max(300),
    description: z.string().max(4000).optional().default(""),
    priority: z.enum(TASK_PRIORITIES).optional().default("medium"),
    project_id: z.string().min(1).max(64).nullable().optional(),
    due_preset: z.enum(EVENT_DUE_PRESETS).optional().default("none"),
  }),
  z.object({
    id: actionIdSchema,
    type: z.literal("create_note"),
    title: z.string().trim().min(1).max(300),
    content: z.string().max(20_000).optional().default(""),
    project_id: z.string().min(1).max(64).nullable().optional(),
  }),
  z.object({
    id: actionIdSchema,
    type: z.literal("send_notification"),
    title: z.string().trim().min(1).max(200),
    message: z.string().trim().min(1).max(2000),
    destination: safeInternalPathSchema.optional().default("/events"),
  }),
  z.object({
    id: actionIdSchema,
    type: z.literal("propose_memory"),
    content: z.string().trim().min(1).max(2000),
    category: z.enum(MEMORY_CATEGORIES).optional().default("other"),
  }),
  z.object({
    id: actionIdSchema,
    type: z.literal("record_activity"),
    summary: z.string().trim().max(400).optional().default(""),
  }),
  z.object({
    id: actionIdSchema,
    type: z.literal("ignore_event"),
    reason: z.string().trim().max(200).optional().default(""),
  }),
]);
export type EventRuleAction = z.infer<typeof eventRuleActionSchema>;

export interface EventRule {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  source_id: string | null;
  source_type: EventSourceType | null;
  event_type: string;
  conditions: EventConditionGroup;
  actions: EventRuleAction[];
  ai_classification_enabled: boolean;
  priority: number;
  version: number;
  last_matched_at: string | null;
  last_status: "succeeded" | "failed" | "awaiting_approval" | "skipped" | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventRuleTemplate {
  id: string;
  name: string;
  description: string;
  source_type: EventSourceType;
  event_type: string;
  conditions: EventConditionGroup;
  actions: EventRuleAction[];
  sample_event: {
    event_type: string;
    title: string;
    description?: string;
    payload: Record<string, unknown>;
  };
}

// ---------- Input Validation Schemas ----------

const eventTypeFilterSchema = z
  .string()
  .trim()
  .min(1)
  .max(EVENT_LIMITS.maxEventTypeLength)
  .refine((v) => /^(\*|[a-zA-Z0-9][a-zA-Z0-9._:/-]*(\.\*)?)$/.test(v), { message: "Invalid event type pattern.", params: { reason: "EVENT_INVALID_TYPE_PATTERN" } });

const exactEventTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(EVENT_LIMITS.maxEventTypeLength)
  .refine((v) => /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(v), {
    message: "Event type may contain letters, digits, dots, underscores, colons, slashes, and hyphens.",
    params: { reason: "EVENT_INVALID_TYPE" },
  });

export const eventSourceCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  source_type: z.enum(EVENT_SOURCE_TYPES),
  description: z.string().trim().max(400).optional().default(""),
  enabled: z.boolean().optional().default(true),
  allowed_event_types: z.array(eventTypeFilterSchema).max(30).optional().default([]),
  rate_limit_per_min: z.number().int().min(1).max(EVENT_LIMITS.maxSourceRateLimitPerMin).optional().default(EVENT_LIMITS.defaultSourceRateLimitPerMin),
  retention_days: z.number().int().min(EVENT_LIMITS.minRetentionDays).max(EVENT_LIMITS.maxRetentionDays).optional().default(EVENT_LIMITS.defaultRetentionDays),
  ai_classification_enabled: z.boolean().optional().default(false),
  /** Optional user-provided GitHub webhook secret (min 16 chars). If omitted, one is generated. */
  webhook_secret: z.string().min(16).max(256).optional(),
});

export const eventSourceUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(400),
    enabled: z.boolean(),
    allowed_event_types: z.array(eventTypeFilterSchema).max(30),
    rate_limit_per_min: z.number().int().min(1).max(EVENT_LIMITS.maxSourceRateLimitPerMin),
    retention_days: z.number().int().min(EVENT_LIMITS.minRetentionDays).max(EVENT_LIMITS.maxRetentionDays),
    ai_classification_enabled: z.boolean(),
  })
  .partial();

export const eventSourceRotateSchema = z
  .object({
    webhook_secret: z.string().min(16).max(256).optional(),
  })
  .optional()
  .default({});

export const eventRuleCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional().default(""),
  enabled: z.boolean().optional().default(true),
  source_id: z.string().min(1).max(64).nullable().optional().default(null),
  source_type: z.enum(EVENT_SOURCE_TYPES).nullable().optional().default(null),
  event_type: eventTypeFilterSchema,
  conditions: validatedConditionGroupSchema.optional().default({ logic: "and", conditions: [] }),
  actions: z.array(eventRuleActionSchema).min(1).max(EVENT_LIMITS.maxActionsPerRule),
  ai_classification_enabled: z.boolean().optional().default(false),
  priority: z.number().int().min(0).max(10_000).optional().default(100),
});

export const eventRuleUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500),
    enabled: z.boolean(),
    source_id: z.string().min(1).max(64).nullable(),
    source_type: z.enum(EVENT_SOURCE_TYPES).nullable(),
    event_type: eventTypeFilterSchema,
    conditions: validatedConditionGroupSchema,
    actions: z.array(eventRuleActionSchema).min(1).max(EVENT_LIMITS.maxActionsPerRule),
    ai_classification_enabled: z.boolean(),
    priority: z.number().int().min(0).max(10_000),
  })
  .partial();

export const eventIngestPayloadSchema = z
  .object({
    type: exactEventTypeSchema,
    external_id: z.string().trim().min(1).max(EVENT_LIMITS.maxExternalIdLength),
    title: z.string().trim().min(1).max(EVENT_LIMITS.maxTitleLength),
    description: z.string().trim().max(EVENT_LIMITS.maxDescriptionLength).optional().default(""),
    occurred_at: z.string().datetime({ offset: true }).optional(),
    payload: z.record(z.string(), z.unknown()).optional().default({}),
  })
  .strict();

export const eventListQuerySchema = z.object({
  source_id: z.string().max(64).optional(),
  event_type: z.string().max(EVENT_LIMITS.maxEventTypeLength).optional(),
  status: z.enum([...EVENT_STATUSES, "all"]).optional().default("all"),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(25),
  offset: z.coerce.number().int().min(0).max(10_000).optional().default(0),
});

export const eventAiClassificationSchema = z.object({
  category: z.enum(EVENT_AI_CATEGORIES),
  importance: z.enum(EVENT_AI_IMPORTANCE),
  summary: z.string().trim().min(1).max(300),
  suggested_action: z.enum(EVENT_ACTION_TYPES),
  confidence: z.number().min(0).max(1),
});

export const eventRulePreviewSchema = z.object({
  rule: eventRuleCreateSchema,
  event: z.object({
    source_id: z.string().max(64).optional().default("preview-source"),
    source_name: z.string().max(80).optional().default("Sample Source"),
    source_type: z.enum(EVENT_SOURCE_TYPES).optional().default("generic"),
    event_type: exactEventTypeSchema,
    external_id: z.string().max(EVENT_LIMITS.maxExternalIdLength).optional().default("sample-1"),
    title: z.string().trim().min(1).max(EVENT_LIMITS.maxTitleLength),
    description: z.string().max(EVENT_LIMITS.maxDescriptionLength).optional().default(""),
    occurred_at: z.string().datetime({ offset: true }).nullable().optional(),
    payload: z.record(z.string(), z.unknown()).optional().default({}),
  }),
});

export interface EventRulePreviewAction {
  action_id: string;
  type: EventActionType;
  valid: boolean;
  error?: string;
  rendered: Record<string, unknown>;
}

export interface EventRulePreviewResult {
  matched: boolean;
  reason: string;
  actions: EventRulePreviewAction[];
}

export interface EventIngestResponse {
  accepted: boolean;
  event_id: string;
  status: EventStatus;
  duplicate: boolean;
  ping?: boolean;
}

export interface EventStatsOverview {
  accepted_today: number;
  daily_limit: number;
  pending_count: number;
  max_pending: number;
  failed_count: number;
  partially_failed_count: number;
  awaiting_approval_count: number;
  ai_classifications_today: number;
  ai_daily_limit: number;
  github_credentials_available: boolean;
}
