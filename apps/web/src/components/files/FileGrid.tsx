import type { FileRecord } from "@talorys/shared";
import { Download, Eye, Link2, RotateCcw, Star, Trash2 } from "lucide-react";
import { formatBytes } from "../../lib/file-transfer";
import { cn, relativeTime } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { Badge, Button } from "../ui";
import { FileTypeIcon, ProcessingBadge } from "./FileIcon";
import type { FileItemActions } from "./FileList";

/** Responsive card grid view for Files. */
export function FileGrid({
  files,
  selectedId,
  actions,
}: {
  files: readonly FileRecord[];
  selectedId: string | null;
  actions: FileItemActions;
}) {
  const i18n = useI18n();
  const { t, locale } = i18n;

  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {files.map((file) => {
        const selected = file.id === selectedId;
        const isTrash = file.state === "trashed";
        return (
          <li
            key={file.id}
            className={cn(
              "flex flex-col justify-between rounded-xl border bg-surface p-4 transition-colors",
              selected ? "border-accent ring-1 ring-accent/30" : "border-border hover:border-border-strong",
            )}
          >
            <div>
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  onClick={() => actions.onSelect(file)}
                  className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-left"
                >
                  <span className="mt-0.5 rounded-lg bg-subtle p-2 text-fg-muted">
                    <FileTypeIcon mime={file.detected_mime} className="h-5 w-5" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-fg">{file.name}</span>
                    <span className="mt-0.5 block text-xs text-fg-subtle">
                      {formatBytes(file.size_bytes, locale)} · {relativeTime(file.updated_at, i18n)}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => actions.onToggleFavorite(file)}
                  disabled={isTrash}
                  aria-label={file.favorite ? t("files.unfavorite") : t("files.favorite")}
                  className={cn(
                    "shrink-0 cursor-pointer rounded p-1 transition-colors disabled:opacity-40",
                    file.favorite ? "text-warning" : "text-fg-subtle hover:text-fg",
                  )}
                >
                  <Star className={cn("h-4 w-4", file.favorite && "fill-current")} />
                </button>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {file.state === "missing" ? (
                  <Badge tone="danger">{t("files.statusMissing")}</Badge>
                ) : isTrash ? (
                  <Badge tone="warning">{t("files.filterTrash")}</Badge>
                ) : (
                  <ProcessingBadge status={file.processing_status} truncated={file.processing_truncated} />
                )}
                {file.link_count > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-fg-muted">
                    <Link2 className="h-3 w-3" aria-hidden />
                    {file.link_count}
                  </span>
                )}
              </div>
            </div>

            <div className="mt-3 flex items-center justify-end gap-1 border-t border-border pt-2.5">
              {!isTrash ? (
                <>
                  <Button variant="ghost" size="sm" onClick={() => actions.onPreview(file)}>
                    <Eye className="h-3.5 w-3.5" />
                    {t("files.preview")}
                  </Button>
                  <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => actions.onDownload(file)} aria-label={t("files.download")}>
                    <Download className="h-4 w-4" />
                  </Button>
                  {actions.onTrash && (
                    <Button variant="ghost" size="icon" className="h-8 w-8 hover:text-danger" onClick={() => actions.onTrash?.(file)} aria-label={t("files.moveToTrash")}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </>
              ) : (
                actions.onRestore && (
                  <Button variant="outline" size="sm" onClick={() => actions.onRestore?.(file)}>
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t("files.restore")}
                  </Button>
                )
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
