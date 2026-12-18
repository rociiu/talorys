import { type ReactNode, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { type Backup, BACKUP_MAX_BYTES, backupParts, evaluatePasswordStrength, GITHUB_URL, LANGUAGES, LIMIT_CEILINGS, type Limits, type MemoryHistorySettings, type Settings, TALORYS_VERSION } from "@talorys/shared";
import { Download, ExternalLink, LogOut, Monitor, Moon, Sun, Upload } from "lucide-react";
import { Badge, Button, Card, ConfirmDialog, CopyCode, ErrorNotice, Input, Label, PageHeader, Select, Spinner, Switch } from "../components/ui";
import { SemanticRecallCard } from "../components/SemanticRecallCard";
import { ChatAlertsCard } from "../components/ChatAlertsCard";
import { PushNotificationsCard } from "../components/PushNotificationsCard";
import { RemoteAccessCard } from "../components/RemoteAccessCard";
import { McpServersCard } from "../components/McpServersCard";
import { WebSearchCard } from "../components/WebSearchCard";
import { UsageBreakdown, UsagePricingNote } from "../components/UsageBreakdown";
import { keys, useApiMutation, useSessions, useSetTheme, useSettings, useSystemInfo, useUpdateStatus, useUsage } from "../hooks/queries";
import { useSession } from "../hooks/session";
import { useToast, errorMessage } from "../hooks/toast";
import { api, ApiError } from "../lib/api";
import { themeCoordinator } from "../lib/themePersistence";
import { cn, relativeTime } from "../lib/utils";
import { applyLanguage, browserLanguage, type I18n, LANGUAGE_NAMES, type PlainMessageKey, useI18n } from "../lib/i18n";
import { translateApiError, translatePasswordPolicy } from "../lib/i18n/errors";

const TABS = ["General", "AI", "Privacy", "Security", "Integrations", "About"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, PlainMessageKey> = {
  General: "settings.tabGeneral",
  AI: "settings.tabAi",
  Privacy: "settings.tabPrivacy",
  Security: "settings.tabSecurity",
  Integrations: "settings.tabIntegrations",
  About: "settings.tabAbout",
};

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        {hint && <p className="mt-0.5 text-xs leading-5 text-fg-subtle">{hint}</p>}
      </div>
      <div className="shrink-0 sm:w-64">{children}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="px-1 text-xs font-medium uppercase tracking-wider text-fg-subtle">{title}</h2>
      <Card>
        <div className="divide-y divide-border">{children}</div>
      </Card>
    </section>
  );
}

export default function SettingsPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const param = searchParams.get("tab");
  const tab: Tab = TABS.find((item) => item === param) ?? "General";
  const setTab = (next: Tab) => setSearchParams(next === "General" ? {} : { tab: next }, { replace: true });
  const { data: settings, isLoading, error, refetch } = useSettings();
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8 md:px-8">
      <PageHeader title={t("settings.title")} />
      <div className="mb-6 flex gap-1 overflow-x-auto border-b border-border" role="tablist">
        {TABS.map((item) => (
          <button type="button"
            key={item}
            role="tab"
            aria-selected={tab === item}
            onClick={() => setTab(item)}
            className={cn(
              "-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              tab === item ? "border-accent text-fg" : "border-transparent text-fg-muted hover:text-fg",
            )}
          >
            {t(TAB_LABEL[item])}
          </button>
        ))}
      </div>
      {error ? (
        <ErrorNotice error={error} onRetry={() => void refetch()} />
      ) : isLoading || !settings ? (
        <div className="flex justify-center py-16">
          <Spinner />
        </div>
      ) : (
        <div className="space-y-8 animate-fade-in">
          {tab === "General" && <GeneralTab settings={settings} />}
          {tab === "General" && <PushNotificationsCard />}
          {tab === "General" && <ChatAlertsCard />}
          {tab === "AI" && <AiTab settings={settings} />}
          {tab === "Privacy" && <PrivacyTab />}
          {tab === "Security" && <SecurityTab />}
          {tab === "Integrations" && <WebSearchCard settings={settings} />}
          {tab === "Integrations" && <McpServersCard />}
          {tab === "About" && <AboutTab settings={settings} />}
        </div>
      )}
    </div>
  );
}

