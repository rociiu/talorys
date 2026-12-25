import { z } from "zod";
import { BACKUP_FORMAT, LANGUAGES, LIMIT_CEILINGS, TASK_PRIORITIES } from "./constants";
import type { PasswordPolicyCode } from "./password-policy";
import type { ValidationIssue } from "./validation";
import { isValidTimeZone, scheduleSpecSchema } from "./recurrence";
import { type TaskPlanDraft, taskPlanDraftSchema } from "./plans";
import { DEFAULT_WEB_SEARCH, webSearchSettingsSchema } from "./web-search";
import {
  DEFAULT_FILE_SETTINGS,
  FILE_LIMITS,
  type DocumentCitation,
  type MessageFileAttachment,
  chatAttachmentsListSchema,
  fileSettingsSchema,
  fileUuidSchema,
} from "./files";

// ---------- Primitives ----------

const id = z.string().min(1).max(64);
const isoDate = z.string().datetime({ offset: true });
const shortText = (max: number) => z.string().trim().min(1).max(max);

// ---------- Entities ----------

export const TASK_STATUSES = ["todo", "in_progress", "done"] as const;
export const TASK_REOPEN_STATUSES = ["todo", "in_progress"] as const;
export const MEMORY_CATEGORIES = ["preference", "fact", "goal", "project", "habit", "person", "other"] as const;
export const PROJECT_STATUSES = ["active", "paused", "completed", "archived"] as const;
export const AUTOMATION_KINDS = ["reminder", "task_digest", "agent_prompt"] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskReopenStatus = (typeof TASK_REOPEN_STATUSES)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export type AutomationKind = (typeof AUTOMATION_KINDS)[number];

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  due_at: string | null;
  project_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  /** Monotonically incremented each time the task transitions into `done`; used for atomic conditional Undo. */
  completion_version: number;
}

/** Open tasks partition into overdue (before now), today (now to next local midnight,
 * plus undated work in progress), upcoming (at or after that midnight), and unscheduled
 * (remaining undated work). `open` includes all four. */
export const TASK_CATEGORIES = ["open", "today", "overdue", "upcoming", "unscheduled", "completed"] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export interface TaskCategoryPage {
  tasks: Task[];
  counts: Record<TaskCategory, number>;
}

