import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { GITHUB_URL, type Settings, type WebSearchPolicy, type WebSearchSettings } from "@talorys/shared";
import { Card, ErrorNotice, Select } from "./ui";
import { keys, useApiMutation, useWebSearchStatus } from "../hooks/queries";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";

const DOCS_URL = `${GITHUB_URL}/blob/main/docs/web-search.md`;

function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <div className="text-sm font-medium">{label}</div>
        {hint && <div className="mt-0.5 text-xs leading-5 text-fg-subtle">{hint}</div>}
      </div>
      {children && <div className="shrink-0 sm:w-64">{children}</div>}
    </div>
  );
}

/** Settings → Integrations: the built-in web search, off until the owner picks a provider with a key. */
export function WebSearchCard({ settings }: { settings: Settings }) {
  const { t, rich } = useI18n();
  const qc = useQueryClient();
  const status = useWebSearchStatus();
  const save = useApiMutation(
    (webSearch: Partial<WebSearchSettings>) => api<{ settings: Settings }>("/settings", { method: "PATCH", body: { webSearch } }),
    { success: t("settings.saved"), onSuccess: (r) => qc.setQueryData(keys.settings, r.settings) },
  );
  const ws = settings.webSearch;
  const providers = status.data?.providers ?? [];
  const missing = providers.filter((p) => !p.configured);
  const keyless = providers.find((p) => p.keyless && p.id === ws.provider);

  return (
    <section className="space-y-2">
      <h2 className="px-1 text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("webSearch.heading")}</h2>
      <Card>
        <div className="divide-y divide-border">
          {status.error ? (
            <div className="px-5 py-4">
              <ErrorNotice error={status.error} onRetry={() => void status.refetch()} />
            </div>
          ) : (
            <>
              <Row
                label={t("webSearch.providerLabel")}
                hint={rich("webSearch.providerHint", {
                  link: (
                    <a href={DOCS_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-fg">
                      {t("webSearch.howItWorks")}
                    </a>
                  ),
                })}
              >
                <Select
                  aria-label={t("webSearch.providerSelectLabel")}
                  value={ws.provider}
                  disabled={save.isPending || !status.data}
                  onChange={(e) => save.mutate({ provider: e.target.value as WebSearchSettings["provider"] })}
                >
                  <option value="off">{t("webSearch.off")}</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id} disabled={!p.configured && ws.provider !== p.id}>
                      {p.configured ? (p.keyless ? t("webSearch.noKeyNeeded", { name: p.name }) : p.name) : t("webSearch.noApiKey", { name: p.name })}
                    </option>
                  ))}
                </Select>
              </Row>
              {ws.provider !== "off" && (
                <Row label={t("webSearch.beforeEachLabel")} hint={t("webSearch.beforeEachHint")}>
                  <div className="space-y-2">
                    <Select
                      aria-label={t("webSearch.beforeEachSelectLabel")}
                      value={ws.policy}
                      disabled={save.isPending}
                      onChange={(e) => save.mutate({ policy: e.target.value as WebSearchPolicy })}
                    >
                      <option value="approve">{t("webSearch.policyApprove")}</option>
                      <option value="auto">{t("webSearch.policyAuto")}</option>
                    </Select>
                    {ws.policy === "auto" && <p className="text-xs leading-5 text-warning">{t("webSearch.autoWarning")}</p>}
                  </div>
                </Row>
              )}
              {keyless && (
                <Row
                  label={t("webSearch.optionalKeyLabel", { name: keyless.name })}
                  hint={
                    <>
                      {rich("webSearch.optionalKeyHint", {
                        name: keyless.name,
                        command: <code className="rounded bg-subtle px-1 font-mono">npx wrangler secret put {keyless.secret}</code>,
                      })}
                      {keyless.id === "keenable" && <> {t("webSearch.keenableNote")}</>}
                    </>
                  }
                />
              )}
              {missing.length > 0 && (
                <Row
                  label={t("webSearch.addingApiKey")}
                  hint={rich("webSearch.addingApiKeyHint", {
                    commands: (
                      <>
                        {missing.map((p, i) => (
                          <span key={p.id}>
                            {i > 0 && t("webSearch.or")}
                            <code className="rounded bg-subtle px-1 font-mono">npx wrangler secret put {p.secret}</code>
                          </span>
                        ))}
                      </>
                    ),
                  })}
                />
              )}
            </>
          )}
        </div>
      </Card>
    </section>
  );
}
