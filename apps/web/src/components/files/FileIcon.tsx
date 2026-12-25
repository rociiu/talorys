import type { FileProcessingStatus } from "@talorys/shared";
import { File as FileGenericIcon, FileImage, FileSpreadsheet, FileText, FileType } from "lucide-react";
import { Badge } from "../ui";
import { useI18n } from "../../lib/i18n";

export function FileTypeIcon({ mime, className = "h-4 w-4" }: { mime: string | null | undefined; className?: string }) {
  const m = (mime ?? "").toLowerCase();
  if (m.startsWith("image/")) return <FileImage className={className} aria-hidden />;
  if (m.includes("spreadsheet") || m.includes("csv") || m.includes("excel")) return <FileSpreadsheet className={className} aria-hidden />;
  if (m === "application/pdf") return <FileType className={className} aria-hidden />;
  if (m.startsWith("text/") || m.includes("wordprocessing") || m === "application/json") {
    return <FileText className={className} aria-hidden />;
  }
  return <FileGenericIcon className={className} aria-hidden />;
}

export function ProcessingBadge({ status, truncated }: { status: FileProcessingStatus | null | undefined; truncated?: boolean }) {
  const { t } = useI18n();
  if (!status || status === "not_processed" || status === "unsupported") return null;
  if (status === "queued" || status === "processing") {
    return <Badge tone="accent">{t("files.statusProcessing")}</Badge>;
  }
  if (status === "retry_scheduled") {
    return <Badge tone="warning">{t("files.statusRetryScheduled")}</Badge>;
  }
  if (status === "ready") {
    return <Badge tone="success">{t("files.statusReady")}</Badge>;
  }
  if (status === "ready_partial") {
    return <Badge tone="warning">{truncated ? t("files.statusPartial") : t("files.statusReady")}</Badge>;
  }
  if (status === "failed") {
    return <Badge tone="danger">{t("files.statusFailed")}</Badge>;
  }
  if (status === "unavailable") {
    return <Badge tone="warning">{t("files.statusUnavailable")}</Badge>;
  }
  return null;
}
