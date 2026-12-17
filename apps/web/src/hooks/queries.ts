import type {
  Automation,
  AutomationRun,
  Conversation,
  ChatMessage,
  EventApprovalItem,
  EventDetail,
  EventRule,
  EventRuleTemplate,
  EventSource,
  EventStatsOverview,
  EventStatus,
  EventSummary,
  McpServerInfo,
  McpToolInfo,
  Memory,
  MemoryHistory,
  MemoryReview,
  Note,
  Notification,
  Project,
  ProjectDetail,
  RemoteTokenInfo,
  SessionInfo,
  Settings,
  Task,
  TaskCategory,
  TaskCategoryPage,
  TodayOverview,
  UsageReport,
  WebSearchStatus,
} from "@talorys/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { applyTheme, getThemePreference, type ThemePreference } from "../lib/theme";
import { errorMessage, useToast } from "./toast";
import { useI18n } from "../lib/i18n";

export const keys = {
  settings: ["settings"] as const,
  conversations: (q?: string) => ["conversations", "list", { q: q?.trim() ?? "" }] as const,
  conversation: (id: string) => ["conversation", id] as const,
  today: ["today"] as const,
  tasks: ["tasks"] as const,
  taskCategory: (category: TaskCategory, projectId: string | null, q: string, limit: number, offset: number) =>
    ["tasks", "category", { category, projectId: projectId ?? null, q, limit, offset }] as const,
  memories: (q?: string, status?: string) => ["memories", "list", { q: q?.trim() ?? "", status: status ?? "all" }] as const,
  memoryReviews: ["memories", "reviews"] as const,
  memoryHistory: (id: string) => ["memories", "history", id] as const,
  notes: (q?: string) => ["notes", "list", { q: q?.trim() ?? "" }] as const,
  projects: ["projects"] as const,
  projectDetails: ["project-details"] as const,
  automations: ["automations"] as const,
  notifications: ["notifications"] as const,
  usage: ["usage"] as const,
  sessions: ["sessions"] as const,
  system: ["system"] as const,
  update: ["system", "update"] as const,
  remoteStatus: ["remote", "status"] as const,
  remoteTokens: ["remote", "tokens"] as const,
  mcpServers: ["mcp", "servers"] as const,
  mcpTools: (id: string) => ["mcp", "tools", id] as const,
  webSearch: ["web-search"] as const,
  events: ["events"] as const,
  eventStats: ["events", "stats"] as const,
  eventDetail: (id: string) => ["events", "detail", id] as const,
  eventSources: ["events", "sources"] as const,
  eventRules: ["events", "rules"] as const,
  eventTemplates: ["events", "templates"] as const,
  eventApprovals: ["events", "approvals"] as const,
};

export const taskDataKeys = [keys.tasks, keys.today, keys.projectDetails] as const;

export function useSettings() {
  return useQuery({ queryKey: keys.settings, queryFn: () => api<{ settings: Settings }>("/settings").then((r) => r.settings), staleTime: 60_000 });
}

// Track consecutive theme mutations across Settings and CommandPalette so stale
// responses never overwrite newer clicks and failures restore true server state.
let themeSeq = 0;
let themeInFlight = 0;
let themeRollback: ThemePreference | null = null;

export function resetThemeMutationState(): void {
  themeSeq = 0;
  themeInFlight = 0;
  themeRollback = null;
}

function patchThemeInCache(qc: ReturnType<typeof useQueryClient>, theme: ThemePreference): void {
  qc.setQueryData<Settings>(keys.settings, (prev) => (prev ? { ...prev, theme } : prev));
  qc.setQueryData<{ theme?: ThemePreference }>(["session"], (prev) => (prev ? { ...prev, theme } : prev));
}

