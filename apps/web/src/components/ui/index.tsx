import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Check, ChevronDown, Copy, Loader2, X } from "lucide-react";
import { cn, copyText } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { translateApiError } from "../../lib/i18n/errors";

// Small shadcn-style primitives, styled with the Talorys tokens.

type Variant = "primary" | "secondary" | "ghost" | "danger" | "outline";
type Size = "sm" | "md" | "icon";

const variants: Record<Variant, string> = {
  primary: "bg-accent text-accent-fg hover:opacity-90 shadow-sm disabled:bg-muted disabled:text-fg-subtle disabled:opacity-100 disabled:shadow-none",
  secondary: "bg-muted text-fg hover:bg-border",
  ghost: "text-fg-muted hover:bg-muted hover:text-fg",
  outline: "border border-border bg-surface text-fg hover:bg-subtle",
  danger: "bg-danger text-white hover:opacity-90",
};
const sizes: Record<Size, string> = {
  sm: "h-8 px-3 text-sm gap-1.5",
  md: "h-10 px-4 text-sm gap-2",
  icon: "h-9 w-9 justify-center",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "primary", size = "md", loading, className, children, disabled, type = "button", ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center rounded-lg font-medium transition-colors disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
    >
      {loading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
});

const field =
  "w-full rounded-lg border border-border bg-surface px-3 text-[15px] text-fg placeholder:text-fg-subtle transition-colors focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 disabled:opacity-60";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...props }, ref) {
  return <input ref={ref} className={cn(field, "h-10", className)} {...props} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...props },
  ref,
) {
  return <textarea ref={ref} className={cn(field, "py-2 leading-6", className)} {...props} />;
});

const WRAPPER_TOKEN_RE = /^(?:(?:sm|md|lg|xl|2xl):)?(?:w-|min-w-|max-w-|flex-|grow$|shrink)/;

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...props },
  ref,
) {
  const tokens = (className ?? "").split(/\s+/).filter(Boolean);
  const wrapperTokens: string[] = [];
  const selectTokens: string[] = [];
  for (const token of tokens) {
    if (WRAPPER_TOKEN_RE.test(token)) wrapperTokens.push(token);
    else selectTokens.push(token);
  }
  const hasBaseWidth = wrapperTokens.some((token) => /^w-/.test(token));
  const autoWidth = wrapperTokens.includes("w-auto");
  return (
    <div className={cn("relative", autoWidth ? "inline-flex" : hasBaseWidth ? undefined : "w-full", ...wrapperTokens)}>
      <select
        ref={ref}
        className={cn(field, autoWidth ? "w-auto" : "w-full", "h-10 cursor-pointer appearance-none pr-8", ...selectTokens)}
        {...props}
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" aria-hidden />
    </div>
  );
});

export function Label({ children, htmlFor, hint }: { children: ReactNode; htmlFor?: string; hint?: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-medium text-fg">
      {children}
      {hint && <span className="mt-0.5 block text-xs font-normal text-fg-subtle">{hint}</span>}
    </label>
  );
}

export function Badge({ children, tone = "neutral", className }: { children: ReactNode; tone?: "neutral" | "accent" | "danger" | "warning" | "success"; className?: string }) {
  const tones = {
    neutral: "bg-muted text-fg-muted",
    accent: "bg-accent-soft text-accent",
    danger: "bg-danger-soft text-danger",
    warning: "bg-warning/15 text-warning",
    success: "bg-success/15 text-success",
  };
  return <span className={cn("inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium", tones[tone], className)}>{children}</span>;
}