function useSaveSettings() {
  const { t } = useI18n();
  const qc = useQueryClient();
  type Patch = Partial<Omit<Settings, "limits" | "memoryHistory">> & { limits?: Partial<Limits>; memoryHistory?: Partial<MemoryHistorySettings> };
  return useApiMutation((patch: Patch) => api<{ settings: Settings }>("/settings", { method: "PATCH", body: patch }), {
    success: t("settings.saved"),
    onSuccess: (r, patch) => {
      qc.setQueryData(keys.settings, themeCoordinator.reconcileFetchedSettings(r.settings));
      if (patch.timezone !== undefined) {
        void qc.invalidateQueries({ queryKey: keys.tasks });
        void qc.invalidateQueries({ queryKey: keys.today });
      }
      void qc.invalidateQueries({ queryKey: ["session"] });
      void qc.invalidateQueries({ queryKey: keys.automations });
      void qc.invalidateQueries({ queryKey: keys.update });
    },
  });
}

function GeneralTab({ settings }: { settings: Settings }) {
  const save = useSaveSettings();
  const setTheme = useSetTheme({ showSavedToast: true });
  const { t } = useI18n();
  const [name, setName] = useState(settings.agentName);
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [settings.timezone];
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <Section title={t("settings.sectionGeneral")}>
      <Row label={t("settings.agentName")} hint={t("settings.agentNameHint")}>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && name !== settings.agentName) save.mutate({ agentName: name.trim() });
          }}
        >
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} aria-label={t("settings.agentName")} />
          <Button type="submit" variant="outline" disabled={!name.trim() || name === settings.agentName}>
            {t("common.save")}
          </Button>
        </form>
      </Row>
      <Row
        label={t("settings.timezone")}
        hint={
          settings.timezone !== browserTz ? (
            <button type="button" className="text-accent underline-offset-2 hover:underline" onClick={() => save.mutate({ timezone: browserTz })}>
              {t("settings.useDeviceTimezone", { tz: browserTz })}
            </button>
          ) : (
            t("settings.timezoneHint")
          )
        }
      >
        <Select value={settings.timezone} onChange={(e) => save.mutate({ timezone: e.target.value })} aria-label={t("settings.timezone")}>
          {(zones.includes(settings.timezone) ? zones : [settings.timezone, ...zones]).map((z) => (
            <option key={z} value={z}>
              {z}
            </option>
          ))}
        </Select>
      </Row>
      <Row label={t("settings.language")} hint={t("settings.languageHint")}>
        <Select
          value={settings.language}
          onChange={(e) => {
            const value = e.target.value as Settings["language"];
            applyLanguage(value);
            save.mutate({ language: value });
          }}
          aria-label={t("settings.language")}
        >
          <option value="system">{t("settings.languageSystem", { language: LANGUAGE_NAMES[browserLanguage()] })}</option>
          {LANGUAGES.map((language) => (
            <option key={language} value={language} lang={language}>
              {LANGUAGE_NAMES[language]}
            </option>
          ))}
        </Select>
      </Row>
      <Row label={t("settings.theme")}>
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
          {(
            [
              ["system", "settings.themeSystem", Monitor],
              ["light", "settings.themeLight", Sun],
              ["dark", "settings.themeDark", Moon],
            ] as const
          ).map(([value, labelKey, Icon]) => (
            <button type="button"
              key={value}
              aria-pressed={settings.theme === value}
              onClick={() => {
                if (settings.theme !== value) setTheme.mutate(value);
              }}
              className={cn(
                "flex cursor-pointer items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium transition-colors",
                settings.theme === value ? "bg-surface text-fg shadow-sm" : "text-fg-muted hover:text-fg",
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {t(labelKey)}
            </button>
          ))}
        </div>
      </Row>
    </Section>
  );
}

