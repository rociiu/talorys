import { useState } from "react";
import { EVENT_LIMITS, EVENT_SOURCE_TYPES, type EventSource, type EventSourceType } from "@talorys/shared";
import { BookOpen, CheckCircle2, Copy, KeyRound, Pencil, Plus, Send, Trash2, Webhook } from "lucide-react";
import { Badge, Button, Card, ConfirmDialog, Dialog, EmptyState, ErrorNotice, Input, Label, Select, Spinner, Switch } from "../ui";
import { keys, taskDataKeys, useApiMutation, useEventSources } from "../../hooks/queries";
import { useToast } from "../../hooks/toast";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { sourceStatusMeta, sourceTypeKey } from "./EventLabels";

export function EventSourcesTab() {
  const i18n = useI18n();
  const { t } = i18n;
  const toast = useToast();
  const sources = useEventSources();
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<EventSource | null>(null);
  const [deleting, setDeleting] = useState<EventSource | null>(null);
  const [rotating, setRotating] = useState<EventSource | null>(null);
  const [testing, setTesting] = useState<EventSource | null>(null);
  const [guideSource, setGuideSource] = useState<EventSource | null>(null);
  const [credentialReveal, setCredentialReveal] = useState<{ source: EventSource; credential: string } | null>(null);
  const [copiedCredential, setCopiedCredential] = useState(false);

  const toggle = useApiMutation(
    (s: EventSource) => api<{ source: EventSource }>(`/events/sources/${s.id}`, { method: "PATCH", body: { enabled: !s.enabled } }),
    { invalidate: [keys.eventSources, keys.eventApprovals, keys.events, keys.eventStats, keys.today] },
  );

  const rotate = useApiMutation(
    (s: EventSource) => api<{ source: EventSource; credential: string }>(`/events/sources/${s.id}/rotate`, { method: "POST", body: {} }),
    {
      invalidate: [keys.eventSources],
      onSuccess: (r) => {
        setRotating(null);
        setCopiedCredential(false);
        setCredentialReveal(r);
      },
    },
  );

  const verify = useApiMutation(
    (s: EventSource) => api(`/events/sources/${s.id}/verify`, { method: "POST", body: {} }),
    {
      invalidate: [keys.eventSources],
      success: t("events.sourceVerifyOk"),
    },
  );

  const sendTest = useApiMutation(
    (s: EventSource) => api(`/events/sources/${s.id}/test`, { method: "POST", body: { process_now: true } }),
    {
      invalidate: [keys.events, keys.eventSources, keys.eventStats, keys.eventApprovals, keys.today, keys.notifications, ...taskDataKeys],
      success: t("events.sourceTestSent"),
      onSuccess: () => setTesting(null),
    },
  );

  const remove = useApiMutation((id: string) => api(`/events/sources/${id}`, { method: "DELETE" }), {
    invalidate: [keys.eventSources, keys.eventRules, keys.eventApprovals, keys.events, keys.eventStats, keys.today],
    success: t("events.sourceDeleted"),
    onSuccess: () => setDeleting(null),
  });

  const ingestUrl = (sourceId: string) => `${window.location.origin}/api/events/ingest/${sourceId}`;

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(t("events.sourceCopied"));
      return true;
    } catch {
      return false;
    }
  };

  const data = sources.data;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-fg">{t("events.sourcesTitle")}</h2>
        <Button size="sm" onClick={() => { setEditing(null); setFormOpen(true); }}>
          <Plus className="h-4 w-4" /> {t("events.sourcesAdd")}
        </Button>
      </div>

      {sources.error ? (
        <ErrorNotice error={sources.error} onRetry={() => void sources.refetch()} />
      ) : sources.isLoading || !data ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : data.sources.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Webhook className="h-8 w-8" />}
            title={t("events.sourcesEmptyTitle")}
            action={
              <Button variant="outline" onClick={() => { setEditing(null); setFormOpen(true); }}>
                <Plus className="h-4 w-4" /> {t("events.sourcesAdd")}
              </Button>
            }
          >
            {t("events.sourcesEmptyBody")}
          </EmptyState>
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-border">
            {data.sources.map((s) => {
              const statusMeta = sourceStatusMeta(s.last_status);
              const url = ingestUrl(s.id);
              return (
                <li key={s.id} className="space-y-3 px-4 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-fg">{s.name}</span>
                        <Badge>{t(sourceTypeKey(s.source_type))}</Badge>
                        <Badge tone={statusMeta.tone}>{t(statusMeta.key)}</Badge>
                        {!s.has_credential && <Badge tone="warning">{t("events.noCredential")}</Badge>}
                      </div>
                      {s.description && <p className="mt-1 text-xs text-fg-muted">{s.description}</p>}
                      <p className="mt-1 text-xs text-fg-subtle">
                        {s.last_event_at ? t("events.lastEvent", { when: relativeTime(s.last_event_at, i18n) }) : t("events.noEventsYet")}
                        {" · "}
                        {s.rate_limit_per_min}/min
                        {" · "}
                        {s.retention_days}d
                        {s.credential_hint ? ` · ••••${s.credential_hint}` : ""}
                      </p>
                      {s.last_error && <p className="mt-1 text-xs text-danger">{s.last_error}</p>}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Switch
                        checked={s.enabled}
                        onChange={() => toggle.mutate(s)}
                        label={s.name}
                        disabled={toggle.isPending || (!s.enabled && !s.has_credential)}
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => verify.mutate(s)}
                        disabled={!s.enabled || !s.has_credential || (verify.isPending && verify.variables?.id === s.id)}
                        aria-label={t("events.sourceVerify")}
                        title={t("events.sourceVerify")}
                      >
                        <CheckCircle2 className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setTesting(s)}
                        disabled={!s.enabled || (sendTest.isPending && sendTest.variables?.id === s.id)}
                        aria-label={t("events.sourceSendTest")}
                        title={t("events.sourceSendTest")}
                      >
                        <Send className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => setGuideSource(s)} aria-label={t("events.sourceSetupGuide")} title={t("events.sourceSetupGuide")}>
                        <BookOpen className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => setRotating(s)} aria-label={t("events.sourceRotate")} title={t("events.sourceRotate")}>
                        <KeyRound className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => { setEditing(s); setFormOpen(true); }} aria-label={t("events.sourceEditTitle")} title={t("events.sourceEditTitle")}>
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => setDeleting(s)} aria-label={t("common.delete")} title={t("common.delete")}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 rounded-lg border border-border bg-subtle px-3 py-2">
                    <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted">{url}</code>
                    <Button variant="ghost" size="sm" onClick={() => void copyText(url)}>
                      <Copy className="h-3.5 w-3.5" /> {t("events.sourceCopyUrl")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <SourceFormDialog
        open={formOpen}
        editing={editing}
        githubAvailable={data?.github_credentials_available ?? true}
        onClose={() => { setFormOpen(false); setEditing(null); }}
        onCreated={(res) => {
          setFormOpen(false);
          setCopiedCredential(false);
          setCredentialReveal(res);
        }}
      />

      {/* One-time credential display dialog with leave warning */}
      <Dialog
        open={!!credentialReveal}
        onClose={() => {
          if (!copiedCredential && !window.confirm(t("events.credentialCloseWarn"))) return;
          setCredentialReveal(null);
        }}
        title={t("events.credentialOnceTitle")}
        footer={
          <Button
            onClick={() => {
              if (!copiedCredential && !window.confirm(t("events.credentialCloseWarn"))) return;
              setCredentialReveal(null);
            }}
          >
            {t("events.credentialConfirmClose")}
          </Button>
        }
      >
        {credentialReveal && (
          <div className="space-y-4 text-sm">
            <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs leading-5 text-fg">
              {t("events.credentialOnceWarning")}
            </div>
            <div>
              <Label>{t("events.sourceIngestUrl")}</Label>
              <div className="flex items-center gap-2 rounded-lg border border-border bg-subtle px-3 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-xs">{ingestUrl(credentialReveal.source.id)}</code>
                <Button variant="outline" size="sm" onClick={() => void copyText(ingestUrl(credentialReveal.source.id))}>
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
            <div>
              <Label>{credentialReveal.source.auth_type === "github_hmac" ? t("events.credentialGithubSecret") : t("events.credentialBearerToken")}</Label>
              <div className="flex items-center gap-2 rounded-lg border border-border bg-subtle px-3 py-2">
                <code data-testid="event-source-credential" className="min-w-0 flex-1 break-all font-mono text-xs">
                  {credentialReveal.credential}
                </code>
                <Button
                  size="sm"
                  onClick={async () => {
                    const ok = await copyText(credentialReveal.credential);
                    if (ok) setCopiedCredential(true);
                  }}
                >
                  <Copy className="h-3.5 w-3.5" /> {t("events.credentialCopy")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Dialog>

      <SetupGuideDialog source={guideSource} ingestUrl={guideSource ? ingestUrl(guideSource.id) : ""} onClose={() => setGuideSource(null)} />

      <ConfirmDialog
        open={!!rotating}
        title={rotating ? t("events.sourceRotateTitle", { name: rotating.name }) : ""}
        message={t("events.sourceRotateBody")}
        confirmLabel={t("events.sourceRotate")}
        onCancel={() => setRotating(null)}
        onConfirm={() => rotating && rotate.mutate(rotating)}
        loading={rotate.isPending}
      />

      <ConfirmDialog
        open={!!testing}
        title={testing ? t("events.sourceTestConfirmTitle", { name: testing.name }) : ""}
        message={t("events.sourceTestConfirmBody")}
        confirmLabel={t("events.sourceSendTest")}
        onCancel={() => setTesting(null)}
        onConfirm={() => testing && sendTest.mutate(testing)}
        loading={sendTest.isPending}
      />

      <ConfirmDialog
        open={!!deleting}
        title={deleting ? t("events.sourceDeleteTitle", { name: deleting.name }) : ""}
        message={t("events.sourceDeleteBody")}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        loading={remove.isPending}
      />
    </div>
  );
}

function SourceFormDialog({
  open,
  editing,
  githubAvailable,
  onClose,
  onCreated,
}: {
  open: boolean;
  editing: EventSource | null;
  githubAvailable: boolean;
  onClose: () => void;
  onCreated: (res: { source: EventSource; credential: string }) => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(editing?.name ?? "");
  const [sourceType, setSourceType] = useState<EventSourceType>(editing?.source_type ?? "generic");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [allowedTypes, setAllowedTypes] = useState(editing?.allowed_event_types.join(", ") ?? "");
  const [rateLimit, setRateLimit] = useState(String(editing?.rate_limit_per_min ?? EVENT_LIMITS.defaultSourceRateLimitPerMin));
  const [retentionDays, setRetentionDays] = useState(String(editing?.retention_days ?? EVENT_LIMITS.defaultRetentionDays));
  const [aiEnabled, setAiEnabled] = useState(editing?.ai_classification_enabled ?? false);
  const [webhookSecret, setWebhookSecret] = useState("");

  // Sync form state whenever modal opens for a different item
  const [lastOpenKey, setLastOpenKey] = useState("");
  const openKey = `${open}-${editing?.id ?? "new"}`;
  if (openKey !== lastOpenKey) {
    setLastOpenKey(openKey);
    setName(editing?.name ?? "");
    setSourceType(editing?.source_type ?? "generic");
    setDescription(editing?.description ?? "");
    setAllowedTypes(editing?.allowed_event_types.join(", ") ?? "");
    setRateLimit(String(editing?.rate_limit_per_min ?? EVENT_LIMITS.defaultSourceRateLimitPerMin));
    setRetentionDays(String(editing?.retention_days ?? EVENT_LIMITS.defaultRetentionDays));
    setAiEnabled(editing?.ai_classification_enabled ?? false);
    setWebhookSecret("");
  }

  const create = useApiMutation(
    (payload: Record<string, unknown>) => api<{ source: EventSource; credential: string }>("/events/sources", { method: "POST", body: payload }),
    {
      invalidate: [keys.eventSources, keys.eventStats, keys.today],
      success: t("events.sourceCreated"),
      onSuccess: onCreated,
    },
  );

  const update = useApiMutation(
    (payload: Record<string, unknown>) => api<{ source: EventSource }>(`/events/sources/${editing!.id}`, { method: "PATCH", body: payload }),
    {
      invalidate: [keys.eventSources, keys.eventStats, keys.today],
      success: t("events.sourceUpdated"),
      onSuccess: onClose,
    },
  );

  const saving = create.isPending || update.isPending;
  const blocked = !editing && sourceType === "github" && !githubAvailable;

  const submit = () => {
    const allowed = allowedTypes
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const rate = Math.max(1, Math.min(EVENT_LIMITS.maxSourceRateLimitPerMin, Number(rateLimit) || EVENT_LIMITS.defaultSourceRateLimitPerMin));
    const retention = Math.max(EVENT_LIMITS.minRetentionDays, Math.min(EVENT_LIMITS.maxRetentionDays, Number(retentionDays) || EVENT_LIMITS.defaultRetentionDays));
    if (editing) {
      update.mutate({
        name: name.trim(),
        description: description.trim(),
        allowed_event_types: allowed,
        rate_limit_per_min: rate,
        retention_days: retention,
        ai_classification_enabled: aiEnabled,
      });
    } else {
      create.mutate({
        name: name.trim(),
        source_type: sourceType,
        description: description.trim(),
        allowed_event_types: allowed,
        rate_limit_per_min: rate,
        retention_days: retention,
        ai_classification_enabled: aiEnabled,
        ...(sourceType === "github" && webhookSecret.trim() ? { webhook_secret: webhookSecret.trim() } : {}),
      });
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={editing ? t("events.sourceEditTitle") : t("events.sourceFormTitle")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button onClick={submit} loading={saving} disabled={!name.trim() || blocked}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !blocked) submit();
        }}
      >
        <div>
          <Label htmlFor="event-source-name">{t("events.sourceName")}</Label>
          <Input id="event-source-name" value={name} maxLength={80} placeholder={t("events.sourceNamePlaceholder")} onChange={(e) => setName(e.target.value)} />
        </div>
        {!editing && (
          <div>
            <Label htmlFor="event-source-type">{t("events.sourceType")}</Label>
            <Select id="event-source-type" value={sourceType} onChange={(e) => setSourceType(e.target.value as EventSourceType)}>
              {EVENT_SOURCE_TYPES.map((st) => (
                <option key={st} value={st}>
                  {t(sourceTypeKey(st))}
                </option>
              ))}
            </Select>
          </div>
        )}
        {blocked && <p className="text-xs leading-5 text-warning">{t("events.sourceGithubUnavailable")}</p>}
        {!editing && sourceType === "github" && githubAvailable && (
          <div>
            <Label htmlFor="event-source-secret" hint={t("events.sourceGithubSecretHint")}>
              {t("events.sourceGithubSecret")}
            </Label>
            <Input
              id="event-source-secret"
              type="password"
              autoComplete="off"
              value={webhookSecret}
              onChange={(e) => setWebhookSecret(e.target.value)}
            />
          </div>
        )}
        <div>
          <Label htmlFor="event-source-desc">{t("events.sourceDescription")}</Label>
          <Input id="event-source-desc" value={description} maxLength={400} placeholder={t("events.sourceDescriptionPlaceholder")} onChange={(e) => setDescription(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="event-source-allowed" hint={t("events.sourceAllowedTypesHint")}>
            {t("events.sourceAllowedTypes")}
          </Label>
          <Input id="event-source-allowed" value={allowedTypes} placeholder="pull_request.*, issues.opened" onChange={(e) => setAllowedTypes(e.target.value)} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="event-source-rate">{t("events.sourceRateLimit")}</Label>
            <Input id="event-source-rate" type="number" min={1} max={EVENT_LIMITS.maxSourceRateLimitPerMin} value={rateLimit} onChange={(e) => setRateLimit(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="event-source-retention">{t("events.sourceRetention")}</Label>
            <Input id="event-source-retention" type="number" min={EVENT_LIMITS.minRetentionDays} max={EVENT_LIMITS.maxRetentionDays} value={retentionDays} onChange={(e) => setRetentionDays(e.target.value)} />
          </div>
        </div>
        <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-subtle p-3">
          <div>
            <p className="text-sm font-medium">{t("events.sourceAiToggle")}</p>
            <p className="mt-0.5 text-xs leading-5 text-fg-subtle">{t("events.sourceAiHint")}</p>
          </div>
          <Switch checked={aiEnabled} onChange={setAiEnabled} label={t("events.sourceAiToggle")} />
        </div>
      </form>
    </Dialog>
  );
}

function SetupGuideDialog({ source, ingestUrl, onClose }: { source: EventSource | null; ingestUrl: string; onClose: () => void }) {
  const { t } = useI18n();
  if (!source) return null;

  const snippet =
    source.source_type === "github"
      ? `Payload URL: ${ingestUrl}
Content type: application/json
Secret: <your-github-webhook-secret>
Events: Pull requests, Issues, Pushes, Workflow runs, Releases`
      : source.source_type === "home_assistant"
        ? `# configuration.yaml
rest_command:
  talorys_event:
    url: "${ingestUrl}"
    method: POST
    headers:
      Authorization: "Bearer <EVENT_SOURCE_TOKEN>"
      Content-Type: "application/json"
    payload: >
      {"type":"home.alert","external_id":"ha-{{ now().timestamp() | int }}","title":"{{ title }}","payload":{"entity_id":"{{ entity_id }}"}}`
        : source.source_type === "ios_shortcuts"
          ? `Action: Get Contents of URL
URL: ${ingestUrl}
Method: POST
Headers:
  Authorization: Bearer <EVENT_SOURCE_TOKEN>
  Content-Type: application/json
Request Body (JSON):
  type: capture.idea
  external_id: shortcut-<UUID>
  title: <Provided Input>
  payload: {"device": "iPhone"}`
          : `curl -X POST "${ingestUrl}" \\
  -H "Authorization: Bearer <EVENT_SOURCE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "type": "custom.event",
    "external_id": "evt-001",
    "title": "Milestone completed",
    "payload": {"project": "talorys"}
  }'`;

  return (
    <Dialog open={!!source} onClose={onClose} title={`${t("events.sourceSetupGuide")} — ${source.name}`} wide footer={<Button variant="secondary" onClick={onClose}>{t("common.close")}</Button>}>
      <pre className="overflow-auto rounded-lg border border-border bg-subtle p-3 font-mono text-xs leading-5 text-fg">{snippet}</pre>
    </Dialog>
  );
}
