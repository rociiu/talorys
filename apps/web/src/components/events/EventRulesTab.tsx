import { RuleEditorDialog } from "./RuleEditorDialog";
import { useState } from "react";
import {
  type EventRule,
  type EventRuleTemplate,
} from "@talorys/shared";
import { Copy, Pencil, Plus, Sparkles, Trash2, Workflow } from "lucide-react";
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorNotice, Spinner, Switch } from "../ui";
import {
  keys,
  useApiMutation,
  useEventRules,
  useEventSources,
  useEventTemplates,
} from "../../hooks/queries";
import { api } from "../../lib/api";
import { relativeTime } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { actionTypeKey } from "./EventLabels";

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