export const MEMORY_STATUSES = ["active", "historical", "uncertain"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export interface Memory {
  id: string;
  content: string;
  category: MemoryCategory;
  source: "manual" | "agent" | "import" | "remote" | "event";
  /** Lifecycle: current fact, past fact kept as history, or flagged as possibly outdated. */
  status: MemoryStatus;
  /** The newer memory that replaced this one, if any. */
  superseded_by: string | null;
  /** When the fact became / stopped being true, only if explicitly stated (YYYY, YYYY-MM or YYYY-MM-DD). */
  valid_from: string | null;
  valid_until: string | null;
  created_at: string;
  updated_at: string;
}

export const MEMORY_REVIEW_RELATIONSHIPS = ["contradiction", "possible_update"] as const;
export const MEMORY_REVIEW_ACTIONS = ["keep_both", "mark_historical", "replace", "cancel"] as const;
export type MemoryReviewAction = (typeof MEMORY_REVIEW_ACTIONS)[number];

/** A possible conflict between a new memory and an older one, waiting for the owner's decision. */
export interface MemoryReview {
  id: string;
  /** The newer memory. */
  memory: Memory;
  /** The older memory it may conflict with. */
  other: Memory;
  relationship: (typeof MEMORY_REVIEW_RELATIONSHIPS)[number];
  reason: string;
  created_at: string;
}

/** Older and newer versions of a fact, oldest first. */
export interface MemoryHistory {
  memory: Memory;
  previous: Memory[];
  next: Memory[];
}

export interface Note {
  revision: number;
  id: string;
  title: string;
  content: string;
  project_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  status: (typeof PROJECT_STATUSES)[number];
  created_at: string;
  updated_at: string;
}

export interface ProjectDetail {
  project: Project;
  task_counts: { open: number; completed: number };
  file_count?: number;
}

export interface Conversation {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count?: number;
  /** True once this conversation has consumed protected document content or file metadata. */
  doc_protected?: boolean;
}

export type PendingActionStatus = "pending" | "executing" | "approved" | "cancelled" | "expired" | "failed";

/** A destructive action the agent proposed. It runs only when the owner approves it in the UI. */
export interface PendingAction {
  id: string;
  /** Server-written description of the exact target, e.g. `Delete task “Buy milk”`. */
  summary: string;
  status: PendingActionStatus;
  error: string | null;
  expires_at: string;
  /** Exact text the action will write (e.g. a note's replacement), shown in full on the approval card. */
  preview?: string;
  /** "external": a call to a connected MCP server, whose `preview` is the arguments it will receive. */
  kind?: "external";
  /** What an approved external call returned, shortened. Untrusted third-party content. */
  result?: string;
}

export interface ToolActivity {
  id: string;
  name: string;
  label: string;
  status: "running" | "success" | "error";
  error?: string;
  /** Set when a destructive tool call is waiting for (or got) the owner's approval. */
  approval?: PendingAction;
  /** Set when the agent proposed a task plan; tasks exist only after the owner confirms it. */
  plan?: TaskPlanDraft;
}

/** Shape check for tool activity stored with a message. Entries that fail it (e.g. from a hostile backup) are dropped on read. */
export const toolActivitySchema = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string(),
  status: z.enum(["running", "success", "error"]),
  error: z.string().optional(),
  approval: z
    .object({
      id: z.string(),
      summary: z.string(),
      status: z.enum(["pending", "executing", "approved", "cancelled", "expired", "failed"]),
      error: z.string().nullable(),
      expires_at: z.string(),
      preview: z.string().optional(),
      kind: z.literal("external").optional(),
      result: z.string().optional(),
    })
    .optional(),
  plan: taskPlanDraftSchema.optional(),
}) satisfies z.ZodType<ToolActivity, unknown>;

export interface ChatMessage {
  id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  tools: ToolActivity[];
  status: "complete" | "error" | "cancelled";
  error: string | null;
  created_at: string;
  /** "import" for messages restored from a backup; they never count as live owner input. */
  source?: "chat" | "import";
  /** Pinned file versions attached to a user message. */
  attachments?: MessageFileAttachment[];
  /** Validated source citations for an assistant answer over attached/scoped documents. */
  citations?: DocumentCitation[];
}

export type AutomationStatus = "scheduled" | "running" | "paused" | "completed" | "failed";

export interface Automation {
  id: string;
  name: string;
  kind: AutomationKind;
  message: string;
  schedule: z.infer<typeof scheduleSpecSchema>;
  schedule_description: string;
  enabled: boolean;
  status: AutomationStatus;
  schedule_id: string | null;
  next_run: string | null;
  last_run: string | null;
  last_result: string | null;
  last_error: string | null;
  run_count: number;
  created_at: string;
  updated_at: string;
}

export interface AutomationRun {
  id: string;
  automation_id: string;
  automation_name: string;
  started_at: string;
  finished_at: string | null;
  status: "running" | "success" | "error" | "skipped";
  result: string | null;
  error: string | null;
}

export interface Notification {
  id: string;
  title: string;
  body: string;
  automation_id: string | null;
  read_at: string | null;
  created_at: string;
}

export interface SessionInfo {
  id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  user_agent: string;
  current: boolean;
}

// ---------- Input schemas ----------

export const taskCreateSchema = z.object({
  title: shortText(300),
  description: z.string().max(10_000).optional().default(""),
  status: z.enum(TASK_STATUSES).optional().default("todo"),
  priority: z.enum(TASK_PRIORITIES).optional().default("medium"),
  due_at: isoDate.nullable().optional(),
  project_id: id.nullable().optional(),
  file_ids: z.array(fileUuidSchema).max(FILE_LIMITS.maxEntityAttachmentsBatch).optional(),
});
export const taskUpdateSchema = z
  .object({
    title: shortText(300),
    description: z.string().max(10_000),
    status: z.enum(TASK_STATUSES),
    priority: z.enum(TASK_PRIORITIES),
    due_at: isoDate.nullable(),
    project_id: id.nullable(),
  })
  .partial();
