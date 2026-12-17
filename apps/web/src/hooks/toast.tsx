import { createContext, type ReactNode, useCallback, useContext, useState } from "react";
import { CheckCircle2, AlertCircle, X } from "lucide-react";
import { cn } from "../lib/utils";
import { i18nNow, useI18n } from "../lib/i18n";
import { translateApiError } from "../lib/i18n/errors";

interface ToastAction {
  label: string;
  onClick: () => void;
}

interface ToastOptions {
  tone?: "success" | "error";
  action?: ToastAction;
  duration?: number;
}

interface Toast {
  id: number;
  message: string;
  tone: "success" | "error";
  action?: ToastAction;
}

export type PushToast = (message: string, toneOrOptions?: Toast["tone"] | ToastOptions) => void;

const ToastContext = createContext<PushToast>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const i18n = useI18n();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismiss = useCallback((id: number) => setToasts((x) => x.filter((y) => y.id !== id)), []);
  const push = useCallback<PushToast>((message, toneOrOptions = "success") => {
    const opts: ToastOptions = typeof toneOrOptions === "string" ? { tone: toneOrOptions } : toneOrOptions;
    const tone = opts.tone ?? "success";
    const id = Date.now() + Math.random();
    const duration = opts.duration ?? (tone === "error" ? 6000 : opts.action ? 5000 : 3000);
    setToasts((t) => [...t.slice(-3), { id, message, tone, action: opts.action }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), duration);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-20 z-50 flex flex-col items-center gap-2 px-4 md:bottom-6">
        {toasts.map((t) => (
          <div
            key={t.id}
            role="status"
            className={cn(
              "pointer-events-auto flex max-w-md items-center gap-2.5 rounded-lg border bg-surface px-4 py-2.5 text-sm shadow-lg animate-slide-up",
              t.tone === "error" ? "border-danger/30 text-danger" : "border-border text-fg",
            )}
          >
            {t.tone === "error" ? <AlertCircle className="h-4 w-4 shrink-0" /> : <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />}
            <span>{t.message}</span>
            {t.action && (
              <button
                type="button"
                className="ml-1 cursor-pointer rounded px-1.5 py-0.5 text-xs font-semibold text-accent transition-colors hover:bg-accent-soft"
                onClick={() => {
                  t.action!.onClick();
                  dismiss(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
            <button type="button" className="ml-1 cursor-pointer text-fg-subtle hover:text-fg" onClick={() => dismiss(t.id)} aria-label={i18n.t("common.dismiss")}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

/** The translated error message (if a stable code is present), else the error's own message or `fallback`. */
export function errorMessage(error: unknown, fallback: string): string {
  return translateApiError(error, i18nNow(), fallback);
}
