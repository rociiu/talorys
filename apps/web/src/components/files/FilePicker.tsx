import { useMemo, useRef, useState } from "react";
import type { FileRecord } from "@talorys/shared";
import { Check, Folder as FolderIcon, Search, Upload } from "lucide-react";
import { useFileCapability, useFilesInfinite, useFileUploads, useFolders } from "../../hooks/files";
import { formatBytes } from "../../lib/file-transfer";
import { cn } from "../../lib/utils";
import { useI18n } from "../../lib/i18n";
import { Button, Dialog, EmptyState, Input, Spinner } from "../ui";
import { FileTypeIcon, ProcessingBadge } from "./FileIcon";
import { FileUploader } from "./FileUploader";
import { FolderBreadcrumb } from "./FolderBreadcrumb";

export interface PickedFileRef {
  file_id: string;
  version_id: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  processing_status: FileRecord["processing_status"];
}

/**
 * Shared FilePicker modal reused across Tasks, Projects, Notes, and Chat.
 * Supports browsing folders, searching existing files, uploading new files inline,
 * and confirming explicit selection with resolved immutable version IDs.
 */
export function FilePicker({
  open,
  onClose,
  onConfirm,
  maxSelect = 5,
  alreadySelectedIds = [],
  title,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: (selected: PickedFileRef[]) => void;
  maxSelect?: number;
  alreadySelectedIds?: readonly string[];
  title?: string;
}) {
  const { t, locale } = useI18n();
  const cap = useFileCapability();
  const { enqueue } = useFileUploads();
  const selectionGeneration = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [folderId, setFolderId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Map<string, PickedFileRef>>(new Map());

  const allFolders = useFolders(undefined, open);
  const childFolders = useMemo(
    () => (allFolders.data ?? []).filter((f) => f.parent_id === folderId),
    [allFolders.data, folderId],
  );

  const breadcrumbPath = useMemo(() => {
    const map = new Map((allFolders.data ?? []).map((f) => [f.id, f]));
    const chain: { id: string; name: string }[] = [];
    let cur = folderId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const f = map.get(cur);
      if (!f) break;
      chain.push({ id: f.id, name: f.name });
      cur = f.parent_id;
    }
    return chain.reverse();
  }, [allFolders.data, folderId]);

  const filesQuery = useFilesInfinite(
    {
      folder_id: q.trim() ? undefined : folderId,
      q: q.trim() || undefined,
      category: "all",
      limit: 50,
    },
    open && !!cap.data?.configured,
  );

  const files = useMemo(
    () => (filesQuery.data?.pages.flatMap((p) => p.files) ?? []).filter((f) => f.state === "active" && f.current_version_id),
    [filesQuery.data],
  );

  const alreadySet = useMemo(() => new Set(alreadySelectedIds), [alreadySelectedIds]);
  const remainingSlots = Math.max(0, maxSelect - alreadySet.size);

  function toggle(file: FileRecord) {
    if (!file.current_version_id) return;
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(file.id)) {
        next.delete(file.id);
        return next;
      }
      if (next.size >= remainingSlots) return prev;
      next.set(file.id, {
        file_id: file.id,
        version_id: file.current_version_id!,
        name: file.name,
        size_bytes: file.size_bytes,
        mime_type: file.mime_type,
        processing_status: file.processing_status,
      });
      return next;
    });
  }

  function handleUploadFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const picked = [...fileList];
    const generation = selectionGeneration.current;
    enqueue(picked, {
      folderId,
      onComplete: (res) => {
        if (generation !== selectionGeneration.current) return;
        setSelected((prev) => {
          if (prev.size >= remainingSlots || !res.file.current_version_id) return prev;
          const next = new Map(prev);
          next.set(res.file.id, {
            file_id: res.file.id,
            version_id: res.file.current_version_id,
            name: res.file.name,
            size_bytes: res.file.size_bytes,
            mime_type: res.file.mime_type,
            processing_status: res.file.processing_status,
          });
          return next;
        });
      },
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function closeAndReset() {
    selectionGeneration.current++;
    setSelected(new Map());
    setQ("");
    onClose();
  }

  function confirm() {
    onConfirm([...selected.values()]);
    closeAndReset();
  }

  return (
    <Dialog
      open={open}
      onClose={closeAndReset}
      title={title ?? t("files.pickerTitle")}
      wide
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-fg-muted">
            {t("files.selectedCount", { count: selected.size, max: remainingSlots })}
          </span>
          <div className="flex shrink-0 gap-2">
            <Button variant="ghost" onClick={closeAndReset}>
              {t("common.cancel")}
            </Button>
            <Button disabled={selected.size === 0} onClick={confirm}>
              {t("files.attachSelected")}
            </Button>
          </div>
        </div>
      }
    >
      {!cap.data?.configured ? (
        <EmptyState title={t("files.notConfiguredTitle")}>
          {t("files.notConfiguredBody")}
        </EmptyState>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={t("files.searchPlaceholder")}
                aria-label={t("files.searchPlaceholder")}
                className="h-9 pl-9 text-sm"
              />
            </div>
            {cap.data.enabled && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => handleUploadFiles(e.target.files)}
                />
                <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
                  <Upload className="h-3.5 w-3.5" />
                  {t("files.upload")}
                </Button>
              </>
            )}
          </div>

          <FileUploader compact />

          {!q.trim() && <FolderBreadcrumb path={breadcrumbPath} onNavigate={setFolderId} />}

          {!q.trim() && childFolders.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {childFolders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  onClick={() => setFolderId(folder.id)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-subtle px-2.5 py-1.5 text-xs font-medium text-fg hover:border-border-strong hover:bg-muted"
                >
                  <FolderIcon className="h-3.5 w-3.5 text-accent" aria-hidden />
                  <span>{folder.name}</span>
                </button>
              ))}
            </div>
          )}

          {filesQuery.isLoading ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : files.length === 0 ? (
            <p className="py-8 text-center text-sm text-fg-subtle">{t("files.pickerEmpty")}</p>
          ) : (
            <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-xl border border-border">
              {files.map((file) => {
                const isAlready = alreadySet.has(file.id);
                const isPicked = selected.has(file.id);
                const disabled = isAlready || (!isPicked && selected.size >= remainingSlots);
                return (
                  <li key={file.id}>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => toggle(file)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                        isPicked ? "bg-accent-soft/60" : "hover:bg-subtle",
                      )}
                    >
                      <span
                        className={cn(
                          "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                          isPicked || isAlready ? "border-accent bg-accent text-accent-fg" : "border-border-strong bg-surface",
                        )}
                      >
                        {(isPicked || isAlready) && <Check className="h-3 w-3" />}
                      </span>
                      <FileTypeIcon mime={file.detected_mime} className="h-4 w-4 shrink-0 text-fg-muted" />
                      <span className="min-w-0 flex-1 truncate font-medium text-fg">{file.name}</span>
                      <ProcessingBadge status={file.processing_status} truncated={file.processing_truncated} />
                      <span className="shrink-0 text-xs tabular-nums text-fg-subtle">{formatBytes(file.size_bytes, locale)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {filesQuery.hasNextPage && (
            <div className="flex justify-center">
              <Button variant="ghost" size="sm" loading={filesQuery.isFetchingNextPage} onClick={() => void filesQuery.fetchNextPage()}>
                {t("common.loadMore")}
              </Button>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