export const taskUndoCompleteSchema = z.object({
  previous_status: z.enum(TASK_REOPEN_STATUSES),
  completion_version: z.number().int().min(1),
});
export const taskListQuerySchema = z.object({
  status: z.enum([...TASK_STATUSES, "open", "all"]).optional().default("all"),
  view: z.enum(["today", "upcoming", "overdue", "completed", "all"]).optional().default("all"),
  project_id: id.optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});

export const taskCategoryQuerySchema = taskListQuerySchema.pick({ project_id: true, q: true, limit: true }).extend({
  category: z.enum(TASK_CATEGORIES).default("open"),
  offset: z.coerce.number().int().nonnegative().default(0),
});

export const memoryCreateSchema = z.object({
  content: shortText(2000),
  category: z.enum(MEMORY_CATEGORIES).optional().default("other"),
});
// Update schemas are declared without defaults: `.partial()` on a schema with
// `.default()` would fill omitted fields and silently overwrite stored values.
export const memoryUpdateSchema = z.object({ content: shortText(2000), category: z.enum(MEMORY_CATEGORIES) }).partial();
export const memoryListQuerySchema = z.object({
  q: z.string().max(200).optional(),
  category: z.enum(MEMORY_CATEGORIES).optional(),
  status: z.enum(["all", "active", "historical", "review"]).optional(),
});
export const memoryStatusSchema = z.object({ status: z.enum(MEMORY_STATUSES) });
/** Records a newer version of a fact; the old memory is kept as history. */
export const memoryCorrectSchema = z.object({ content: shortText(2000), category: z.enum(MEMORY_CATEGORIES).optional() });
export const memoryReviewResolveSchema = z.object({ action: z.enum(MEMORY_REVIEW_ACTIONS) });


export const noteCreateSchema = z.object({
  title: shortText(300),
  content: z.string().max(200_000).optional().default(""),
  project_id: id.nullable().optional(),
});
export const noteUpdateSchema = z
  .object({ expected_revision: z.number().int().nonnegative(), title: shortText(300), content: z.string().max(200_000), project_id: id.nullable() })
  .partial();

export const projectCreateSchema = z.object({
  name: shortText(200),
  description: z.string().max(5000).optional().default(""),
  status: z.enum(PROJECT_STATUSES).optional().default("active"),
});
export const projectUpdateSchema = z
  .object({ name: shortText(200), description: z.string().max(5000), status: z.enum(PROJECT_STATUSES) })
  .partial();

export const conversationCreateSchema = z.object({ title: z.string().trim().max(200).optional() });
export const conversationUpdateSchema = z.object({ title: shortText(200) });

export const chatRequestSchema = z.object({
  conversation_id: id.optional(),
  message: shortText(16_000),
  retry: z.boolean().optional(),
  attachments: chatAttachmentsListSchema.optional(),
  project_id: id.optional(),
});

export const automationCreateSchema = z.object({
  name: shortText(200),
  kind: z.enum(AUTOMATION_KINDS),
  message: z.string().trim().max(4000).optional().default(""),
  schedule: scheduleSpecSchema,
  enabled: z.boolean().optional().default(true),
});
export const automationUpdateSchema = z
  .object({
    name: shortText(200),
    message: z.string().trim().max(4000),
    schedule: scheduleSpecSchema,
    enabled: z.boolean(),
  })
  .partial();

export const limitsSchema = z.object({
  maxOutputTokens: z.number().int().min(64).max(LIMIT_CEILINGS.maxOutputTokens),
  maxToolCalls: z.number().int().min(0).max(LIMIT_CEILINGS.maxToolCalls),
  maxAgentIterations: z.number().int().min(1).max(LIMIT_CEILINGS.maxAgentIterations),
  maxContextTokens: z.number().int().min(1000).max(LIMIT_CEILINGS.maxContextTokens),
  maxScheduledAiRunsPerDay: z.number().int().min(0).max(LIMIT_CEILINGS.maxScheduledAiRunsPerDay),
  maxAiRequestsPerDay: z.number().int().min(1).max(LIMIT_CEILINGS.maxAiRequestsPerDay),
});
export type Limits = z.infer<typeof limitsSchema>;