/** Shared optimistic theme mutation with reliable rollback and race protection. */
export function useSetTheme(opts: { showSavedToast?: boolean } = {}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { t } = useI18n();
  return useMutation({
    mutationFn: async (next: ThemePreference) => {
      if (themeInFlight === 0) {
        const confirmed =
          qc.getQueryData<Settings>(keys.settings)?.theme ??
          qc.getQueryData<{ theme?: ThemePreference }>(["session"])?.theme ??
          getThemePreference();
        themeRollback = confirmed;
      }
      const seq = ++themeSeq;
      themeInFlight++;
      applyTheme(next);
      patchThemeInCache(qc, next);
      try {
        const res = await api<{ settings: Settings }>("/settings", { method: "PATCH", body: { theme: next } });
        return { settings: res.settings, seq };
      } catch (error) {
        throw Object.assign(new Error("theme-save-failed"), { cause: error, seq });
      }
    },
    onSuccess: ({ settings, seq }) => {
      themeInFlight = Math.max(0, themeInFlight - 1);
      if (seq === themeSeq) {
        themeRollback = null;
        applyTheme(settings.theme);
        qc.setQueryData(keys.settings, settings);
        qc.setQueryData<{ theme?: ThemePreference }>(["session"], (prev) => (prev ? { ...prev, theme: settings.theme } : prev));
        if (opts.showSavedToast) toast(t("settings.saved"));
      } else {
        // Server accepted an earlier click; update rollback target in case the newer request fails.
        themeRollback = settings.theme;
      }
    },
    onError: (wrapped: unknown) => {
      themeInFlight = Math.max(0, themeInFlight - 1);
      const errObj = wrapped as { cause?: unknown; seq?: number };
      const cause = errObj?.cause ?? wrapped;
      const seq = errObj?.seq;
      toast(errorMessage(cause, t("common.somethingWentWrong")), "error");
      if (seq === undefined || seq === themeSeq) {
        const restore = themeRollback ?? "system";
        themeRollback = null;
        applyTheme(restore);
        patchThemeInCache(qc, restore);
      }
    },
  });
}

/** Owner timezone with a safe fallback while settings load. */
export function useTimezone(): string {
  return useSettings().data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function useConversations(q?: string, opts: { enabled?: boolean; staleTime?: number } = {}) {
  const normalized = q?.trim() ?? "";
  return useQuery({
    queryKey: keys.conversations(normalized),
    queryFn: ({ signal }) =>
      api<{ conversations: Conversation[] }>(`/conversations${normalized ? `?q=${encodeURIComponent(normalized)}` : ""}`, { signal }).then(
        (r) => r.conversations,
      ),
    enabled: opts.enabled,
    staleTime: opts.staleTime,
    placeholderData: (prev) => prev,
  });
}

export function useConversation(id: string | undefined) {
  return useQuery({
    queryKey: keys.conversation(id ?? ""),
    queryFn: () => api<{ conversation: Conversation; messages: ChatMessage[]; streaming?: boolean }>(`/conversations/${id}`),
    enabled: !!id,
    // A reply started elsewhere (another tab, or before a reload) is still generating: poll until it lands.
    refetchInterval: (query) => (query.state.data?.streaming ? 1500 : false),
  });
}

export function useToday() {
  return useQuery({ queryKey: keys.today, queryFn: () => api<TodayOverview>("/today"), refetchInterval: 60_000, refetchIntervalInBackground: false });
}

export function useTaskCategory(category: TaskCategory, projectId: string | null, limit: number, offset: number, q?: string) {
  const normalizedQ = q?.trim() ?? "";
  const params = new URLSearchParams({ category, limit: String(limit), offset: String(offset) });
  if (projectId) params.set("project_id", projectId);
  if (normalizedQ) params.set("q", normalizedQ);
  return useQuery({
    queryKey: keys.taskCategory(category, projectId, normalizedQ, limit, offset),
    queryFn: ({ signal }) => api<TaskCategoryPage>(`/tasks/categories?${params}`, { signal }),
    placeholderData: (prev) => prev,
    staleTime: 0,
    refetchInterval: 60_000,
  });
}

export function useTask(id: string | null) {
  return useQuery({
    queryKey: [...keys.tasks, "detail", id],
    queryFn: () => api<{ task: Task }>(`/tasks/${encodeURIComponent(id ?? "")}`).then((r) => r.task),
    enabled: !!id,
  });
}

export function useProjectTasks(id: string) {
  return useQuery({
    queryKey: [...keys.tasks, "project", id],
    queryFn: () => api<{ tasks: Task[] }>(`/tasks?status=open&limit=500&project_id=${encodeURIComponent(id)}`).then((r) => r.tasks),
  });
}

export type MemoryStatusFilter = "all" | "active" | "historical" | "review";

export function useMemories(q?: string, status: MemoryStatusFilter = "all") {
  return useQuery({
    queryKey: keys.memories(q, status),
    queryFn: () => {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (status !== "all") params.set("status", status);
      const qs = params.toString();
      return api<{ memories: Memory[]; total: number; counts?: { active: number; historical: number; review: number } }>(`/memories${qs ? `?${qs}` : ""}`);
    },
    placeholderData: (prev) => prev,
  });
}

export function useMemoryReviews() {
  return useQuery({ queryKey: keys.memoryReviews, queryFn: () => api<{ reviews: MemoryReview[] }>("/memories/reviews").then((r) => r.reviews) });
}

export function useMemoryHistory(id: string | null) {
  return useQuery({
    queryKey: keys.memoryHistory(id ?? ""),
    queryFn: () => api<MemoryHistory>(`/memories/${id}/history`),
    enabled: !!id,
  });
}

export function useNotes(q?: string, opts: { enabled?: boolean; staleTime?: number } = {}) {
  const normalized = q?.trim() ?? "";
  return useQuery({
    queryKey: keys.notes(normalized),
    queryFn: ({ signal }) =>
      api<{ notes: Note[] }>(`/notes${normalized ? `?q=${encodeURIComponent(normalized)}` : ""}`, { signal }).then((r) => r.notes),
    enabled: opts.enabled,
    staleTime: opts.staleTime,
    placeholderData: (prev) => prev,
  });
}

export function useProjects(opts: { enabled?: boolean; staleTime?: number } = {}) {
  return useQuery({
    queryKey: keys.projects,
    queryFn: ({ signal }) => api<{ projects: Project[] }>("/projects", { signal }).then((r) => r.projects),
    enabled: opts.enabled,
    staleTime: opts.staleTime,
  });
}

export function useProject(id: string) {
  return useQuery({ queryKey: [...keys.projectDetails, id], queryFn: () => api<ProjectDetail>(`/projects/${encodeURIComponent(id)}`) });
}

export function useAutomations() {
  return useQuery({
    queryKey: keys.automations,
    queryFn: () => api<{ automations: Automation[]; runs: AutomationRun[]; failed_runs: AutomationRun[]; timezone: string }>("/automations"),
    refetchInterval: 60_000,
  });
}

/** One automation's run history, newest first, paged with "Load more". */
export function useAutomationRuns(id: string | null, status?: AutomationRun["status"]) {
  return useInfiniteQuery({
    queryKey: [...keys.automations, id, "runs", status ?? "all"],
    enabled: !!id,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: "25" });
      if (status) params.set("status", status);
      if (pageParam) params.set("before", pageParam);
      return api<{ runs: AutomationRun[]; has_more: boolean }>(`/automations/${id}/runs?${params}`);
    },
    getNextPageParam: (last) => (last.has_more ? last.runs[last.runs.length - 1]?.started_at : undefined),
  });
}

