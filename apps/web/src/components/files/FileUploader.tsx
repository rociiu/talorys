import { CheckCircle2, Loader2, RotateCcw, Upload, X, XCircle } from "lucide-react";
import { useFileUploads } from "../../hooks/files";
import { formatBytes } from "../../lib/file-transfer";
import { useI18n } from "../../lib/i18n";
import { Button } from "../ui";

/** Shared upload queue panel showing per-file progress, cancel, retry, and clear controls. */
export function FileUploader({ compact = false }: { compact?: boolean }) {
  const { t, locale } = useI18n();
  const { items, cancel, retry, clearCompleted } = useFileUploads();

  if (items.length === 0) return null;
  const activeCount = items.filter((i) => i.status === "queued" || i.status === "uploading").length;
  const hasFinished = items.some((i) => i.status !== "queued" && i.status !== "uploading");

  return (
    <section
      aria-label={t("files.uploadQueueTitle")}
      className={
        compact
          ? "rounded-xl border border-border bg-subtle p-3"
          : "rounded-xl border border-border bg-surface p-3.5 shadow-sm"
      }
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-fg">
          <Upload className="h-3.5 w-3.5 text-accent" aria-hidden />
          <span>
            {activeCount > 0
              ? t("files.uploadingCount", { count: activeCount })
              : t("files.uploadQueueTitle")}
          </span>
        </div>
        {hasFinished && (
          <Button variant="ghost" size="sm" onClick={clearCompleted} className="h-7 px-2 text-xs">
            {t("files.clearCompleted")}
          </Button>
        )}
      </div>
      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item.localId} className="rounded-lg border border-border bg-bg px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {item.status === "uploading" || item.status === "queued" ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden />
                ) : item.status === "completed" ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden />
                ) : (
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden />
                )}
                <span className="truncate font-medium text-fg">{item.file.name}</span>
                <span className="shrink-0 text-fg-subtle">{formatBytes(item.file.size, locale)}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {(item.status === "queued" || item.status === "uploading") && (
                  <button
                    type="button"
                    onClick={() => cancel(item.localId)}
                    className="cursor-pointer rounded p-1 text-fg-subtle hover:bg-muted hover:text-danger"
                    aria-label={t("files.cancelUpload")}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
                {!item.revisionConflict && (item.status === "failed" || item.status === "cancelled") && (
                  <button
                    type="button"
                    onClick={() => retry(item.localId)}
                    className="cursor-pointer rounded p-1 text-fg-subtle hover:bg-muted hover:text-accent"
                    aria-label={t("common.retry")}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
            {(item.status === "uploading" || item.status === "queued") && (
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-accent transition-all"
                  style={{ width: `${Math.max(4, item.progress)}%` }}
                />
              </div>
            )}
            {item.error && <p className="mt-1 text-danger">{item.error}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