export const memoryHistorySettingsSchema = z.object({
  /** Detect when a new memory replaces or may contradict an older one (rule-based, no AI). */
  conflictReview: z.boolean(),
  /** Let Clef (Workers AI decision model) decide conflicts that rules or semantic recall nominate (one AI request per check). */
  aiConflictCheck: z.boolean(),
});
export type MemoryHistorySettings = z.infer<typeof memoryHistorySettingsSchema>;

/** UI language. "system" follows the browser and falls back to English. */
export const languagePreferenceSchema = z.enum(["system", ...LANGUAGES]);

export const settingsSchema = z.object({
  agentName: shortText(60),
  timezone: z.string().refine(isValidTimeZone, { message: "Unknown IANA timezone", params: { reason: "INVALID_TIMEZONE" } }),
  theme: z.enum(["system", "light", "dark"]),
  /**
   * Reads an unknown language (saved by a newer version, before a rollback) as "system",
   * so it can't fail validation and reset every other setting.
   */
  language: languagePreferenceSchema.catch("system"),
  model: z.string().refine((v) => /^@(cf|hf)\/[\w.\-/]+$/.test(v), { message: "Must be a Workers AI model id", params: { reason: "INVALID_MODEL_ID" } }),
  temperature: z.number().min(0).max(1.5),
  limits: limitsSchema,
  autoMemory: z.boolean(),
  /** Documented demo mode: uses the deterministic mock provider instead of Workers AI. */
  demoMode: z.boolean(),
  memoryHistory: memoryHistorySettingsSchema,
  /** Check the npm registry once a day for a newer Talorys release. */
  updateCheck: z.boolean(),
  /**
   * Built-in web search in chat. Off by default; never changed by a backup import. An unknown
   * value (saved by a newer version, before a rollback) reads as off instead of failing validation.
   */
  webSearch: webSearchSettingsSchema.catch({ ...DEFAULT_WEB_SEARCH }),
  /** Optional Files library preferences & local budget caps; never modified by untrusted backup imports. */
  files: fileSettingsSchema.catch({ ...DEFAULT_FILE_SETTINGS }),
});
export type Settings = z.infer<typeof settingsSchema>;
export const settingsUpdateSchema = settingsSchema
  .omit({ limits: true, memoryHistory: true, webSearch: true, files: true })
  .partial()
  .extend({
    // Changes are still validated strictly; only reading stored settings is lenient.
    language: languagePreferenceSchema.optional(),
    limits: limitsSchema.partial().optional(),
    memoryHistory: memoryHistorySettingsSchema.partial().optional(),
    webSearch: webSearchSettingsSchema.partial().optional(),
    files: fileSettingsSchema.partial().optional(),
  });

export const loginSchema = z.object({ password: z.string().min(1).max(256) });
export const changePasswordSchema = z.object({
  current_password: z.string().min(1).max(256),
  new_password: z.string().min(1).max(256),
});

// ---------- Backup ----------

const backupEntity = <T extends z.ZodRawShape>(shape: T) => z.object(shape).passthrough();