export function useNotifications() {
  return useQuery({
    queryKey: keys.notifications,
    queryFn: () => api<{ notifications: Notification[]; unread: number }>("/notifications"),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

export function useUsage(refetchInterval: number | false = false) {
  return useQuery({ queryKey: keys.usage, queryFn: () => api<UsageReport>("/usage"), refetchInterval });
}

export function useSessions() {
  return useQuery({ queryKey: keys.sessions, queryFn: () => api<{ sessions: SessionInfo[] }>("/auth/sessions").then((r) => r.sessions) });
}

export function useSystemInfo() {
  return useQuery({
    queryKey: keys.system,
    queryFn: () =>
      api<{ version: string; deployed_version: string | null; installation_id: string | null; schema_version: number; ai_binding: boolean; ai_provider: string; environment: string }>("/system"),
  });
}

export interface UpdateStatus {
  enabled: boolean;
  current: string;
  latest: string | null;
  update_available: boolean;
  checked_at: string | null;
}

/** Whether a newer release is published. The server caches the lookup for a day. */
export function useUpdateStatus() {
  return useQuery({ queryKey: keys.update, queryFn: () => api<UpdateStatus>("/system/update"), staleTime: 60 * 60_000, retry: false });
}

export function useWebSearchStatus() {
  return useQuery({ queryKey: keys.webSearch, queryFn: () => api<WebSearchStatus>("/web-search") });
}

export function useRemoteStatus() {
  return useQuery({ queryKey: keys.remoteStatus, queryFn: () => api<{ enabled: boolean; max_tokens: number }>("/remote/status") });
}

export function useRemoteTokens() {
  return useQuery({ queryKey: keys.remoteTokens, queryFn: () => api<{ tokens: RemoteTokenInfo[] }>("/remote/tokens").then((r) => r.tokens) });
}

export interface McpOverview {
  enabled: boolean;
  credentials_available: boolean;
  max_tools: number;
  servers: McpServerInfo[];
}

export function useMcpServers() {
  return useQuery({ queryKey: keys.mcpServers, queryFn: () => api<McpOverview>("/mcp/servers") });
}

export function useMcpTools(serverId: string | null) {
  return useQuery({
    queryKey: keys.mcpTools(serverId ?? ""),
    queryFn: () => api<{ tools: McpToolInfo[] }>(`/mcp/servers/${serverId}/tools`).then((r) => r.tools),
    enabled: !!serverId,
  });
}

export function useEventStats() {
  return useQuery({
    queryKey: keys.eventStats,
    queryFn: () => api<EventStatsOverview>("/events/stats"),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

export interface EventsListParams {
  source_id?: string;
  event_type?: string;
  status?: EventStatus | "all";
  q?: string;
  limit?: number;
  offset?: number;
}

export function useEventsList(params: EventsListParams) {
  const qs = new URLSearchParams();
  if (params.source_id) qs.set("source_id", params.source_id);
  if (params.event_type) qs.set("event_type", params.event_type);
  if (params.status && params.status !== "all") qs.set("status", params.status);
  if (params.q) qs.set("q", params.q);
  if (params.limit) qs.set("limit", String(params.limit));
  if (params.offset) qs.set("offset", String(params.offset));
  const queryStr = qs.toString();
  return useQuery({
    queryKey: [...keys.events, "list", params],
    queryFn: () =>
      api<{ events: EventSummary[]; total: number; has_more: boolean; event_types: string[] }>(
        `/events${queryStr ? `?${queryStr}` : ""}`,
      ),
    placeholderData: (prev) => prev,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

export function useEventDetail(id: string | null) {
  return useQuery({
    queryKey: keys.eventDetail(id ?? ""),
    queryFn: () => api<EventDetail>(`/events/${encodeURIComponent(id ?? "")}`),
    enabled: !!id,
  });
}

export function useEventSources() {
  return useQuery({
    queryKey: keys.eventSources,
    queryFn: () =>
      api<{ sources: EventSource[]; max_sources: number; github_credentials_available: boolean }>("/events/sources"),
  });
}

export function useEventRules() {
  return useQuery({
    queryKey: keys.eventRules,
    queryFn: () => api<{ rules: EventRule[]; max_rules: number }>("/events/rules"),
  });
}

export function useEventTemplates() {
  return useQuery({
    queryKey: keys.eventTemplates,
    queryFn: () => api<{ templates: EventRuleTemplate[] }>("/events/templates").then((r) => r.templates),
    staleTime: 5 * 60_000,
  });
}

export function useEventApprovals() {
  return useQuery({
    queryKey: keys.eventApprovals,
    queryFn: () => api<{ approvals: EventApprovalItem[] }>("/events/approvals").then((r) => r.approvals),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

/**
 * Generic mutation with toast feedback and cache invalidation.
 */
export function useApiMutation<TVars, TResult = unknown>(
  fn: (vars: TVars) => Promise<TResult>,
  opts: {
    invalidate?: readonly (readonly unknown[])[];
    success?: string | ((r: TResult) => string);
    onSuccess?: (r: TResult, v: TVars) => void;
    onError?: (error: unknown) => void;
    /** No error toast, for callers that show the failure themselves. */
    quiet?: boolean;
  } = {},
) {
  const qc = useQueryClient();
  const toast = useToast();
  const { t } = useI18n();
  return useMutation({
    mutationFn: fn,
    onSuccess: async (result, vars) => {
      await Promise.all((opts.invalidate ?? []).map((key) => qc.invalidateQueries({ queryKey: key as unknown[] })));
      if (opts.success) toast(typeof opts.success === "function" ? opts.success(result) : opts.success);
      opts.onSuccess?.(result, vars);
    },
    onError: (error) => {
      opts.onError?.(error);
      if (!opts.quiet) toast(errorMessage(error, t("common.somethingWentWrong")), "error");
    },
  });
}