const LIMIT_FIELDS: { key: keyof Limits; label: PlainMessageKey; hint: PlainMessageKey }[] = [
  { key: "maxOutputTokens", label: "settings.limitMaxOutputTokens", hint: "settings.limitMaxOutputTokensHint" },
  { key: "maxContextTokens", label: "settings.limitMaxContextTokens", hint: "settings.limitMaxContextTokensHint" },
  { key: "maxToolCalls", label: "settings.limitMaxToolCalls", hint: "settings.limitMaxToolCallsHint" },
  { key: "maxAgentIterations", label: "settings.limitMaxAgentIterations", hint: "settings.limitMaxAgentIterationsHint" },
  { key: "maxAiRequestsPerDay", label: "settings.limitMaxAiRequestsPerDay", hint: "settings.limitMaxAiRequestsPerDayHint" },
  { key: "maxScheduledAiRunsPerDay", label: "settings.limitMaxScheduledAiRunsPerDay", hint: "settings.limitMaxScheduledAiRunsPerDayHint" },
];

function AiTab({ settings }: { settings: Settings }) {
  const i18n = useI18n();
  const { t } = i18n;
  const save = useSaveSettings();
  const usage = useUsage();
  const [model, setModel] = useState(settings.model);
  const [limits, setLimits] = useState<Limits>(settings.limits);
  const [temperature, setTemperature] = useState(settings.temperature);
  const dirtyLimits = JSON.stringify(limits) !== JSON.stringify(settings.limits) || temperature !== settings.temperature;
  return (
    <>
      <Section title={t("settings.sectionModel")}>
        <Row label={t("settings.workersAiModel")} hint={t("settings.workersAiModelHint")}>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (model !== settings.model) save.mutate({ model: model.trim() });
            }}
          >
            <Input value={model} onChange={(e) => setModel(e.target.value)} aria-label={t("settings.modelIdLabel")} className="font-mono text-xs" />
            <Button type="submit" variant="outline" disabled={model === settings.model}>
              {t("common.save")}
            </Button>
          </form>
        </Row>
        <Row label={t("settings.learnFromConversations")} hint={t("settings.learnFromConversationsHint")}>
          <div className="flex justify-end">
            <Switch checked={settings.autoMemory} onChange={(v) => save.mutate({ autoMemory: v })} label={t("settings.learnFromConversations")} />
          </div>
        </Row>
        <Row label={t("settings.demoMode")} hint={t("settings.demoModeHint")}>
          <div className="flex justify-end">
            <Switch checked={settings.demoMode} onChange={(v) => save.mutate({ demoMode: v })} label={t("settings.demoMode")} />
          </div>
        </Row>
      </Section>

      <Section title={t("settings.sectionLimits")}>
        <Row label={t("settings.temperature")} hint={t("settings.temperatureHint")}>
          <div className="flex items-center gap-3">
            <input type="range" min={0} max={1.5} step={0.1} value={temperature} onChange={(e) => setTemperature(Number(e.target.value))} className="flex-1 accent-[var(--accent)]" aria-label={t("settings.temperature")} />
            <span className="w-8 text-right text-sm tabular-nums">{temperature.toLocaleString(i18n.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</span>
          </div>
        </Row>
        {LIMIT_FIELDS.map((f) => (
          <Row key={f.key} label={t(f.label)} hint={t("settings.limitHintWithMax", { hint: t(f.hint), max: LIMIT_CEILINGS[f.key] })}>
            <Input
              type="number"
              min={0}
              max={LIMIT_CEILINGS[f.key]}
              value={limits[f.key]}
              onChange={(e) => setLimits({ ...limits, [f.key]: Number(e.target.value) })}
              aria-label={t(f.label)}
            />
          </Row>
        ))}
        <div className="flex justify-end gap-2 px-5 py-3">
          <Button
            variant="ghost"
            disabled={!dirtyLimits}
            onClick={() => {
              setLimits(settings.limits);
              setTemperature(settings.temperature);
            }}
          >
            {t("common.reset")}
          </Button>
          <Button disabled={!dirtyLimits} loading={save.isPending} onClick={() => save.mutate({ limits, temperature })}>
            {t("settings.saveLimits")}
          </Button>
        </div>
      </Section>

      <Section title={t("settings.sectionUsage")}>
        {usage.isLoading || !usage.data ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-px bg-border sm:grid-cols-4">
              {[
                [t("settings.chatRequestsToday"), `${usage.data.today.ai_requests.toLocaleString(i18n.locale)} / ${usage.data.limits.maxAiRequestsPerDay.toLocaleString(i18n.locale)}`],
                [t("settings.aiErrorsToday"), usage.data.today.ai_errors.toLocaleString(i18n.locale)],
                [t("settings.toolCallsToday"), usage.data.today.tool_calls.toLocaleString(i18n.locale)],
                [t("settings.scheduledAiRuns"), `${usage.data.today.scheduled_ai_runs.toLocaleString(i18n.locale)} / ${usage.data.limits.maxScheduledAiRunsPerDay.toLocaleString(i18n.locale)}`],
              ].map(([label, value]) => (
                <div key={label} className="bg-surface px-5 py-4">
                  <p className="text-xs text-fg-subtle">{label}</p>
                  <p className="mt-1 text-lg font-semibold tabular-nums">{value}</p>
                </div>
              ))}
            </div>
            <div className="grid gap-px bg-border md:grid-cols-2">
              <div className="bg-surface px-5 py-4">
                <h3 className="mb-3 text-sm font-medium">{t("settings.todayUtc")}</h3>
                <UsageBreakdown counters={usage.data.today} />
              </div>
              <div className="bg-surface px-5 py-4">
                <h3 className="mb-3 text-sm font-medium">{t("settings.last7Days")}</h3>
                <p className="mb-3 text-xs tabular-nums text-fg-muted">
                  {t("settings.last7DaysSummary", {
                    requests: usage.data.last_7_days.ai_requests,
                    errors: usage.data.last_7_days.ai_errors,
                    tools: usage.data.last_7_days.tool_calls,
                    runs: usage.data.last_7_days.scheduled_ai_runs,
                  })}
                </p>
                <UsageBreakdown counters={usage.data.last_7_days} />
              </div>
            </div>
            <div className="px-5 py-4 text-xs leading-5 text-fg-subtle">
              <Badge tone="warning" className="mb-2">
                {t("settings.estimatesBadge")}
              </Badge>
              <UsagePricingNote data={usage.data} />
              <a href={usage.data.dashboard_url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1 text-accent hover:underline">
                {t("settings.openCloudflareDashboard")} <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          </>
        )}
      </Section>
      <SemanticRecallCard />
      <MemoryHistorySection settings={settings} />
    </>
  );
}