export const backupSchema = z.object({
  format: z.literal(BACKUP_FORMAT),
  version: z.number().int().min(1),
  exported_at: z.string(),
  app_version: z.string().optional(),
  data: z.object({
    settings: z.record(z.string(), z.unknown()).optional().default({}),
    conversations: z.array(backupEntity({ id, title: z.string(), created_at: z.string(), updated_at: isoDate })).default([]),
    messages: z
      .array(
        backupEntity({
          id,
          conversation_id: id,
          role: z.enum(["user", "assistant"]),
          content: z.string(),
          created_at: z.string(),
        }),
      )
      .default([]),
    memories: z.array(backupEntity({ id, content: z.string(), category: z.string(), created_at: z.string(), updated_at: isoDate })).default([]),
    tasks: z.array(backupEntity({ id, title: z.string(), status: z.string(), created_at: z.string(), updated_at: isoDate })).default([]),
    notes: z.array(backupEntity({ id, title: z.string(), content: z.string(), created_at: z.string(), updated_at: isoDate })).default([]),
    projects: z.array(backupEntity({ id, name: z.string(), created_at: z.string(), updated_at: isoDate })).default([]),
    automations: z.array(backupEntity({ id, name: z.string(), kind: z.string(), schedule: z.unknown() })).default([]),
    /** Connection details only: no credentials, sessions or tool choices. Imported servers arrive disabled. */
    mcp_servers: z.array(backupEntity({ id, name: z.string(), url: z.string(), auth_type: z.string() })).default([]),
    /** Event ingestion configuration & history without credentials or active leases. Imported sources and rules arrive disabled. */
    event_sources: z.array(backupEntity({ id, name: z.string(), source_type: z.string(), auth_type: z.string() })).default([]),
    event_rules: z.array(backupEntity({ id, name: z.string(), event_type: z.string() })).default([]),
    events: z.array(backupEntity({ id, source_id: id, event_type: z.string(), external_id: z.string(), title: z.string(), received_at: z.string() })).default([]),
    event_action_runs: z.array(backupEntity({ id, event_id: id, action_id: z.string(), action_type: z.string(), idempotency_key: z.string() })).default([]),
    /** Additive metadata-only file catalog & links (never contains binary bytes, object keys or credentials). */
    folders: z.array(backupEntity({ id, name: z.string(), created_at: z.string(), updated_at: isoDate })).default([]),
    files: z.array(backupEntity({ id, name: z.string(), state: z.string(), created_at: z.string(), updated_at: isoDate })).default([]),
    file_versions: z.array(backupEntity({ id, file_id: id, size_bytes: z.number(), created_at: z.string() })).default([]),
    file_links: z.array(backupEntity({ id, entity_type: z.string(), entity_id: id, file_id: id, created_at: z.string() })).default([]),
  }),
});
export type Backup = z.infer<typeof backupSchema>;

// ---------- API contract ----------

