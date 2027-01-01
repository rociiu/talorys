import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PushDevice, PushStatus } from "@talorys/shared";
import { Send, Trash2 } from "lucide-react";
import { Badge, Button, Card, ErrorNotice, Spinner, Switch } from "./ui";
import { useApiMutation } from "../hooks/queries";
import { api } from "../lib/api";
import {
  confirmPushRegistration,
  disablePush,
  enablePush,
  forgetPushDevice,
  pushBlocker,
  PushRegistrationError,
} from "../lib/push";
import { relativeTime } from "../lib/utils";
import { type PlainMessageKey, useI18n } from "../lib/i18n";

const KEY = ["push"] as const;

const BLOCKER_KEY: Record<"ios-not-installed" | "unsupported" | "denied", PlainMessageKey> = {
  "ios-not-installed": "push.blockerIos",
  unsupported: "push.blockerUnsupported",
  denied: "push.blockerDenied",
};

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        {hint && <p className="mt-0.5 text-xs leading-5 text-fg-subtle">{hint}</p>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** Settings card for Web Push: this device's switch, the device list and a test send. */
export function PushNotificationsCard() {
  const { t } = useI18n();
  const status = useQuery({ queryKey: KEY, queryFn: () => api<PushStatus>("/push") });
  const s = status.data;
  return (
    <section className="space-y-2">
      <h2 className="px-1 text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("push.heading")}</h2>
      <Card>
        <div className="divide-y divide-border">
          {status.error ? (
            <div className="px-5 py-4"><ErrorNotice error={status.error} onRetry={() => void status.refetch()} /></div>
          ) : !s ? null : !s.available ? (
            <Row label={t("push.heading")} hint={t("push.unavailableHint")}>
              <Badge>{t("push.unavailableBadge")}</Badge>
            </Row>
          ) : (
            <PushControls status={s} />
          )}
        </div>
      </Card>
    </section>
  );
}

function DiagnosticDetails({ error }: { error: PushRegistrationError }) {
  const { t } = useI18n();
  const d = error.diagnostics;
  const entries = [
    [t("push.diagStage"), d.stage],
    [t("push.diagBrowserError"), d.exceptionName ? `${d.exceptionName}: ${d.exceptionMessage}` : t("common.none")],
    [t("push.diagPermission"), d.permission],
    [t("push.diagServiceWorker"), d.serviceWorkerActive ? t("common.yes") : t("common.no")],
    [t("push.diagExistingSub"), d.existingSubscription ? t("common.yes") : t("common.no")],
    [t("push.diagBackendAttempted"), d.backendAttempted ? t("common.yes") : t("common.no")],
  ];
  return (
    <details className="mt-2 text-xs text-fg-subtle">
      <summary className="cursor-pointer">{t("push.diagTitle")}</summary>
      <dl className="mt-2 space-y-1">
        {entries.map(([label, value]) => (
          <div key={label} className="flex gap-2">
            <dt className="font-medium">{label}:</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

type ToggleVariables = { on: boolean; publicKey: string };
type ToggleResult = { on: boolean; status: PushStatus; device?: PushDevice };
type FailureAction = "check" | "enable" | "disable";
type PushFailure = { error: unknown; action: FailureAction };
let retainedFailure: PushFailure | null = null;
const failureListeners = new Set<() => void>();

function storeFailure(next: PushFailure | null) {
  retainedFailure = next;
  for (const listener of failureListeners) listener();
}

function usePushMutations(publicKey: string) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const setStatus = useCallback((s: PushStatus) => qc.setQueryData(KEY, s), [qc]);
  const [browserSubscription, setBrowserSubscription] = useState<boolean | null>(null);
  const [confirmedDeviceId, setConfirmedDeviceId] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const [failure, setFailureState] = useState<PushFailure | null>(retainedFailure);
  const generation = useRef(0);

  const reconcile = useCallback(async ({ newAttempt = false, reportFailure = true } = {}) => {
    const ownGeneration = ++generation.current;
    if (newAttempt) storeFailure(null);
    setChecking(true);
    try {
      const result = await confirmPushRegistration(publicKey);
      if (generation.current !== ownGeneration) return;
      setBrowserSubscription(!!result.subscription);
      setConfirmedDeviceId(result.device?.id ?? null);
      if (result.status) setStatus(result.status);
    } catch (error) {
      if (generation.current !== ownGeneration) return;
      if (reportFailure) {
        const checkError = new Error(t("push.confirmError", { detail: error instanceof Error ? error.message : t("push.unknownError") }), { cause: error });
        storeFailure({ error: checkError, action: "check" });
      }
      setBrowserSubscription(null);
      setConfirmedDeviceId(null);
    } finally {
      if (generation.current === ownGeneration) setChecking(false);
    }
  }, [publicKey, setStatus, t]);

  useEffect(() => {
    const listener = () => setFailureState(retainedFailure);
    failureListeners.add(listener);
    void reconcile();
    return () => {
      failureListeners.delete(listener);
      generation.current++;
    };
  }, [reconcile]);

  const toggle = useApiMutation<ToggleVariables, ToggleResult>(
    async (v) => {
      generation.current++;
      setChecking(false);
      storeFailure(null);
      try {
        if (v.on) {
          const result = await enablePush(v.publicKey);
          return { on: true, ...result };
        }
        return { on: false, status: await disablePush() };
      } catch (error) {
        if (v.on && error instanceof PushRegistrationError && error.diagnostics.stage === "backend") setBrowserSubscription(true);
        storeFailure({ error, action: v.on ? "enable" : "disable" });
        if (!v.on) void reconcile({ reportFailure: false });
        throw error;
      }
    },
    {
      success: (result) => (result.on ? t("push.turnedOn") : t("push.turnedOff")),
      onSuccess: (result) => {
        setStatus(result.status);
        setBrowserSubscription(result.on);
        setConfirmedDeviceId(result.on ? result.device!.id : null);
        if (!result.on) forgetPushDevice();
      },
    },
  );
  const remove = useApiMutation((id: string) => api<PushStatus>(`/push/subscriptions/${id}`, { method: "DELETE" }), {
    success: t("push.deviceRemoved"),
    onSuccess: (next, id) => {
      setStatus(next);
      if (id === confirmedDeviceId) {
        setConfirmedDeviceId(null);
        forgetPushDevice();
      }
    },
  });
  const test = useApiMutation(() => api<{ result: { sent: number; gone: number; failed: number }; status: PushStatus }>("/push/test", { method: "POST" }), {
    success: (r) => (r.result.sent > 0 ? t("push.testSent", { count: r.result.sent }) : t("push.testNoneReached")),
    onSuccess: (r) => {
      setStatus(r.status);
      if (confirmedDeviceId && !r.status.devices.some((device) => device.id === confirmedDeviceId)) {
        setConfirmedDeviceId(null);
        forgetPushDevice();
      }
    },
  });
  return {
    browserSubscription,
    checking,
    confirmedDeviceId,
    failure,
    dismissFailure: () => storeFailure(null),
    reconcile,
    toggle,
    remove,
    test,
  };
}

const OPERATION_KEY: Record<"checking" | "disabled" | "enabling" | "enabled" | "disabling" | "failed", PlainMessageKey> = {
  checking: "push.stateChecking",
  disabled: "push.stateOff",
  enabling: "push.stateEnabling",
  enabled: "push.stateOn",
  disabling: "push.stateDisabling",
  failed: "push.stateFailed",
};

function PushControls({ status: s }: { status: PushStatus }) {
  const i18n = useI18n();
  const { t } = i18n;
  const { browserSubscription, checking, confirmedDeviceId, failure, dismissFailure, reconcile, toggle, remove, test } = usePushMutations(s.public_key!);
  const blocker = pushBlocker();
  const registered = !!confirmedDeviceId && s.devices.some((d) => d.id === confirmedDeviceId);
  const enabled = browserSubscription === true && registered;
  const busy = checking || toggle.isPending;
  const operation = toggle.isPending ? (toggle.variables.on ? "enabling" : "disabling")
    : failure ? "failed" : checking ? "checking" : enabled ? "enabled" : "disabled";
  const start = (on: boolean) => {
    if (!busy) toggle.mutate({ on, publicKey: s.public_key! });
  };
  return (
    <>
      <Row label={t("push.thisDevice")} hint={blocker ? t(BLOCKER_KEY[blocker]) : t("push.thisDeviceHint")}>
        <div className="flex items-center gap-2">
          {(operation === "checking" || operation === "enabling" || operation === "disabling") && <Spinner className="h-4 w-4" />}
          <Badge tone={operation === "enabled" ? "success" : operation === "failed" ? "danger" : "neutral"}>{t(OPERATION_KEY[operation])}</Badge>
          <Switch
            checked={enabled && !blocker}
            onChange={start}
            label={t("push.switchLabel")}
            disabled={!!blocker || browserSubscription === null || busy}
          />
          <span className="sr-only" role="status" aria-live="polite">{t(OPERATION_KEY[operation])}</span>
        </div>
      </Row>
      {failure && (
        <div className="px-5 py-4">
          <ErrorNotice
            error={failure.error}
            onRetry={() => {
              if (busy) return;
              if (failure.action === "check") void reconcile({ newAttempt: true });
              else start(failure.action === "enable");
            }}
            onDismiss={dismissFailure}
          />
          {failure.error instanceof PushRegistrationError && <DiagnosticDetails error={failure.error} />}
        </div>
      )}
      {s.devices.map((d) => (
        <Row
          key={d.id}
          label={d.label}
          hint={`${t("push.deviceMeta", { service: d.service, when: relativeTime(d.created_at, i18n) })}${d.failures ? ` · ${t("push.deviceFailures", { count: d.failures })}` : ""}`}
        >
          <div className="flex items-center gap-2">
            {d.id === confirmedDeviceId && <Badge tone="accent">{t("push.thisDevice")}</Badge>}
            <Button variant="ghost" aria-label={t("push.removeDevice", { label: d.label })} onClick={() => remove.mutate(d.id)} disabled={remove.isPending}>
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        </Row>
      ))}
      <Row label={t("push.sendTestHeading")} hint={t("push.devicesRegistered", { count: s.devices.length, max: s.max_devices })}>
        <Button variant="outline" onClick={() => test.mutate(undefined)} disabled={s.devices.length === 0 || test.isPending}>
          <Send className="h-4 w-4" /> {t("push.sendTestButton")}
        </Button>
      </Row>
    </>
  );
}
