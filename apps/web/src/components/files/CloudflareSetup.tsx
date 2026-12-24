import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import type { FileCapability } from "@talorys/shared";
import { fileKeys } from "../../hooks/files";
import { api, ApiError } from "../../lib/api";
import { type PlainMessageKey, useI18n } from "../../lib/i18n";
import { Button, CopyCode, Input, Spinner } from "../ui";

type Target = { shared?: { origin: string } | null; account: string | null; worker: string; bucket: string; redirect: string };
const settings = "/settings?tab=Integrations";

function problem(error: unknown): PlainMessageKey {
  const kind = error instanceof ApiError ? (error.details as { kind?: string } | undefined)?.kind : null;
  switch (kind) {
    case "expired": return "files.oauthExpired";
    case "access": return "files.oauthAccess";
    case "collision": return "files.oauthCollision";
    case "changed": return "files.oauthChanged";
    case "busy": return "files.oauthBusy";
    default: return "files.oauthFailed";
  }
}

export function CloudflareSetup({ fallback }: { fallback: React.ReactNode }) {
  const { t } = useI18n();
  const setup = useQuery({
    queryKey: ["files", "setup"],
    queryFn: () => api<{ target: Target | null }>("/files/setup"),
    retry: false,
  });
  const [client, setClient] = useState("");
  const [account, setAccount] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PlainMessageKey>();
  // A blocked relay or Back from the consent page can restore the loading state from BFCache.
  useEffect(() => {
    const reset = () => setBusy(false);
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);
  const target = setup.data?.target;
  if (setup.isLoading) return <Spinner />;
  if (setup.isError) return (
    <div className="space-y-2">
      <p role="alert">{t("files.oauthFailed")}</p>
      <Button size="sm" loading={setup.isFetching} onClick={() => void setup.refetch()}>{t("common.retry")}</Button>
      {fallback}
    </div>
  );
  if (!target) return <>{fallback}</>;

  async function authorize(shared = false) {
    if (busy || (!shared && !accepted) || !target) return;
    setBusy(true);
    setError(undefined);
    try {
      const { url } = await api<{ url: string }>("/files/setup/start", {
        method: "POST",
        body: shared ? { shared: true, accept_billing: true } : { client_id: client.trim(), ...(!target.account && { account_id: account.trim() }), accept_billing: true },
      });
      const destination = new URL(url);
      if (shared) {
        if (destination.protocol !== "https:" || destination.origin !== target.shared?.origin ||
          destination.pathname !== "/" || destination.search || destination.username || destination.password) throw new Error();
        // Override the site's same-origin referrer policy only for this navigation.
        // The relay accepts the browser's origin, never a supplied return URL.
        const link = document.createElement("a");
        link.href = destination.href;
        link.referrerPolicy = "origin";
        link.click();
        return;
      }
      if (destination.origin !== "https://dash.cloudflare.com" || destination.pathname !== "/oauth2/auth") throw new Error();
      window.location.assign(destination.href);
    } catch (err) {
      setError(problem(err));
      setBusy(false);
    }
  }

  const manual = (
    <div className="space-y-3">
      <p>{t("files.oauthIntro")}</p>
      <a href="https://dash.cloudflare.com/?to=/:account/oauth-clients" target="_blank" rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-sm font-medium text-accent hover:underline">
        {t("files.oauthClients")} <ExternalLink className="h-3 w-3" />
      </a>
      <div className="rounded-lg border border-border bg-subtle p-3 text-xs leading-5">
        <p>{t("files.oauthRegistration")}</p>
        <p className="mt-2 font-medium text-fg">{t("files.oauthRedirect")}</p>
        <CopyCode className="[&_code]:whitespace-normal [&_code]:break-all">{target.redirect}</CopyCode>
        <p className="mt-2">{t("files.oauthPermissions")}</p>
        <p className="font-mono">workers-scripts.write<br />workers-r2.write</p>
      </div>
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void authorize(); }}>
        {!target.account && (
          <label className="block">{t("files.oauthAccount")}
            <Input required autoComplete="off" value={account} pattern="[a-f0-9]{32}" onChange={(e) => setAccount(e.target.value)} />
          </label>
        )}
        <label className="block">{t("files.oauthClient")}
          <Input required autoComplete="off" maxLength={128} pattern="[a-zA-Z0-9._\-]+" value={client} onChange={(e) => setClient(e.target.value)} />
        </label>
        <p className="break-words text-xs leading-5">{t("files.oauthTarget", { bucket: target.bucket, worker: target.worker })}</p>
        <label className="flex items-start gap-2 text-sm leading-5">
          <input type="checkbox" required checked={accepted} onChange={(e) => setAccepted(e.target.checked)} className="mt-1 shrink-0" />
          {t("files.oauthConsent")}
        </label>
        <Button type="submit" size="sm" loading={busy} disabled={!accepted || !client.trim()}>{t("files.oauthAuthorize")}</Button>
      </form>
    </div>
  );
  return (
    <div className="space-y-3">
      {target.shared ? (
        <>
          <p className="break-words">{t("files.oauthTarget", { bucket: target.bucket, worker: target.worker })}</p>
          <p className="break-words text-xs leading-5">{t("files.oauthShared", { origin: target.shared.origin })}</p>
          <p className="text-xs leading-5">{t("files.oauthBilling")}</p>
          <Button type="button" size="sm" loading={busy} onClick={() => void authorize(true)}>
            {t("files.oauthAuthorize")}
          </Button>
        </>
      ) : fallback}
      {error && <p role="alert" className="text-xs text-danger">{t(error)}</p>}
      <details className="space-y-2">
        <summary className="cursor-pointer font-medium text-accent">{t("files.oauthManual")}</summary>
        {target.shared && fallback}
        {manual}
      </details>
    </div>
  );
}

