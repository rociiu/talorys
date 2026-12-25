import type { FileRecord } from "@talorys/shared";
import { Download, Eye, Link2, RotateCcw, Star, Trash2 } from "lucide-react";
import { formatBytes } from "../../lib/file-transfer";
import { cn, relativeTime } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { Badge, Button } from "../ui";
import { FileTypeIcon, ProcessingBadge } from "./FileIcon";

export interface FileItemActions {
  onSelect: (file: FileRecord) => void;
  onPreview: (file: FileRecord) => void;
  onDownload: (file: FileRecord) => void;
  onToggleFavorite: (file: FileRecord) => void;
  onTrash?: (file: FileRecord) => void;
  onRestore?: (file: FileRecord) => void;
}

/** Accessible desktop sortable list / mobile single-column list for Files. */
export function FileList({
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
    <div className="overflow-hidden rounded-xl border border-border bg-surface">
      <div className="hidden grid-cols-[minmax(0,1fr)_5.5rem_7rem_7.5rem_auto] items-center gap-3 border-b border-border bg-subtle px-4 py-2 text-[11px] font-medium uppercase tracking-wider text-fg-subtle md:grid">
        <span>{t("files.colName")}</span>
        <span>{t("files.colSize")}</span>
        <span>{t("files.colModified")}</span>
        <span>{t("files.colStatus")}</span>
        <span className="sr-only">{t("files.colActions")}</span>
      </div>
      <ul className="divide-y divide-border">
        {files.map((file) => {
          const selected = file.id === selectedId;
          const isTrash = file.state === "trashed";
          return (
            <li
              key={file.id}
              className={cn(
                "flex flex-col gap-2 px-4 py-3 transition-colors md:grid md:grid-cols-[minmax(0,1fr)_5.5rem_7rem_7.5rem_auto] md:items-center md:gap-3",
                selected ? "bg-accent-soft/40" : "hover:bg-subtle",
              )}
            >
              <div className="flex min-w-0 items-center gap-2.5">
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
                <FileTypeIcon mime={file.detected_mime} className="h-4 w-4 shrink-0 text-fg-muted" />
                <button
                  type="button"
                  onClick={() => actions.onSelect(file)}
                  className="min-w-0 flex-1 cursor-pointer text-left"
                >
                  <span className="block truncate text-sm font-medium text-fg">{file.name}</span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-fg-subtle md:hidden">
                    <span>{formatBytes(file.size_bytes, locale)}</span>
                    <span>·</span>
                    <span>{relativeTime(file.updated_at, i18n)}</span>
                  </span>
                  {file.content_snippet && (
                    <span className="mt-0.5 block line-clamp-1 text-xs text-fg-muted">{file.content_snippet}</span>
                  )}
                </button>
                {file.link_count > 0 && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-fg-muted"
                    title={t("files.linksCount", { count: file.link_count })}
                  >
                    <Link2 className="h-3 w-3" aria-hidden />
                    {file.link_count}
                  </span>
                )}
              </div>

              <span className="hidden text-xs tabular-nums text-fg-muted md:block">
                {formatBytes(file.size_bytes, locale)}
              </span>

              <span className="hidden text-xs text-fg-subtle md:block">
                {relativeTime(file.updated_at, i18n)}
              </span>

              <div className="flex items-center gap-1.5">
                {file.state === "missing" ? (
                  <Badge tone="danger">{t("files.statusMissing")}</Badge>
                ) : isTrash ? (
                  <Badge tone="warning">{t("files.filterTrash")}</Badge>
                ) : (
                  <ProcessingBadge status={file.processing_status} truncated={file.processing_truncated} />
                )}
              </div>

              <div className="flex items-center justify-end gap-1">
                {!isTrash && (
                  <>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => actions.onPreview(file)}
                      aria-label={t("files.preview")}
                      title={t("files.preview")}
                    >
                      <Eye className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => actions.onDownload(file)}
                      aria-label={t("files.download")}
                      title={t("files.download")}
                    >
                      <Download className="h-4 w-4" />
                    </Button>
                    {actions.onTrash && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 hover:text-danger"
                        onClick={() => actions.onTrash?.(file)}
                        aria-label={t("files.moveToTrash")}
                        title={t("files.moveToTrash")}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </>
                )}
                {isTrash && actions.onRestore && (
                  <Button variant="outline" size="sm" onClick={() => actions.onRestore?.(file)}>
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t("files.restore")}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
