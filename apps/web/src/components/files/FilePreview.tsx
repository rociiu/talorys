import { useEffect, useState } from "react";
import { AlertTriangle, Download } from "lucide-react";
import { useFilePreview } from "../../hooks/files";
import { fetchAuthenticatedBinary, triggerFileDownload } from "../../lib/file-transfer";
import { useToast, errorMessage } from "../../hooks/toast";
import { useI18n } from "../../lib/i18n";
import { Markdown } from "../Markdown";
import { Badge, Button, Dialog, ErrorNotice, Spinner } from "../ui";

/**
 * Safe allowlisted file preview modal.
 * Only renders decoded text, sanitized Markdown, or verified raster images via ephemeral
 * object URLs revoked on close/unmount. Never executes uploaded HTML/SVG/scripts.
 */
export function FilePreview({
  fileId,
  versionId,
  fileName,
  onClose,
}: {
  fileId: string | null;
  versionId?: string;
  fileName?: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const preview = useFilePreview(fileId, versionId);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const isImage = preview.data?.available && preview.data.preview_kind === "image";

  useEffect(() => {
    if (!fileId || !isImage) {
      setImageUrl(null);
      setImageError(null);
      return;
    }
    const ctrl = new AbortController();
    let createdUrl: string | null = null;
    const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}&disposition=inline` : "?disposition=inline";
    void fetchAuthenticatedBinary(`/files/${encodeURIComponent(fileId)}/content${qs}`, ctrl.signal)
      .then(({ blob }) => {
        if (ctrl.signal.aborted) return;
        createdUrl = URL.createObjectURL(blob);
        setImageUrl(createdUrl);
        setImageError(null);
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        setImageError(errorMessage(err, t("files.previewUnavailable")));
      });
    return () => {
      ctrl.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
      setImageUrl(null);
    };
  }, [fileId, versionId, isImage, t]);

  async function onDownload() {
    if (!fileId) return;
    setDownloading(true);
    try {
      await triggerFileDownload(fileId, preview.data?.name ?? fileName ?? "download", versionId);
    } catch (err) {
      toast(errorMessage(err, t("common.somethingWentWrong")), "error");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <Dialog
      open={!!fileId}
      onClose={onClose}
      title={preview.data?.name ?? fileName ?? t("files.previewTitle")}
      wide
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 flex-1 truncate text-xs text-fg-subtle">{preview.data?.mime_type ?? ""}</span>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t("common.close")}
            </Button>
            {fileId && (
              <Button variant="outline" loading={downloading} onClick={() => void onDownload()}>
                <Download className="h-4 w-4" />
                {t("files.download")}
              </Button>
            )}
          </div>
        </div>
      }
    >
      {preview.isLoading ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : preview.error ? (
        <ErrorNotice error={preview.error} onRetry={() => void preview.refetch()} />
      ) : !preview.data ? null : !preview.data.available ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-subtle px-6 py-10 text-center">
          <AlertTriangle className="h-8 w-8 text-warning" aria-hidden />
          <p className="text-sm font-medium text-fg">
            {preview.data.unavailable_reason === "missing"
              ? t("files.missingContent")
              : preview.data.unavailable_reason === "trashed"
                ? t("files.trashedNotice")
                : preview.data.unavailable_reason === "storage_unavailable"
                  ? t("files.degradedBanner")
                  : preview.data.unavailable_reason === "too_large"
                    ? t("files.previewTooLarge")
                    : t("files.previewUnsupported")}
          </p>
          <p className="max-w-md text-xs text-fg-muted">{t("files.downloadOnlyHint")}</p>
        </div>
      ) : preview.data.preview_kind === "image" ? (
        imageError ? (
          <ErrorNotice error={new Error(imageError)} />
        ) : !imageUrl ? (
          <div className="flex justify-center py-12">
            <Spinner />
          </div>
        ) : (
          <div className="flex justify-center rounded-xl bg-subtle p-4">
            <img
              src={imageUrl}
              alt={preview.data.name}
              className="max-h-[60vh] max-w-full rounded-lg object-contain"
            />
          </div>
        )
      ) : preview.data.preview_kind === "markdown" ? (
        <div className="space-y-3">
          {preview.data.truncated && <Badge tone="warning">{t("files.previewTruncated")}</Badge>}
          <div className="rounded-xl border border-border bg-bg p-4">
            <Markdown content={preview.data.text ?? ""} />
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {preview.data.truncated && <Badge tone="warning">{t("files.previewTruncated")}</Badge>}
          <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-subtle p-4 font-mono text-xs leading-5 text-fg">
            {preview.data.text ?? ""}
          </pre>
        </div>
      )}
    </Dialog>
  );
}