// Cloudflare returns to the same tab. POST only after the owner's session is loaded.
// The code is never put in browser storage, the query cache, or a navigation URL.
export function CloudflareCallback() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [message, setMessage] = useState<PlainMessageKey>("files.oauthBusy");
  const [stopped, setStopped] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const exchange = useRef<Promise<{ status: string }> | null>(null);
  useEffect(() => {
    if (!exchange.current) {
      const params = new URLSearchParams(location.hash.slice(1) || location.search);
      history.replaceState(history.state, "", settings);
      const state = params.get("state");
      const code = params.get("code");
      exchange.current = state ? api<{ status: string }>("/files/setup/finish", {
        method: "POST", body: { state, ...(code && !params.has("error") ? { code } : {}) },
      }) : Promise.reject(new ApiError(400, "VALIDATION_ERROR", "", { kind: "expired" }));
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function complete() {
      try {
        const response = await exchange.current!;
        if (response.status === "cancelled") return "files.oauthCancelled";
      } catch (error) {
        // A successful self-update can disconnect the request while the Worker restarts.
        if (error instanceof ApiError && error.status < 500) return problem(error);
      }
      for (let i = 0; i < 20 && !signal.aborted; i++) {
        const cap = await api<FileCapability>("/files/capability", { signal }).catch(() => null);
        if (cap?.configured && !signal.aborted) {
          const health = await api<{ ok: boolean }>("/files/health-check", { method: "POST", body: {}, signal }).catch(() => null);
          if (!health?.ok) return "files.healthFailed";
          if (signal.aborted) return;
          await qc.invalidateQueries({ queryKey: fileKeys.all });
          if (!signal.aborted) navigate(settings, { replace: true });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      return "files.oauthFailed";
    }
    void complete().then((result) => {
      if (!signal.aborted && result) {
        setStopped(true);
        setMessage(result);
      }
    });
    return () => controller.abort();
  }, [navigate, qc, attempt]);
  return (
    <section className="mx-auto max-w-lg space-y-4 px-5 py-12">
      <h1 className="text-xl font-semibold">{t("files.enableFiles")}</h1>
      <p role="status" className="flex items-center gap-2 text-sm">{!stopped && <Spinner />}{t(message)}</p>
      {stopped && message === "files.healthFailed" && (
        <div>
          <Button size="sm" onClick={() => {
            setStopped(false);
            setMessage("files.oauthBusy");
            setAttempt((value) => value + 1);
          }}>{t("files.checkStorageHealth")}</Button>
        </div>
      )}
      <Link className="text-sm font-medium text-accent" to={settings} replace>{t("files.openSettings")}</Link>
    </section>
  );
}