function MemoryHistorySection({ settings }: { settings: Settings }) {
  const { t } = useI18n();
  const save = useSaveSettings();
  const mh = settings.memoryHistory;
  return (
    <Section title={t("settings.sectionMemoryHistory")}>
      <Row
        label={t("settings.memoryConflictReview")}
        hint={t("settings.memoryConflictReviewHint")}
      >
        <div className="flex justify-end">
          <Switch checked={mh.conflictReview} onChange={(v) => save.mutate({ memoryHistory: { conflictReview: v } })} label={t("settings.memoryConflictReview")} />
        </div>
      </Row>
      {mh.conflictReview && (
        <Row label={t("settings.checkConflictsWithAi")} hint={t("settings.checkConflictsWithAiHint")}>
          <div className="flex justify-end">
            <Switch checked={mh.aiConflictCheck} onChange={(v) => save.mutate({ memoryHistory: { aiConflictCheck: v } })} label={t("settings.checkConflictsWithAi")} />
          </div>
        </Row>
      )}
    </Section>
  );
}

function downloadJson(json: string, filename: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function BackupDownload() {
  const { t } = useI18n();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<string[] | null>([]);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function prepare() {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFiles([]);
    try {
      const backup = await api<Backup>("/export", { signal: controller.signal });
      if (controller.signal.aborted) return;
      const parts = backupParts(backup);
      if (parts?.length === 1) downloadJson(parts[0]!, "talorys-backup.json");
      else setFiles(parts);
    } catch (error) {
      if (!controller.signal.aborted) toast(errorMessage(error, t("common.somethingWentWrong")), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button variant="outline" className="w-full" loading={busy} onClick={prepare}>
        <Download className="h-4 w-4" /> {t("settings.downloadBackup")}
      </Button>
      {files === null ? (
        <div role="alert" className="text-sm text-danger">
          {t("settings.backupIndivisible")}{" "}
          <a className="underline" href="/api/export" download="talorys-archive.json">{t("settings.downloadArchive")}</a>
        </div>
      ) : files.length > 0 && (
        <>
          <p role="status" className="text-sm text-fg-muted">{t("settings.backupParts")}</p>
          {files.map((file, i) => {
            const part = String(i + 1).padStart(String(files.length).length, "0");
            const name = `talorys-backup-${part}-of-${files.length}.json`;
            return <Button key={name} variant="outline" className="w-full" onClick={() => downloadJson(file, name)}>{name}</Button>;
          })}
        </>
      )}
    </div>
  );
}

function PrivacyTab() {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [confirm, setConfirm] = useState<"history" | "memories" | null>(null);
  const clear = useApiMutation(
    (what: "history" | "memories") => api(what === "history" ? "/conversations" : "/memories", { method: "DELETE", body: { confirm: "DELETE" } }),
    {
      invalidate: [["conversations"], ["memories"]],
      success: (r) => t("settings.deletedItems", { count: (r as { deleted: number }).deleted }),
      onSuccess: () => setConfirm(null),
    },
  );

  async function onImport(file: File) {
    setImporting(true);
    try {
      if (file.size > BACKUP_MAX_BYTES) throw new Error(t("settings.backupTooLarge"));
      const json = JSON.parse(await file.text());
      const r = await api<{ imported: Record<string, number> & { automations_paused: number; mcp_servers?: number; ignored_settings: string[] } }>("/import", {
        method: "POST",
        body: json,
      });
      const { automations_paused, mcp_servers, ignored_settings, ...counts } = r.imported;
      const notes = [
        automations_paused ? t("settings.importAutomationsPaused", { count: automations_paused }) : "",
        mcp_servers ? t("settings.importMcpDisabled", { count: mcp_servers }) : "",
        ignored_settings.length ? t("settings.importKeptSettings", { settings: ignored_settings.join(", ") }) : "",
      ].filter(Boolean);
      const countsText = Object.entries(counts)
        .map(([k, v]) => `${v} ${k}`)
        .join(", ");
      toast(notes.length ? t("settings.importedSummaryWithNotes", { counts: countsText, notes: notes.join("; ") }) : t("settings.importedSummary", { counts: countsText }));
      await qc.invalidateQueries();
    } catch (error) {
      toast(error instanceof SyntaxError ? t("settings.invalidJsonFile") : errorMessage(error, t("common.somethingWentWrong")), "error");
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  return (
    <>
      <Section title={t("settings.sectionYourData")}>
        <div className="px-5 py-4 text-sm leading-6 text-fg-muted">
          {t("settings.yourDataExplain")}
        </div>
        <Row label={t("settings.exportData")} hint={t("settings.exportDataHint")}>
          <BackupDownload />
        </Row>
        <Row label={t("settings.importData")} hint={t("settings.importDataHint")}>
          <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" onChange={(e) => e.target.files?.[0] && void onImport(e.target.files[0])} />
          <Button variant="outline" className="w-full justify-center" loading={importing} onClick={() => fileRef.current?.click()}>
            <Upload className="h-4 w-4" /> {t("settings.chooseBackupFile")}
          </Button>
        </Row>
      </Section>
      <Section title={t("settings.sectionDangerZone")}>
        <Row label={t("settings.deleteHistory")} hint={t("settings.deleteHistoryHint")}>
          <Button variant="outline" className="w-full justify-center text-danger" onClick={() => setConfirm("history")}>
            {t("settings.deleteHistoryAction")}
          </Button>
        </Row>
        <Row label={t("settings.clearMemories")} hint={t("settings.clearMemoriesHint")}>
          <Button variant="outline" className="w-full justify-center text-danger" onClick={() => setConfirm("memories")}>
            {t("settings.clearMemories")}
          </Button>
        </Row>
      </Section>
      <ConfirmDialog
        open={!!confirm}
        title={confirm === "history" ? t("settings.deleteAllConversationsTitle") : t("settings.clearAllMemoriesTitle")}
        message={t("settings.irreversibleBackupHint")}
        confirmLabel={confirm === "history" ? t("settings.deleteAll") : t("settings.clearAll")}
        onCancel={() => setConfirm(null)}
        onConfirm={() => confirm && clear.mutate(confirm)}
        loading={clear.isPending}
      />
    </>
  );
}

function SecurityTab() {
  const i18n = useI18n();
  const { t, rich } = i18n;
  const { logout } = useSession();
  const sessions = useSessions();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmNext, setConfirmNext] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const strengthProblem = next ? evaluatePasswordStrength(next) : null;
  const strength = strengthProblem ? translatePasswordPolicy(strengthProblem.code, i18n) : null;
  const change = useApiMutation(() => api("/auth/password", { method: "POST", body: { current_password: current, new_password: next } }), {
    invalidate: [keys.sessions],
    success: t("settings.passwordChanged"),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setConfirmNext("");
    },
  });
  const revoke = useApiMutation((id: string) => api(`/auth/sessions/${id}`, { method: "DELETE" }), { invalidate: [keys.sessions], success: t("settings.sessionSignedOut") });
  const revokeOthers = useApiMutation(() => api("/auth/sessions/revoke-others", { method: "POST", body: {} }), {
    invalidate: [keys.sessions],
    success: t("settings.signedOutOtherSessions"),
  });
  useEffect(() => setFormError(change.error instanceof ApiError ? translateApiError(change.error, i18n, change.error.message) : null), [change.error, i18n]);

  return (
    <>
      <Section title={t("settings.sectionChangePassword")}>
        <form
          className="space-y-4 px-5 py-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (next !== confirmNext) return setFormError(t("settings.passwordsDoNotMatch"));
            if (strength) return setFormError(strength);
            setFormError(null);
            change.mutate(undefined);
          }}
        >
          <input type="text" autoComplete="username" value="owner" readOnly hidden />
          <div>
            <Label htmlFor="pw-current">{t("settings.currentPassword")}</Label>
            <Input id="pw-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="pw-new">{t("settings.newPassword")}</Label>
              <Input id="pw-new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
              {next && <p className={cn("mt-1 text-xs", strength ? "text-warning" : "text-success")}>{strength ?? t("settings.strongEnough")}</p>}
            </div>
            <div>
              <Label htmlFor="pw-confirm">{t("settings.confirmNewPassword")}</Label>
              <Input id="pw-confirm" type="password" autoComplete="new-password" value={confirmNext} onChange={(e) => setConfirmNext(e.target.value)} />
            </div>
          </div>
          {formError && <p className="text-sm text-danger">{formError}</p>}
          <div className="flex justify-end">
            <Button type="submit" loading={change.isPending} disabled={!current || !next || !confirmNext}>
              {t("settings.changePasswordAction")}
            </Button>
          </div>
        </form>
      </Section>
      <Section title={t("settings.sectionActiveSessions")}>
        {sessions.isLoading ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : (
          sessions.data?.map((s) => (
            <div key={s.id} className="flex items-center justify-between gap-3 px-5 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm">
                  {describeAgent(s.user_agent, t)} {s.current && <Badge tone="accent">{t("settings.thisDevice")}</Badge>}
                </p>
                <p className="text-xs text-fg-subtle">
                  {t("settings.sessionActivity", { created: relativeTime(s.created_at, i18n), lastSeen: relativeTime(s.last_seen_at, i18n) })}
                </p>
              </div>
              {!s.current && (
                <Button variant="ghost" size="sm" onClick={() => revoke.mutate(s.id)}>
                  {t("settings.signOut")}
                </Button>
              )}
            </div>
          ))
        )}
        <div className="flex flex-wrap justify-end gap-2 px-5 py-3">
          <Button variant="outline" size="sm" onClick={() => revokeOthers.mutate(undefined)} loading={revokeOthers.isPending}>
            {t("settings.signOutOtherSessions")}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void logout()}>
            <LogOut className="h-3.5 w-3.5" /> {t("settings.lockThisDevice")}
          </Button>
        </div>
      </Section>
      <p className="px-1 text-xs leading-5 text-fg-subtle">
        {rich("settings.forgotPasswordHint", { command: <CopyCode>npx create-talorys@latest reset-password</CopyCode> })}
      </p>
      <RemoteAccessCard />
    </>
  );
}

