import { useRef, useState } from "react";
import { Link } from "react-router";
import {
  AlertTriangle,
  Download,
  Eye,
  FolderInput,
  History,
  Link2,
  Pencil,
  RotateCcw,
  Sparkles,
  Star,
  Trash2,
  Upload,
} from "lucide-react";
import {
  fileKeys,
  useFileCapability,
  useFileDetail,
  useFileLinks,
  useFileUploads,
  useFileVersions,
  useFolders,
} from "../../hooks/files";
import { useApiMutation } from "../../hooks/queries";
import { api } from "../../lib/api";
import { formatBytes, triggerFileDownload } from "../../lib/file-transfer";
import { cn, relativeTime } from "../../lib/utils";
import { errorMessage, useToast } from "../../hooks/toast";
import { useI18n } from "../../lib/i18n";
import { Badge, Button, Dialog, Drawer, ErrorNotice, Input, Label, Select, Spinner } from "../ui";
import { FileTypeIcon, ProcessingBadge } from "./FileIcon";

/**
 * Details drawer for a selected file: metadata, rename/move/favorite, download,
 * immutable version history & replace-version upload, explicit document analysis with AI
 * disclosure, reverse-link inspector, trash/restore, and impact-validated permanent purge.
 */
export function FileDetails({
  fileId,
  highlightVersionId,
  onClose,
  onPreview,
}: {
  fileId: string | null;
  highlightVersionId?: string;
  onClose: () => void;
  onPreview: (fileId: string, versionId?: string, name?: string) => void;
}) {
  const i18n = useI18n();
  const { t, locale } = i18n;
  const toast = useToast();
  const cap = useFileCapability();
  const detail = useFileDetail(fileId);
  const versions = useFileVersions(fileId);
  const links = useFileLinks(fileId);
  const folders = useFolders(undefined, !!fileId);
  const { enqueue } = useFileUploads();
  const replaceInputRef = useRef<HTMLInputElement>(null);

  const [editingMeta, setEditingMeta] = useState(false);
  const [nameInput, setNameInput] = useState("");
  const [descInput, setDescInput] = useState("");
  const [folderInput, setFolderInput] = useState("");
  const [aiConsentOpen, setAiConsentOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeText, setPurgeText] = useState("");

  const file = detail.data;

  const updateMeta = useApiMutation(
    (patch: { name?: string; description?: string; folder_id?: string | null; favorite?: boolean; expected_revision: number }) =>
      api(`/files/${encodeURIComponent(file!.id)}`, { method: "PATCH", body: patch }),
    {
      invalidate: [fileKeys.all, ["folders"]],
      success: t("files.saved"),
      onSuccess: () => setEditingMeta(false),
    },
  );

  const trash = useApiMutation(
    () => api(`/files/${encodeURIComponent(file!.id)}`, { method: "DELETE", body: { expected_revision: file!.revision } }),
    {
      invalidate: [fileKeys.all, ["folders"]],
      success: t("files.movedToTrash"),
      onSuccess: onClose,
    },
  );

  const restore = useApiMutation(
    () => api(`/files/${encodeURIComponent(file!.id)}/restore`, { method: "POST", body: { expected_revision: file!.revision } }),
    {
      invalidate: [fileKeys.all, ["folders"]],
      success: t("files.restored"),
    },
  );

  const purge = useApiMutation(
    () =>
      api(`/files/${encodeURIComponent(file!.id)}/purge`, {
        method: "POST",
        body: {
          expected_revision: file!.revision,
          confirm: "PURGE",
          expected_link_count: file!.link_summary.total,
        },
      }),
    {
      invalidate: [fileKeys.all, fileKeys.usage, fileKeys.jobs, ["folders"]],
      success: t("files.purged"),
      onSuccess: () => {
        setPurgeOpen(false);
        setPurgeText("");
        onClose();
      },
    },
  );

  const processDoc = useApiMutation(
    (acknowledgedAi: boolean) =>
      api(`/files/${encodeURIComponent(file!.id)}/process`, {
        method: "POST",
        body: { acknowledged_ai_processing: acknowledgedAi },
      }),
    {
      invalidate: [fileKeys.all, fileKeys.usage, fileKeys.jobs],
      success: t("files.processingQueued"),
      onSuccess: () => setAiConsentOpen(false),
    },
  );

  function startEdit() {
    if (!file) return;
    setNameInput(file.name);
    setDescInput(file.description);
    setFolderInput(file.folder_id ?? "");
    setEditingMeta(true);
  }

  function handleAnalyzeClick() {
    if (!file) return;
    if (file.extract_mode === "native_text") {
      processDoc.mutate(false);
    } else {
      setAiConsentOpen(true);
    }
  }

  function handleReplaceFile(list: FileList | null) {
    if (!file || !list?.[0]) return;
    enqueue([list[0]], {
      folderId: file.folder_id,
      replaceFileId: file.id,
      expectedFileRevision: file.revision,
    });
    if (replaceInputRef.current) replaceInputRef.current.value = "";
  }

  async function downloadVersion(versionId?: string) {
    if (!file) return;
    try {
      await triggerFileDownload(file.id, file.name, versionId);
    } catch (error) {
      toast(errorMessage(error, t("common.somethingWentWrong")), "error");
    }
  }

  const isTrash = file?.state === "trashed";
  const canExtract =
    file
    && file.state === "active"
    && !!cap.data?.enabled
    && file.extract_mode !== "none"
    && (file.extract_mode === "native_text" || cap.data?.ai_conversion_available);

  return (
    <>
      <Drawer open={!!fileId} onClose={onClose} title={file?.name ?? t("files.detailsTitle")} side="right">
        {detail.isLoading ? (
          <div className="flex justify-center py-12">
            <Spinner />
          </div>
        ) : detail.error ? (
          <ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} />
        ) : !file ? null : (
          <div className="space-y-6 text-sm">
            {/* Primary actions */}
            <div className="flex flex-wrap items-center gap-2">
              {!isTrash && (
                <>
                  <Button size="sm" onClick={() => onPreview(file.id, file.current_version_id ?? undefined, file.name)}>
                    <Eye className="h-3.5 w-3.5" />
                    {t("files.preview")}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void downloadVersion()}>
                    <Download className="h-3.5 w-3.5" />
                    {t("files.download")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => updateMeta.mutate({ favorite: !file.favorite, expected_revision: file.revision })}
                    aria-label={file.favorite ? t("files.unfavorite") : t("files.favorite")}
                  >
                    <Star className={cn("h-4 w-4", file.favorite && "fill-current text-warning")} />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={startEdit} aria-label={t("files.editMetadata")}>
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                </>
              )}
              {isTrash && (
                <Button size="sm" onClick={() => restore.mutate(undefined)} loading={restore.isPending}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t("files.restore")}
                </Button>
              )}
            </div>

            {file.state === "missing" && (
              <div className="flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-soft p-3 text-xs text-danger">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t("files.missingContent")}</span>
              </div>
            )}

            {/* Metadata editor or summary */}
            {editingMeta ? (
              <form
                className="space-y-3 rounded-xl border border-border bg-subtle p-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!nameInput.trim()) return;
                  updateMeta.mutate({
                    name: nameInput.trim(),
                    description: descInput.trim(),
                    folder_id: folderInput || null,
                    expected_revision: file.revision,
                  });
                }}
              >
                <div>
                  <Label htmlFor="file-edit-name">{t("files.colName")}</Label>
                  <Input id="file-edit-name" value={nameInput} onChange={(e) => setNameInput(e.target.value)} maxLength={255} />
                </div>
                <div>
                  <Label htmlFor="file-edit-desc">{t("files.fieldDescription")}</Label>
                  <Input id="file-edit-desc" value={descInput} onChange={(e) => setDescInput(e.target.value)} maxLength={2000} />
                </div>
                <div>
                  <Label htmlFor="file-edit-folder">
                    <FolderInput className="mr-1 inline h-3.5 w-3.5" />
                    {t("files.fieldFolder")}
                  </Label>
                  <Select id="file-edit-folder" value={folderInput} onChange={(e) => setFolderInput(e.target.value)}>
                    <option value="">{t("files.rootFolder")}</option>
                    {(folders.data ?? []).map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setEditingMeta(false)}>
                    {t("common.cancel")}
                  </Button>
                  <Button size="sm" type="submit" loading={updateMeta.isPending} disabled={!nameInput.trim()}>
                    {t("common.save")}
                  </Button>
                </div>
              </form>
            ) : (
              <dl className="grid grid-cols-2 gap-2 rounded-xl border border-border bg-subtle p-3 text-xs">
                <div>
                  <dt className="text-fg-subtle">{t("files.colType")}</dt>
                  <dd className="mt-0.5 flex items-center gap-1 font-medium text-fg">
                    <FileTypeIcon mime={file.detected_mime} className="h-3.5 w-3.5" />
                    <span className="truncate">{file.detected_mime}</span>
                  </dd>
                </div>
                <div>
                  <dt className="text-fg-subtle">{t("files.colSize")}</dt>
                  <dd className="mt-0.5 font-medium tabular-nums text-fg">{formatBytes(file.size_bytes, locale)}</dd>
                </div>
                <div>
                  <dt className="text-fg-subtle">{t("files.colModified")}</dt>
                  <dd className="mt-0.5 text-fg">{relativeTime(file.updated_at, i18n)}</dd>
                </div>
                <div>
                  <dt className="text-fg-subtle">{t("files.fieldFolder")}</dt>
                  <dd className="mt-0.5 truncate text-fg">
                    {file.folder_path.length ? file.folder_path.map((p) => p.name).join(" / ") : t("files.rootFolder")}
                  </dd>
                </div>
                {file.description && (
                  <div className="col-span-2">
                    <dt className="text-fg-subtle">{t("files.fieldDescription")}</dt>
                    <dd className="mt-0.5 break-words text-fg">{file.description}</dd>
                  </div>
                )}
              </dl>
            )}

            {/* Document analysis / extraction */}
            {!isTrash && (
              <section className="space-y-2 rounded-xl border border-border p-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">
                    <Sparkles className="h-3.5 w-3.5" />
                    {t("files.analysisHeading")}
                  </h3>
                  <ProcessingBadge status={file.processing_status} truncated={file.processing_truncated} />
                </div>
                <p className="text-xs leading-5 text-fg-muted">
                  {file.extract_mode === "none"
                    ? t("files.analysisUnsupported")
                    : file.processing_status === "ready"
                      ? t("files.analysisReady", { chunks: file.processing?.chunk_count ?? 0 })
                      : file.processing_status === "ready_partial"
                        ? t("files.analysisPartial", { chunks: file.processing?.chunk_count ?? 0 })
                        : file.processing_status === "retry_scheduled"
                          ? (file.processing?.diagnostic ?? t("files.analysisRetryScheduled"))
                          : file.processing_status === "failed"
                            ? (file.processing?.diagnostic ?? t("files.analysisFailed"))
                            : !cap.data?.enabled
                              ? t("files.uploadsDisabledBanner")
                              : t("files.analysisHint")}
                </p>
                {canExtract && (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={
                      processDoc.isPending
                      || file.processing_status === "queued"
                      || file.processing_status === "processing"
                      || file.processing_status === "retry_scheduled"
                    }
                    onClick={handleAnalyzeClick}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {file.processing_status === "ready" || file.processing_status === "ready_partial"
                      ? t("files.reanalyze")
                      : t("files.analyzeDocument")}
                  </Button>
                )}
              </section>
            )}

            {/* Versions & Replace */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">
                  <History className="h-3.5 w-3.5" />
                  {t("files.versionsHeading", { count: file.version_count })}
                </h3>
                {!isTrash && cap.data?.enabled && (
                  <>
                    <input ref={replaceInputRef} type="file" className="hidden" onChange={(e) => handleReplaceFile(e.target.files)} />
                    <Button size="sm" variant="outline" onClick={() => replaceInputRef.current?.click()}>
                      <Upload className="h-3.5 w-3.5" />
                      {t("files.replaceVersion")}
                    </Button>
                  </>
                )}
              </div>
              <p className="text-xs text-fg-subtle">{t("files.versionsExplain")}</p>
              <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
                {(versions.data ?? []).map((v) => (
                  <li
                    key={v.id}
                    className={cn(
                      "flex items-center justify-between gap-2 px-3 py-2 text-xs",
                      highlightVersionId === v.id && "bg-accent-soft/50",
                    )}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-fg">v{v.version_number}</span>
                        {v.is_current && <Badge tone="accent">{t("files.currentBadge")}</Badge>}
                        {(v.pinned_link_count ?? 0) > 0 && (
                          <Badge tone="neutral">{t("files.pinnedCount", { count: v.pinned_link_count ?? 0 })}</Badge>
                        )}
                      </div>
                      <p className="text-fg-subtle">
                        {formatBytes(v.size_bytes, locale)} · {relativeTime(v.created_at, i18n)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        disabled={isTrash}
                        onClick={() => onPreview(file.id, v.id, `${file.name} (v${v.version_number})`)}
                        aria-label={t("files.preview")}
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        disabled={isTrash}
                        onClick={() => void downloadVersion(v.id)}
                        aria-label={t("files.download")}
                      >
                        <Download className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>

            {/* Reverse links inspector */}
            <section className="space-y-2">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">
                <Link2 className="h-3.5 w-3.5" />
                {t("files.usedInHeading", { count: file.link_summary.total })}
              </h3>
              {links.isLoading ? (
                <Spinner className="h-4 w-4" />
              ) : !(links.data?.links.length) ? (
                <p className="text-xs text-fg-subtle">{t("files.notLinkedYet")}</p>
              ) : (
                <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
                  {links.data.links.map((ref) => (
                    <li key={ref.link_id}>
                      <Link
                        to={ref.path}
                        onClick={onClose}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-subtle"
                      >
                        <span className="truncate font-medium text-fg">{ref.title}</span>
                        <Badge tone="neutral">{ref.entity_type}</Badge>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* Trash & Permanent Purge */}
            <section className="space-y-2 border-t border-border pt-4">
              {!isTrash ? (
                <Button variant="outline" size="sm" className="w-full justify-center text-danger" loading={trash.isPending} onClick={() => trash.mutate(undefined)}>
                  <Trash2 className="h-3.5 w-3.5" />
                  {t("files.moveToTrash")}
                </Button>
              ) : (
                <Button variant="danger" size="sm" className="w-full justify-center" onClick={() => setPurgeOpen(true)}>
                  <Trash2 className="h-3.5 w-3.5" />
                  {t("files.purgePermanently")}
                </Button>
              )}
            </section>
          </div>
        )}
      </Drawer>

      {/* AI processing consent dialog */}
      <Dialog
        open={aiConsentOpen}
        onClose={() => setAiConsentOpen(false)}
        title={t("files.aiConsentTitle")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAiConsentOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button loading={processDoc.isPending} onClick={() => processDoc.mutate(true)}>
              {t("files.aiConsentConfirm")}
            </Button>
          </>
        }
      >
        <p className="text-sm leading-6 text-fg-muted">{t("files.aiConsentBody")}</p>
      </Dialog>

      {/* Permanent purge confirmation with impact breakdown */}
      <Dialog
        open={purgeOpen}
        onClose={() => {
          setPurgeOpen(false);
          setPurgeText("");
        }}
        title={t("files.purgeTitle")}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setPurgeOpen(false);
                setPurgeText("");
              }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={purgeText.trim() !== "PURGE"}
              loading={purge.isPending}
              onClick={() => purge.mutate(undefined)}
            >
              {t("files.purgePermanently")}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm text-fg-muted">
          <p>{t("files.purgeWarning", { name: file?.name ?? "", versions: file?.version_count ?? 1 })}</p>
          {file && file.link_summary.total > 0 && (
            <div className="rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-fg">
              {t("files.purgeImpact", {
                total: file.link_summary.total,
                tasks: file.link_summary.tasks,
                projects: file.link_summary.projects,
                notes: file.link_summary.notes,
                messages: file.link_summary.messages,
              })}
            </div>
          )}
          <p className="text-xs text-fg-subtle">{t("files.purgeChatDisclaimer")}</p>
          <div>
            <Label htmlFor="purge-confirm-input">{t("files.purgeTypeConfirm")}</Label>
            <Input
              id="purge-confirm-input"
              value={purgeText}
              onChange={(e) => setPurgeText(e.target.value)}
              placeholder="PURGE"
            />
          </div>
        </div>
      </Dialog>
    </>
  );
}