export function Spinner({ className }: { className?: string }) {
  const { t } = useI18n();
  return <Loader2 className={cn("h-5 w-5 animate-spin text-fg-subtle", className)} aria-label={t("common.loading")} />;
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-16 text-center animate-fade-in">
      {icon && <div className="mb-4 text-fg-subtle">{icon}</div>}
      <h3 className="text-base font-semibold text-fg">{title}</h3>
      {children && <p className="mt-1.5 max-w-sm text-sm leading-6 text-fg-muted">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 pb-6">
      <div className="min-w-0 flex-1 basis-64 max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight text-fg">{title}</h1>
        {description && <p className="mt-1 text-sm leading-6 text-fg-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export function ErrorNotice({ error, onRetry, onDismiss }: { error: unknown; onRetry?: () => void; onDismiss?: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const message = translateApiError(error, i18n, t("common.somethingWentWrong"));
  return (
    <div role="alert" className="flex items-start justify-between gap-3 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
      <span>{message}</span>
      {(onRetry || onDismiss) && (
        <div className="flex shrink-0 items-center gap-3">
          {onRetry && (
            <button type="button" className="font-medium underline underline-offset-2" onClick={onRetry}>
              {t("common.retry")}
            </button>
          )}
          {onDismiss && (
            <button type="button" className="rounded p-0.5 hover:bg-danger/10" onClick={onDismiss} aria-label={t("common.dismissError")}>
              <X className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Accessible modal dialog built on the native <dialog> element. */
export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      el.showModal();
    }
    if (!open && el.open) {
      el.close();
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target?.isConnected) requestAnimationFrame(() => target.focus());
    }
  }, [open]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Native dialog Escape triggers onCancel.
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      // Only user-initiated closes; the effect's own el.close() (open → false) must not re-trigger onClose.
      onClose={() => {
        if (open && !ref.current?.open) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className={cn(
        "fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-hidden rounded-xl border border-border bg-surface p-0 text-fg shadow-2xl backdrop:bg-black/40 backdrop:backdrop-blur-[2px]",
        wide ? "max-w-2xl" : "max-w-md",
      )}
    >
      {open && (
        <div className="flex max-h-[calc(100dvh-2rem)] flex-col animate-slide-up">
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5 sm:py-4">
            <h2 id={titleId} className="min-w-0 flex-1 break-words text-base font-semibold">{title}</h2>
            <button type="button" onClick={onClose} className="shrink-0 cursor-pointer rounded-md p-1 text-fg-subtle hover:bg-muted hover:text-fg" aria-label={t("common.close")}>
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
          {footer && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3 sm:px-5">{footer}</div>}
        </div>
      )}
    </dialog>
  );
}

/** Accessible slide-over drawer or bottom sheet built on the native <dialog> element. */
export function Drawer({
  open,
  onClose,
  title,
  side = "right",
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  side?: "left" | "right" | "bottom";
  children: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      el.showModal();
    }
    if (!open && el.open) {
      el.close();
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target?.isConnected) requestAnimationFrame(() => target.focus());
    }
  }, [open]);
  const position =
    side === "right"
      ? "fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-full max-w-md overflow-hidden rounded-none border-l pb-[env(safe-area-inset-bottom)] sm:rounded-l-2xl"
      : side === "left"
        ? "fixed inset-y-0 left-0 right-auto m-0 h-dvh max-h-dvh w-[86vw] max-w-sm overflow-hidden rounded-none border-r pb-[env(safe-area-inset-bottom)] sm:rounded-r-2xl"
        : "fixed inset-x-0 bottom-0 top-auto m-0 max-h-[85dvh] w-full max-w-none overflow-hidden rounded-t-2xl border-t pb-[env(safe-area-inset-bottom)]";
  const anim = side === "right" ? "animate-slide-in-right" : side === "left" ? "animate-slide-in-left" : "animate-slide-up";
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Native dialog Escape triggers onCancel.
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={() => {
        if (open && !ref.current?.open) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className={cn(
        "border-border bg-surface p-0 text-fg shadow-2xl backdrop:bg-black/40 backdrop:backdrop-blur-[2px]",
        position,
      )}
    >
      {open && (
        <div className={cn("flex h-full max-h-[inherit] flex-col", anim)}>
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5 sm:py-4">
            <h2 id={titleId} className="min-w-0 flex-1 break-words text-base font-semibold">{title}</h2>
            <button type="button" onClick={onClose} className="shrink-0 cursor-pointer rounded-md p-1 text-fg-subtle hover:bg-muted hover:text-fg" aria-label={t("common.close")}>
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
          {footer && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3 sm:px-5">{footer}</div>}
        </div>
      )}
    </dialog>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  onConfirm,
  onCancel,
  loading,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
  loading?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Dialog
      open={open}
      onClose={onCancel}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={loading}>
            {confirmLabel ?? t("common.delete")}
          </Button>
        </>
      }
    >
      <div className="text-sm leading-6 text-fg-muted">{message}</div>
    </Dialog>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-10 shrink-0 cursor-pointer items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-accent" : "bg-control-off",
      )}
    >
      <span className={cn("inline-block h-5 w-5 rounded-full bg-white shadow transition-transform", checked ? "translate-x-[18px]" : "translate-x-0.5")} />
    </button>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cn("rounded-xl border border-border bg-surface", className)}>{children}</section>;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-lg bg-muted", className)} aria-hidden />;
}

/** Inline CLI command snippet with a one-click copy button. */
export function CopyCode({ children, className }: { children: string; className?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/70 px-2 py-0.5 align-middle font-mono text-xs text-fg", className)}>
      <code className="truncate">{children}</code>
      <button
        type="button"
        onClick={() => {
          void copyText(children).then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        className="shrink-0 cursor-pointer rounded p-0.5 text-fg-subtle transition-colors hover:bg-surface hover:text-fg"
        aria-label={copied ? t("common.copied") : t("common.copy")}
        title={copied ? t("common.copied") : t("common.copy")}
      >
        {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
      </button>
    </span>
  );
}