function describeAgent(ua: string, t: I18n["t"]): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : t("settings.browserGeneric");
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return os ? t("settings.browserOnOs", { browser, os }) : browser;
}

function AboutTab({ settings }: { settings: Settings }) {
  const { t, rich } = useI18n();
  const info = useSystemInfo();
  const update = useUpdateStatus();
  const save = useSaveSettings();
  const latest = update.data?.update_available ? update.data.latest : null;
  return (
    <Section title={t("settings.sectionAbout")}>
      <Row label={t("settings.version")} hint={latest ? t("settings.versionAvailable", { version: latest }) : undefined}>
        <div className="flex items-center justify-end gap-2">
          {latest && <Badge tone="accent">{t("settings.badgeNew")}</Badge>}
          <p className="font-mono text-sm">{info.data?.deployed_version ?? TALORYS_VERSION}</p>
        </div>
      </Row>
      <Row label={t("settings.checkForUpdates")} hint={t("settings.checkForUpdatesHint")}>
        <div className="flex justify-end">
          <Switch checked={settings.updateCheck} onChange={(v) => save.mutate({ updateCheck: v })} label={t("settings.checkForUpdates")} />
        </div>
      </Row>
      <Row label={t("settings.deployment")} hint={t("settings.deploymentHint")}>
        <div className="space-y-1 text-right text-xs text-fg-muted">
          {info.data ? (
            <>
              <p>{rich("settings.installation", { id: <span className="font-mono">{info.data.installation_id ?? t("settings.installationLocal")}</span> })}</p>
              <p>{t("settings.schemaEnv", { version: info.data.schema_version, env: info.data.environment })}</p>
              <p>
                {t("settings.aiProviderLine", {
                  provider:
                    info.data.ai_provider === "workers-ai"
                      ? t("settings.aiProviderWorkersAi")
                      : info.data.ai_provider === "mock"
                        ? t("settings.aiProviderMock")
                        : t("settings.aiProviderUnavailable"),
                })}
              </p>
            </>
          ) : (
            <Spinner className="ml-auto h-4 w-4" />
          )}
        </div>
      </Row>
      <Row label={t("settings.sourceCode")} hint={t("settings.sourceCodeHint")}>
        <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className="flex items-center justify-end gap-1 text-sm text-accent hover:underline">
          GitHub <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </Row>
      <Row label={t("settings.update")} hint={t("settings.updateHint")}>
        <div className="flex justify-end">
          <CopyCode>npx create-talorys@latest update</CopyCode>
        </div>
      </Row>
    </Section>
  );
}
