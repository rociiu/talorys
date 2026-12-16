import { useState } from "react";
import {
  EVENT_ACTION_TYPES,
  EVENT_CONDITION_OPERATORS,
  EVENT_DUE_PRESETS,
  EVENT_LIMITS,
  EVENT_NOTIFICATION_PATHS,
  type EventActionType,
  type EventCondition,
  type EventConditionOperator,
  type EventDuePreset,
  type EventRule,
  type EventRuleAction,
  type EventRulePreviewResult,
  type EventRuleTemplate,
  type EventSource,
  MEMORY_CATEGORIES,
  type MemoryCategory,
  TASK_PRIORITIES,
  type TaskPriority,
} from "@talorys/shared";
import { ArrowDown, ArrowUp, Copy, Eye, Pencil, Plus, Sparkles, Trash2, Workflow } from "lucide-react";
import { Badge, Button, Card, ConfirmDialog, Dialog, EmptyState, ErrorNotice, Input, Label, Select, Spinner, Switch, Textarea } from "../ui";
import {
  keys,
  useApiMutation,
  useEventRules,
  useEventSources,
  useEventTemplates,
  useProjects,
} from "../../hooks/queries";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { actionTypeKey, duePresetKey, operatorKey } from "./EventLabels";

export function EventRulesTab() {
  const i18n = useI18n();
  const { t } = i18n;
  const rules = useEventRules();
  const sources = useEventSources();
  const templates = useEventTemplates();

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<EventRule | null>(null);
  const [fromTemplate, setFromTemplate] = useState<EventRuleTemplate | null>(null);
  const [deleting, setDeleting] = useState<EventRule | null>(null);

  const toggle = useApiMutation(
    (r: EventRule) => api(`/events/rules/${r.id}`, { method: "PATCH", body: { enabled: !r.enabled } }),
    { invalidate: [keys.eventRules, keys.eventApprovals, keys.events, keys.eventStats, keys.today] },
  );

  const duplicate = useApiMutation((id: string) => api(`/events/rules/${id}/duplicate`, { method: "POST", body: {} }), {
    invalidate: [keys.eventRules],
    success: t("events.ruleDuplicated"),
  });

  const remove = useApiMutation((id: string) => api(`/events/rules/${id}`, { method: "DELETE" }), {
    invalidate: [keys.eventRules, keys.eventApprovals, keys.events, keys.eventStats, keys.today],
    success: t("events.ruleDeleted"),
    onSuccess: () => setDeleting(null),
  });

  const sourceList = sources.data?.sources ?? [];
  const sourceById = new Map(sourceList.map((s) => [s.id, s]));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-fg">{t("events.rulesTitle")}</h2>
        <Button
          size="sm"
          onClick={() => {
            setEditing(null);
            setFromTemplate(null);
            setFormOpen(true);
          }}
        >
          <Plus className="h-4 w-4" /> {t("events.rulesAdd")}
        </Button>
      </div>

      {/* Built-in GitHub templates requiring explicit owner confirmation */}
      {(templates.data?.length ?? 0) > 0 && (
        <section className="space-y-2">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.templatesTitle")}</h3>
            <p className="mt-0.5 text-xs text-fg-subtle">{t("events.templatesHint")}</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {templates.data!.map((tpl) => (
              <Card key={tpl.id} className="flex flex-col justify-between p-4">
                <div>
                  <p className="text-sm font-medium text-fg">{tpl.name}</p>
                  <p className="mt-1 text-xs leading-5 text-fg-muted">{tpl.description}</p>
                  <p className="mt-2 font-mono text-[11px] text-fg-subtle">{tpl.event_type}</p>
                </div>
                <div className="mt-3 flex justify-end">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setEditing(null);
                      setFromTemplate(tpl);
                      setFormOpen(true);
                    }}
                  >
                    {t("events.templateUse")}
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}

      {rules.error ? (
        <ErrorNotice error={rules.error} onRetry={() => void rules.refetch()} />
      ) : rules.isLoading || !rules.data ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : rules.data.rules.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Workflow className="h-8 w-8" />}
            title={t("events.rulesEmptyTitle")}
            action={
              <Button
                variant="outline"
                onClick={() => {
                  setEditing(null);
                  setFromTemplate(null);
                  setFormOpen(true);
                }}
              >
                <Plus className="h-4 w-4" /> {t("events.rulesAdd")}
              </Button>
            }
          >
            {t("events.rulesEmptyBody")}
          </EmptyState>
        </Card>
      ) : (
        <Card>
          <ul className="divide-y divide-border">
            {rules.data.rules.map((rule) => {
              const src = rule.source_id ? sourceById.get(rule.source_id) : null;
              return (
                <li key={rule.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-4 sm:flex-nowrap">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-fg">{rule.name}</span>
                      <Badge>{t("events.ruleVersion", { version: rule.version })}</Badge>
                      {rule.last_status === "failed" && <Badge tone="danger">{t("events.statusFailed")}</Badge>}
                      {rule.ai_classification_enabled && (
                        <Badge tone="accent">
                          <Sparkles className="mr-1 h-3 w-3" /> AI
                        </Badge>
                      )}
                    </div>
                    {rule.description && <p className="mt-0.5 text-xs text-fg-muted">{rule.description}</p>}
                    <p className="mt-1 text-xs text-fg-subtle">
                      <span>{src ? src.name : rule.source_type ?? t("events.ruleAnySource")}</span>
                      {" / "}
                      <span className="font-mono">{rule.event_type}</span>
                      {rule.last_matched_at && ` · ${relativeTime(rule.last_matched_at, i18n)}`}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {rule.actions.map((a) => (
                        <Badge key={a.id} tone="accent">
                          {t(actionTypeKey(a.type))}
                        </Badge>
                      ))}
                    </div>
                    {rule.last_error && <p className="mt-1 text-xs text-danger">{rule.last_error}</p>}
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <Switch checked={rule.enabled} onChange={() => toggle.mutate(rule)} label={rule.name} disabled={toggle.isPending} />
                    <Button variant="ghost" size="icon" onClick={() => duplicate.mutate(rule.id)} aria-label={t("events.ruleDuplicate")} title={t("events.ruleDuplicate")}>
                      <Copy className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        setFromTemplate(null);
                        setEditing(rule);
                        setFormOpen(true);
                      }}
                      aria-label={t("events.ruleEditTitle")}
                      title={t("events.ruleEditTitle")}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button variant="ghost" size="icon" onClick={() => setDeleting(rule)} aria-label={t("common.delete")} title={t("common.delete")}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <RuleEditorDialog
        open={formOpen}
        editing={editing}
        template={fromTemplate}
        sources={sourceList}
        onClose={() => {
          setFormOpen(false);
          setEditing(null);
          setFromTemplate(null);
        }}
      />

      <ConfirmDialog
        open={!!deleting}
        title={deleting ? t("events.ruleDeleteTitle", { name: deleting.name }) : ""}
        message={t("events.ruleDeleteBody")}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        loading={remove.isPending}
      />
    </div>
  );
}

function defaultAction(type: EventActionType): EventRuleAction {
  const id = `act-${crypto.randomUUID().slice(0, 8)}`;
  switch (type) {
    case "create_task":
      return { id, type: "create_task", title: "{{title}}", description: "{{description}}", priority: "medium", project_id: null, due_preset: "none" };
    case "create_note":
      return { id, type: "create_note", title: "{{title}}", content: "{{description}}", project_id: null };
    case "send_notification":
      return { id, type: "send_notification", title: "{{source_name}}: {{title}}", message: "{{description}}", destination: "/events" };
    case "propose_memory":
      return { id, type: "propose_memory", content: "{{title}}", category: "other" };
    case "record_activity":
      return { id, type: "record_activity", summary: "{{source_name}}: {{title}}" };
    case "ignore_event":
      return { id, type: "ignore_event", reason: "Ignored by rule" };
  }
}

function RuleEditorDialog({
  open,
  editing,
  template,
  sources,
  onClose,
}: {
  open: boolean;
  editing: EventRule | null;
  template: EventRuleTemplate | null;
  sources: EventSource[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const projects = useProjects();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [sourceId, setSourceId] = useState<string>("");
  const [eventType, setEventType] = useState("*");
  const [logic, setLogic] = useState<"and" | "or">("and");
  const [conditions, setConditions] = useState<EventCondition[]>([]);
  const [actions, setActions] = useState<EventRuleAction[]>([defaultAction("create_task")]);
  const [aiEnabled, setAiEnabled] = useState(false);

  // Preview state
  const [showPreview, setShowPreview] = useState(false);
  const [sampleJson, setSampleJson] = useState("");
  const [previewResult, setPreviewResult] = useState<EventRulePreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [lastKey, setLastKey] = useState("");
  const key = `${open}-${editing?.id ?? template?.id ?? "new"}`;
  if (key !== lastKey) {
    setLastKey(key);
    setPreviewResult(null);
    setPreviewError(null);
    setShowPreview(false);
    if (editing) {
      setName(editing.name);
      setDescription(editing.description);
      setEnabled(editing.enabled);
      setSourceId(editing.source_id ?? "");
      setEventType(editing.event_type);
      setLogic(editing.conditions.logic);
      setConditions(editing.conditions.conditions.filter((c): c is EventCondition => !("logic" in c)));
      setActions(editing.actions.length ? editing.actions : [defaultAction("create_task")]);
      setAiEnabled(editing.ai_classification_enabled);
      setSampleJson(
        JSON.stringify(
          {
            event_type: editing.event_type === "*" ? "test.event" : editing.event_type.replace(".*", ".opened"),
            title: "Sample event title",
            description: "Sample event description",
            payload: { repository: "rociiu/talorys", number: 125 },
          },
          null,
          2,
        ),
      );
    } else if (template) {
      setName(template.name);
      setDescription(template.description);
      setEnabled(true);
      const matchingSource = sources.find((s) => s.source_type === template.source_type);
      setSourceId(matchingSource?.id ?? "");
      setEventType(template.event_type);
      setLogic(template.conditions.logic);
      setConditions(template.conditions.conditions.filter((c): c is EventCondition => !("logic" in c)));
      setActions(template.actions.map((a) => ({ ...a, id: `act-${crypto.randomUUID().slice(0, 8)}` })));
      setAiEnabled(false);
      setSampleJson(JSON.stringify(template.sample_event, null, 2));
    } else {
      setName("");
      setDescription("");
      setEnabled(true);
      setSourceId(sources[0]?.id ?? "");
      setEventType("*");
      setLogic("and");
      setConditions([]);
      setActions([defaultAction("create_task")]);
      setAiEnabled(false);
      setSampleJson(
        JSON.stringify(
          {
            event_type: "test.event",
            title: "Sample event title",
            description: "Sample event description",
            payload: { repository: "rociiu/talorys", number: 125 },
          },
          null,
          2,
        ),
      );
    }
  }

  const buildPayload = () => {
    const selectedSource = sources.find((s) => s.id === sourceId);
    return {
      name: name.trim(),
      description: description.trim(),
      enabled,
      source_id: sourceId || null,
      source_type: selectedSource ? selectedSource.source_type : template?.source_type ?? null,
      event_type: eventType.trim() || "*",
      conditions: {
        logic,
        conditions: conditions.filter((c) => c.field.trim()),
      },
      actions,
      ai_classification_enabled: aiEnabled,
      priority: editing?.priority ?? 100,
    };
  };

  const create = useApiMutation((payload: ReturnType<typeof buildPayload>) => api("/events/rules", { method: "POST", body: payload }), {
    invalidate: [keys.eventRules],
    success: t("events.ruleCreated"),
    onSuccess: onClose,
  });

  const update = useApiMutation((payload: ReturnType<typeof buildPayload>) => api(`/events/rules/${editing!.id}`, { method: "PATCH", body: payload }), {
    invalidate: [keys.eventRules, keys.eventApprovals, keys.events, keys.eventStats, keys.today],
    success: t("events.ruleUpdated"),
    onSuccess: onClose,
  });

  const runPreview = useApiMutation(
    (body: { rule: ReturnType<typeof buildPayload>; event: Record<string, unknown> }) =>
      api<{ preview: EventRulePreviewResult }>("/events/rules/preview", { method: "POST", body }),
    {
      quiet: true,
      onSuccess: (r) => {
        setPreviewError(null);
        setPreviewResult(r.preview);
      },
      onError: (err) => {
        setPreviewResult(null);
        setPreviewError(err instanceof Error ? err.message : t("common.somethingWentWrong"));
      },
    },
  );

  const handlePreview = () => {
    try {
      const parsed = JSON.parse(sampleJson) as Record<string, unknown>;
      const selectedSource = sources.find((s) => s.id === sourceId);
      runPreview.mutate({
        rule: { ...buildPayload(), name: name.trim() || "Preview rule" },
        event: {
          source_id: selectedSource?.id ?? "preview-source",
          source_name: selectedSource?.name ?? "Sample Source",
          source_type: selectedSource?.source_type ?? template?.source_type ?? "generic",
          ...parsed,
        },
      });
    } catch {
      setPreviewError(t("events.rulePreviewInvalidJson"));
    }
  };

  const updateAction = (index: number, next: EventRuleAction) => {
    setActions((prev) => prev.map((a, i) => (i === index ? next : a)));
  };

  const moveAction = (index: number, dir: -1 | 1) => {
    setActions((prev) => {
      const target = index + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      [copy[index], copy[target]] = [copy[target]!, copy[index]!];
      return copy;
    });
  };

  const saving = create.isPending || update.isPending;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={editing ? t("events.ruleEditTitle") : t("events.ruleFormTitle")}
      wide
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button variant="outline" size="sm" onClick={() => setShowPreview((v) => !v)}>
            <Eye className="h-3.5 w-3.5" /> {t("events.rulePreview")}
          </Button>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => (editing ? update.mutate(buildPayload()) : create.mutate(buildPayload()))}
              loading={saving}
              disabled={!name.trim() || !eventType.trim() || actions.length === 0}
            >
              {t("common.save")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="rule-name">{t("events.ruleName")}</Label>
            <Input id="rule-name" value={name} maxLength={120} placeholder={t("events.ruleNamePlaceholder")} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="rule-desc">{t("events.ruleDescription")}</Label>
            <Input id="rule-desc" value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
          </div>
        </div>

        {/* Trigger */}
        <div className="space-y-3 rounded-lg border border-border bg-subtle p-3">
          <p className="text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.ruleTrigger")}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="rule-source">{t("events.ruleSource")}</Label>
              <Select id="rule-source" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
                <option value="">{t("events.ruleAnySource")}</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="rule-event-type" hint={t("events.ruleEventTypeHint")}>
                {t("events.ruleEventType")}
              </Label>
              <Input id="rule-event-type" value={eventType} placeholder="pull_request.opened" onChange={(e) => setEventType(e.target.value)} />
            </div>
          </div>
        </div>

        {/* Conditions */}
        <div className="space-y-3 rounded-lg border border-border bg-subtle p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.ruleConditions")}</p>
            <div className="flex items-center gap-2">
              <Select
                aria-label={t("events.ruleConditions")}
                value={logic}
                onChange={(e) => setLogic(e.target.value as "and" | "or")}
                className="h-8 w-auto text-xs"
              >
                <option value="and">{t("events.ruleMatchAll")}</option>
                <option value="or">{t("events.ruleMatchAny")}</option>
              </Select>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConditions((prev) => [...prev, { field: "payload.repository", operator: "equals", value: "" }])}
                disabled={conditions.length >= EVENT_LIMITS.maxConditionsPerRule}
              >
                <Plus className="h-3.5 w-3.5" /> {t("events.ruleAddCondition")}
              </Button>
            </div>
          </div>
          {conditions.map((cond, idx) => (
            <div key={idx} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,1fr)_auto]">
              <Input
                value={cond.field}
                placeholder={t("events.ruleFieldPlaceholder")}
                aria-label={t("events.conditionFieldLabel", { n: idx + 1 })}
                onChange={(e) => setConditions((prev) => prev.map((c, i) => (i === idx ? { ...c, field: e.target.value } : c)))}
              />
              <Select
                value={cond.operator}
                aria-label={t("events.conditionOperatorLabel", { n: idx + 1 })}
                onChange={(e) => setConditions((prev) => prev.map((c, i) => (i === idx ? { ...c, operator: e.target.value as EventConditionOperator } : c)))}
              >
                {EVENT_CONDITION_OPERATORS.map((op) => (
                  <option key={op} value={op}>
                    {t(operatorKey(op))}
                  </option>
                ))}
              </Select>
              {cond.operator !== "exists" && cond.operator !== "not_exists" ? (
                <Input
                  value={String(cond.value ?? "")}
                  placeholder={t("events.ruleValuePlaceholder")}
                  aria-label={t("events.conditionValueLabel", { n: idx + 1 })}
                  onChange={(e) => setConditions((prev) => prev.map((c, i) => (i === idx ? { ...c, value: e.target.value } : c)))}
                />
              ) : (
                <div />
              )}
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setConditions((prev) => prev.filter((_, i) => i !== idx))}
                aria-label={t("events.ruleRemove")}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          ))}
        </div>

        {/* Ordered Actions */}
        <div className="space-y-3 rounded-lg border border-border bg-subtle p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("events.ruleActions")}</p>
              <p className="mt-0.5 text-[11px] text-fg-subtle">
                {t("events.ruleTemplateHint", { examples: "{{title}}, {{description}}, {{source_name}}, {{event_type}}, {{payload.field}}" })}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setActions((prev) => [...prev, defaultAction("send_notification")])}
              disabled={actions.length >= EVENT_LIMITS.maxActionsPerRule}
            >
              <Plus className="h-3.5 w-3.5" /> {t("events.ruleAddAction")}
            </Button>
          </div>
          {actions.map((action, idx) => (
            <div key={action.id} className="space-y-3 rounded-lg border border-border bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <Select
                  value={action.type}
                  aria-label={t("events.actionTypeLabel", { n: idx + 1 })}
                  className="h-9 max-w-xs text-sm"
                  onChange={(e) => updateAction(idx, defaultAction(e.target.value as EventActionType))}
                >
                  {EVENT_ACTION_TYPES.map((at) => (
                    <option key={at} value={at}>
                      {t(actionTypeKey(at))}
                    </option>
                  ))}
                </Select>
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="icon" disabled={idx === 0} onClick={() => moveAction(idx, -1)} aria-label={t("events.ruleMoveUp")}>
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="icon" disabled={idx === actions.length - 1} onClick={() => moveAction(idx, 1)} aria-label={t("events.ruleMoveDown")}>
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={actions.length <= 1}
                    onClick={() => setActions((prev) => prev.filter((_, i) => i !== idx))}
                    aria-label={t("events.ruleRemove")}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>

              {action.type === "create_task" && (
                <div className="space-y-2.5">
                  <div>
                    <Label>{t("events.actionTitle")}</Label>
                    <Input value={action.title} onChange={(e) => updateAction(idx, { ...action, title: e.target.value })} />
                  </div>
                  <div>
                    <Label>{t("events.actionDescription")}</Label>
                    <Textarea rows={2} value={action.description ?? ""} onChange={(e) => updateAction(idx, { ...action, description: e.target.value })} />
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <div>
                      <Label>{t("events.actionPriority")}</Label>
                      <Select value={action.priority ?? "medium"} onChange={(e) => updateAction(idx, { ...action, priority: e.target.value as TaskPriority })}>
                        {TASK_PRIORITIES.map((p) => (
                          <option key={p} value={p}>
                            {p}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div>
                      <Label>{t("events.actionDuePreset")}</Label>
                      <Select value={action.due_preset ?? "none"} onChange={(e) => updateAction(idx, { ...action, due_preset: e.target.value as EventDuePreset })}>
                        {EVENT_DUE_PRESETS.map((dp) => (
                          <option key={dp} value={dp}>
                            {t(duePresetKey(dp))}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div>
                      <Label>{t("events.actionProject")}</Label>
                      <Select value={action.project_id ?? ""} onChange={(e) => updateAction(idx, { ...action, project_id: e.target.value || null })}>
                        <option value="">{t("events.actionNoProject")}</option>
                        {(projects.data ?? []).map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </Select>
                    </div>
                  </div>
                </div>
              )}

              {action.type === "create_note" && (
                <div className="space-y-2.5">
                  <div>
                    <Label>{t("events.actionTitle")}</Label>
                    <Input value={action.title} onChange={(e) => updateAction(idx, { ...action, title: e.target.value })} />
                  </div>
                  <div>
                    <Label>{t("events.actionContent")}</Label>
                    <Textarea rows={3} value={action.content ?? ""} onChange={(e) => updateAction(idx, { ...action, content: e.target.value })} />
                  </div>
                  <div>
                    <Label>{t("events.actionProject")}</Label>
                    <Select value={action.project_id ?? ""} onChange={(e) => updateAction(idx, { ...action, project_id: e.target.value || null })}>
                      <option value="">{t("events.actionNoProject")}</option>
                      {(projects.data ?? []).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>
              )}

              {action.type === "send_notification" && (
                <div className="space-y-2.5">
                  <div>
                    <Label>{t("events.actionTitle")}</Label>
                    <Input value={action.title} onChange={(e) => updateAction(idx, { ...action, title: e.target.value })} />
                  </div>
                  <div>
                    <Label>{t("events.actionMessage")}</Label>
                    <Textarea rows={2} value={action.message} onChange={(e) => updateAction(idx, { ...action, message: e.target.value })} />
                  </div>
                  <div>
                    <Label>{t("events.actionDestination")}</Label>
                    <Select value={action.destination ?? "/events"} onChange={(e) => updateAction(idx, { ...action, destination: e.target.value })}>
                      {EVENT_NOTIFICATION_PATHS.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>
              )}

              {action.type === "propose_memory" && (
                <div className="space-y-2.5">
                  <div>
                    <Label>{t("events.actionMemoryContent")}</Label>
                    <Textarea rows={2} value={action.content} onChange={(e) => updateAction(idx, { ...action, content: e.target.value })} />
                  </div>
                  <div>
                    <Label>{t("events.actionMemoryCategory")}</Label>
                    <Select value={action.category ?? "other"} onChange={(e) => updateAction(idx, { ...action, category: e.target.value as MemoryCategory })}>
                      {MEMORY_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>
              )}

              {action.type === "record_activity" && (
                <div>
                  <Label>{t("events.actionActivitySummary")}</Label>
                  <Input value={action.summary ?? ""} onChange={(e) => updateAction(idx, { ...action, summary: e.target.value })} />
                </div>
              )}

              {action.type === "ignore_event" && (
                <div>
                  <Label>{t("events.actionIgnoreReason")}</Label>
                  <Input value={action.reason ?? ""} onChange={(e) => updateAction(idx, { ...action, reason: e.target.value })} />
                </div>
              )}
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-subtle px-3 py-2.5">
          <span className="text-sm font-medium">{t("events.ruleAiToggle")}</span>
          <Switch checked={aiEnabled} onChange={setAiEnabled} label={t("events.ruleAiToggle")} />
        </div>

        {/* Safe Rule Preview Panel */}
        {showPreview && (
          <div className="space-y-3 rounded-lg border border-accent/30 bg-accent-soft/30 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-fg">{t("events.rulePreview")}</p>
                <p className="text-xs text-fg-muted">{t("events.rulePreviewSafeHint")}</p>
              </div>
              <Button size="sm" variant="outline" onClick={handlePreview} loading={runPreview.isPending}>
                {t("events.rulePreviewRun")}
              </Button>
            </div>
            <div>
              <Label htmlFor="rule-sample-json">{t("events.ruleSampleJson")}</Label>
              <Textarea id="rule-sample-json" rows={5} className="font-mono text-xs" value={sampleJson} onChange={(e) => setSampleJson(e.target.value)} />
            </div>
            {previewError && <p className="text-xs text-danger">{previewError}</p>}
            {previewResult && (
              <div data-testid="rule-preview-result" className="space-y-2 rounded-lg border border-border bg-surface p-3 text-xs">
                <div className="flex items-center gap-2">
                  <Badge tone={previewResult.matched ? "success" : "warning"}>
                    {previewResult.matched ? t("events.rulePreviewMatched") : t("events.rulePreviewNotMatched")}
                  </Badge>
                  <span className="text-fg-muted">{previewResult.reason}</span>
                </div>
                {previewResult.actions.map((a) => (
                  <div key={a.action_id} className="rounded border border-border bg-subtle p-2">
                    <div className="flex items-center gap-2 font-medium">
                      <span>{t(actionTypeKey(a.type))}</span>
                      {!a.valid && <Badge tone="danger">{a.error ?? t("events.rulePreviewActionInvalid")}</Badge>}
                    </div>
                    <pre className="mt-1 overflow-auto font-mono text-[11px] text-fg-muted">{JSON.stringify(a.rendered, null, 2)}</pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
