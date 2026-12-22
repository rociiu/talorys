import { useState } from "react";
import { Link } from "react-router";
import type { EntityFileLink } from "@talorys/shared";
import { AlertTriangle, Download, Eye, ExternalLink, Pin, Unlink } from "lucide-react";
import { formatBytes, triggerFileDownload } from "../../lib/file-transfer";
import { errorMessage, useToast } from "../../hooks/toast";
import { useI18n } from "../../lib/i18n";
import { Badge, Button } from "../ui";
import { FileTypeIcon, ProcessingBadge } from "./FileIcon";
import { FilePreview } from "./FilePreview";

/** Reusable list of attached files for Tasks, Projects, and Notes. */
export function FileAttachmentList({
  links,
  onUnlink,
  onInsertLink,
  unlinkingId,
  compact = false,
}: {
  links: readonly EntityFileLink[];
  onUnlink?: (linkId: string) => void;
  onInsertLink?: (link: EntityFileLink) => void;
  unlinkingId?: string | null;
  compact?: boolean;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const [previewTarget, setPreviewTarget] = useState<{ fileId: string; versionId?: string; name: string } | null>(null);

  if (links.length === 0) return null;

  async function download(link: EntityFileLink) {
    if (!link.file_id || link.unavailable) return;
    try {
      await triggerFileDownload(link.file_id, link.file_name ?? "download", link.pinned ? (link.version_id ?? undefined) : undefined);
    } catch (error) {
      toast(errorMessage(error, t("common.somethingWentWrong")), "error");
    }
  }

  return (
    <>
      <ul className={compact ? "space-y-1.5" : "divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface"}>
        {links.map((link) => (
          <li
            key={link.link_id}
            className={
              compact
                ? "flex items-center justify-between gap-2 rounded-lg border border-border bg-subtle px-2.5 py-2 text-xs"
                : "flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm"
            }
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {link.unavailable ? (
                <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden />
              ) : (
                <FileTypeIcon mime={link.mime_type} className="h-4 w-4 shrink-0 text-fg-muted" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {link.unavailable ? (
                    <span className="truncate font-medium text-fg-muted">
                      {link.unavailable_reason === "purged"
                        ? t("files.unavailablePurged")
                        : link.file_name ?? t("files.unavailableFile")}
                    </span>
                  ) : (
                    <Link
                      to={`/files/${link.file_id}`}
                      className="truncate font-medium text-fg hover:text-accent hover:underline"
                    >
                      {link.file_name}
                    </Link>
                  )}
                  {link.unavailable && (
                    <Badge tone="warning">
                      {link.unavailable_reason === "trashed"
                        ? t("files.inTrashBadge")
                        : link.unavailable_reason === "missing"
                          ? t("files.statusMissing")
                          : t("files.statusUnavailable")}
                    </Badge>
                  )}
                  {!link.unavailable && link.pinned && (
                    <Badge tone="neutral">
                      <Pin className="mr-1 h-2.5 w-2.5" aria-hidden />
                      {t("files.pinnedBadge")}
                    </Badge>
                  )}
                  {!link.unavailable && link.is_outdated && (
                    <Badge tone="warning">{t("files.olderVersionBadge")}</Badge>
                  )}
                  {!link.unavailable && <ProcessingBadge status={link.processing_status} />}
                </div>
                {!link.unavailable && link.size_bytes !== null && (
                  <p className="text-xs text-fg-subtle">{formatBytes(link.size_bytes, locale)}</p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {!link.unavailable && link.file_id && (
                <>
                  {onInsertLink && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => onInsertLink(link)}
                    >
                      <ExternalLink className="h-3 w-3" />
                      {t("files.insertLink")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={() =>
                      setPreviewTarget({
                        fileId: link.file_id!,
                        versionId: link.pinned ? (link.version_id ?? undefined) : undefined,
                        name: link.file_name ?? "",
                      })
                    }
                    aria-label={t("files.preview")}
                    title={t("files.preview")}
                  >
                    <Eye className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={() => void download(link)}
                    aria-label={t("files.download")}
                    title={t("files.download")}
                  >
                    <Download className="h-3.5 w-3.5" />
                  </Button>
                </>
              )}
              {onUnlink && (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 hover:text-danger"
                  disabled={unlinkingId === link.link_id}
                  onClick={() => onUnlink(link.link_id)}
                  aria-label={t("files.unlink")}
                  title={t("files.unlink")}
                >
                  <Unlink className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>

      <FilePreview
        fileId={previewTarget?.fileId ?? null}
        versionId={previewTarget?.versionId}
        fileName={previewTarget?.name}
        onClose={() => setPreviewTarget(null)}
      />
    </>
  );
}