export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "RATE_LIMITED"
  | "AI_QUOTA_EXHAUSTED"
  | "AI_UNAVAILABLE"
  | "AI_LIMIT_REACHED"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "RANGE_NOT_SATISFIABLE"
  | "NOT_CONFIGURED"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export type ApiErrorReason =
  | PasswordPolicyCode
  | "INCORRECT_PASSWORD"
  | "CURRENT_PASSWORD_INCORRECT"
  | "LOGIN_RATE_LIMITED"
  | "REMINDER_MESSAGE_REQUIRED"
  | "AUTOMATION_PROMPT_REQUIRED"
  | "SCHEDULE_TIME_IN_PAST"
  | "AUTOMATION_ALREADY_RUNNING"
  | "MEMORY_CYCLE"
  | "MEMORY_ALREADY_REMOVED"
  | "MEMORY_UNCHANGED"
  | "ACTION_EXPIRED"
  | "ACTION_ALREADY_HANDLED"
  | "NOTHING_TO_RETRY"
  | "IMPORTED_MESSAGE_NOT_RETRYABLE"
  | "BACKUP_VERSION_UNSUPPORTED"
  | "PLAN_ALREADY_CONFIRMED"
  | "PLAN_EXPIRED"
  | "PLAN_CANCELLED"
  | "PLAN_STALE"
  | "PLAN_NO_ADDING_TASKS"
  | "PLAN_DUPLICATE_TASK"
  | "PLAN_PROJECT_REMOVED"
  | "PLAN_INVALID_DUE_DATE"
  | "REMOTE_ACCESS_DISABLED"
  | "REMOTE_TOKEN_LIMIT_REACHED"
  | "REMOTE_TOKEN_NAME_EXISTS"
  | "MCP_URL_INVALID"
  | "MCP_URL_HTTPS_REQUIRED"
  | "MCP_URL_CREDENTIALS_FORBIDDEN"
  | "MCP_URL_FRAGMENT_FORBIDDEN"
  | "MCP_URL_PRIVATE_HOST"
  | "FILES_NOT_CONFIGURED"
  | "FILES_DISABLED"
  | "FILES_STORAGE_UNAVAILABLE"
  | "FILES_QUOTA_EXCEEDED"
  | "FILES_COUNT_LIMIT"
  | "FILES_UPLOAD_LIMIT"
  | "FILES_DAILY_UPLOAD_LIMIT"
  | "FILES_DAILY_OPS_LIMIT"
  | "FILES_FILE_TOO_LARGE"
  | "FILES_REVISION_CONFLICT"
  | "FILES_IDEMPOTENCY_CONFLICT"
  | "FILES_UPLOAD_EXPIRED"
  | "FILES_UPLOAD_IN_PROGRESS"
  | "FILES_UPLOAD_SIZE_MISMATCH"
  | "FILES_UPLOAD_INVALID_STREAM"
  | "FILES_CHECKSUM_MISMATCH"
  | "FILES_BACKUP_INTEGRITY_ERROR"
  | "FILES_EXPORT_SNAPSHOT_CHANGED"
  | "FILES_BACKUP_TOO_LARGE"
  | "FILES_CONTENT_MISSING"
  | "FILES_UNSUPPORTED_FORMAT"
  | "FILES_FOLDER_NOT_EMPTY"
  | "FILES_FOLDER_CYCLE"
  | "FILES_FOLDER_DEPTH"
  | "FILES_FOLDER_NAME_EXISTS"
  | "FILES_LINK_EXISTS"
  | "FILES_SOURCE_UNAVAILABLE"
  | "FILES_PROCESSING_LIMIT"
  | "FILES_INDEX_FULL"
  | "FILES_PURGE_IMPACT_CHANGED"
  | "FILES_VERSION_MISMATCH"
  | "FILES_EXPORT_PINNED"
  | "FILES_EMPTY_NOT_SUPPORTED";

export interface ApiErrorBody {
  error: { code: ApiErrorCode; reason?: ApiErrorReason; message: string; details?: unknown };
}

export type { ValidationIssue };

/** Server-sent events emitted by POST /api/chat. */
export type ChatStreamEvent =
  | { type: "start"; conversation_id: string; user_message_id: string; assistant_message_id: string }
  | { type: "text"; delta: string }
  | { type: "tool"; tool: ToolActivity }
  | { type: "title"; conversation_id: string; title: string }
  | { type: "error"; code: ApiErrorCode; message: string }
  | { type: "done"; message: ChatMessage };

export interface HealthReport {
  ok: boolean;
  /** Only for a signed-in session or access token: the route is public. */
  version?: string;
  storage: "ok" | "error";
  /** Only for a signed-in session or access token: the route is public. */
  schema_version?: number;
  configured: { password: boolean; session_secret: boolean };
  ai_binding: boolean;
  /** Web Push keys are set; push is optional and does not affect `ok`. */
  push: boolean;
  time: string;
}

export interface UsageReport {
  day: string;
  today: UsageCounters;
  last_7_days: UsageCounters;
  limits: Limits;
  model: string;
  note: string;
  dashboard_url: string;
  pricing: { as_of: string; source_url: string; usd_per_1000_neurons: number };
}

export interface UsageCounters {
  ai_requests: number;
  input_tokens_reported: number;
  output_tokens_reported: number;
  input_tokens_estimated: number;
  output_tokens_estimated: number;
  /** Historical mixed counts: neither provenance nor model is recoverable. */
  input_tokens_legacy: number;
  output_tokens_legacy: number;
  tool_calls: number;
  scheduled_ai_runs: number;
  ai_errors: number;
  embedding_requests: number;
  /** Priced-call subtotal, before free allocation; null when nothing could be priced. */
  neurons_estimate: number | null;
  cost_usd_estimate: number | null;
  priced_calls: number;
  unpriced_calls: number;
  mock_calls: number;
}
