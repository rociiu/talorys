import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import type { FileCategory, FileRecord, FileSortField, Folder } from "@talorys/shared";
import {
  AlertTriangle,
  Folder as FolderIcon,
  FolderPlus,
  HardDrive,
  LayoutGrid,
  List,
  Pencil,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import {
  fileKeys,
  useFileCapability,
  useFilesInfinite,
  useFileUploads,
  useFileUsage,
  useFolders,
} from "../hooks/files";
import { useApiMutation } from "../hooks/queries";
import { api } from "../lib/api";
import { formatBytes, triggerFileDownload } from "../lib/file-transfer";
import { errorMessage, useToast } from "../hooks/toast";
import { cn } from "../lib/utils";
import { type PlainMessageKey, useI18n } from "../lib/i18n";
import { Button, Dialog, EmptyState, ErrorNotice, Input, Label, PageHeader, Select, Spinner } from "../components/ui";
import { FolderBreadcrumb } from "../components/files/FolderBreadcrumb";
import { FileUploader } from "../components/files/FileUploader";
import { FileList } from "../components/files/FileList";
import { FileGrid } from "../components/files/FileGrid";
import { FileDetails } from "../components/files/FileDetails";
import { FilePreview } from "../components/files/FilePreview";

const FILTER_TABS: readonly { id: FileCategory; label: PlainMessageKey }[] = [
  { id: "all", label: "files.filterAll" },
  { id: "recent", label: "files.filterRecent" },
  { id: "favorites", label: "files.filterFavorites" },
  { id: "documents", label: "files.filterDocuments" },
  { id: "images", label: "files.filterImages" },
  { id: "other", label: "files.filterOther" },
  { id: "trash", label: "files.filterTrash" },
];

export default function FilesPage() {
  const { t, locale } = useI18n();
  const { fileId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const highlightVersionId = searchParams.get("version") || undefined;
  const toast = useToast();
  const cap = useFileCapability();
  const usage = useFileUsage(!!cap.data?.configured);
  const { enqueue } = useFileUploads();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [category, setCategory] = useState<FileCategory>("all");
  const [folderId, setFolderId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [sort, setSort] = useState<FileSortField>("updated_at");
  const [view, setView] = useState<"list" | "grid">("list");
  const [dragging, setDragging] = useState(false);

  const [selectedFileId, setSelectedFileId] = useState<string | null>(fileId ?? null);
  const [previewTarget, setPreviewTarget] = useState<{ fileId: string; versionId?: string; name?: string } | null>(null);

  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [renameFolder, setRenameFolder] = useState<Folder | null>(null);
  const [renameFolderName, setRenameFolderName] = useState("");

  useEffect(() => {
    if (fileId) setSelectedFileId(fileId);
  }, [fileId]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), 200);
    return () => clearTimeout(timer);
  }, [q]);

  const configured = !!cap.data?.configured;
  const enabled = !!cap.data?.enabled;
  const showFolderHierarchy = category === "all" && !debouncedQ;

  const allFolders = useFolders(undefined, configured);
  const childFolders = useMemo(
    () => (showFolderHierarchy ? (allFolders.data ?? []).filter((f) => f.parent_id === folderId) : []),
    [allFolders.data, folderId, showFolderHierarchy],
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
      folder_id: showFolderHierarchy ? folderId : undefined,
      q: debouncedQ || undefined,
      category,
      sort,
      order: sort === "name" ? "asc" : "desc",
      include_content_matches: debouncedQ.length > 0,
    },
    configured,
  );

  const files = useMemo(
    () => filesQuery.data?.pages.flatMap((p) => p.files) ?? [],
    [filesQuery.data],
  );

  const createFolder = useApiMutation(
    (name: string) => api("/folders", { method: "POST", body: { name, parent_id: folderId } }),
    {
      invalidate: [["folders"]],
      success: t("files.folderCreated"),
      onSuccess: () => {
        setNewFolderOpen(false);
        setNewFolderName("");
      },
    },
  );

  const updateFolder = useApiMutation(
    (v: { id: string; name: string; revision: number }) =>
      api(`/folders/${encodeURIComponent(v.id)}`, { method: "PATCH", body: { name: v.name, expected_revision: v.revision } }),
    {
      invalidate: [["folders"]],
      success: t("files.saved"),
      onSuccess: () => setRenameFolder(null),
    },
  );

  const deleteFolder = useApiMutation(
    (folder: Folder) =>
      api(`/folders/${encodeURIComponent(folder.id)}`, { method: "DELETE", body: { expected_revision: folder.revision } }),
    {
      invalidate: [["folders"]],
      success: t("files.folderDeleted"),
    },
  );

  const toggleFavorite = useApiMutation(
    (file: FileRecord) =>
      api(`/files/${encodeURIComponent(file.id)}`, {
        method: "PATCH",
        body: { favorite: !file.favorite, expected_revision: file.revision },
      }),
    { invalidate: [fileKeys.all] },
  );

  const trashFile = useApiMutation(
    (file: FileRecord) =>
      api(`/files/${encodeURIComponent(file.id)}`, { method: "DELETE", body: { expected_revision: file.revision } }),
    {
      invalidate: [fileKeys.all, ["folders"]],
      success: t("files.movedToTrash"),
    },
  );

  const restoreFile = useApiMutation(
    (file: FileRecord) =>
      api(`/files/${encodeURIComponent(file.id)}/restore`, { method: "POST", body: { expected_revision: file.revision } }),
    {
      invalidate: [fileKeys.all, ["folders"]],
      success: t("files.restored"),
    },
  );

  async function onDownload(file: FileRecord) {
    try {
      await triggerFileDownload(file.id, file.name);
    } catch (err) {
      toast(errorMessage(err, t("common.somethingWentWrong")), "error");
    }
  }

  function handleUploadList(list: FileList | null) {
    if (!enabled || !list || list.length === 0) return;
    enqueue([...list], { folderId: showFolderHierarchy ? folderId : null });
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (!configured || !enabled) return;
    handleUploadList(e.dataTransfer.files);
  }

  if (cap.isLoading) {
    return (
      <div className="flex justify-center py-24">
        <Spinner />
      </div>
    );
  }

  if (cap.error) {
    return (
      <div className="mx-auto max-w-3xl p-8">
        <ErrorNotice error={cap.error} onRetry={() => void cap.refetch()} />
      </div>
    );
  }

  if (!configured) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 py-8 md:px-8">
        <PageHeader title={t("files.title")} description={t("files.description")} />
        <div className="space-y-4 rounded-xl border border-border bg-surface p-6">
          <div className="flex items-center gap-2.5">
            <HardDrive className="h-5 w-5 text-accent" />
            <h2 className="text-base font-semibold">{t("files.notConfiguredTitle")}</h2>
          </div>
          <p className="text-sm leading-6 text-fg-muted">{t("files.notConfiguredBody")}</p>
          <div className="pt-1">
            <Link to="/settings?tab=Integrations" className="text-sm font-medium text-accent hover:underline">
              {t("files.enableFiles")}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const fileActions = {
    onSelect: (f: FileRecord) => setSelectedFileId(f.id),
    onPreview: (f: FileRecord) => setPreviewTarget({ fileId: f.id, versionId: f.current_version_id ?? undefined, name: f.name }),
    onDownload: (f: FileRecord) => void onDownload(f),
    onToggleFavorite: (f: FileRecord) => toggleFavorite.mutate(f),
    onTrash: (f: FileRecord) => trashFile.mutate(f),
    onRestore: (f: FileRecord) => restoreFile.mutate(f),
  };

  const quotaNearLimit =
    usage.data && usage.data.storage.total_managed_bytes >= usage.data.storage.limit_bytes * 0.9;

  return (
    <div
      className="mx-auto w-full max-w-5xl px-4 py-8 md:px-8"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(enabled);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <PageHeader
        title={t("files.title")}
        description={
          <span className="flex flex-wrap items-center gap-x-2">
            {usage.data
            ? t("files.storageMeter", {
                used: formatBytes(usage.data.storage.total_managed_bytes, locale),
                limit: formatBytes(usage.data.storage.limit_bytes, locale),
              })
            : t("files.description")}
            <Link className="font-medium text-accent hover:underline" to="/settings?tab=Integrations">
              {t("files.settingsSection")}
            </Link>
          </span>
        }
        actions={
          <>
            {showFolderHierarchy && (
              <Button variant="outline" size="sm" onClick={() => setNewFolderOpen(true)}>
                <FolderPlus className="h-4 w-4" />
                <span className="hidden sm:inline">{t("files.newFolder")}</span>
              </Button>
            )}
            <input ref={fileInputRef} type="file" multiple className="hidden" onChange={(e) => handleUploadList(e.target.files)} />
            <Button size="sm" disabled={!enabled} onClick={() => fileInputRef.current?.click()}>
              <Upload className="h-4 w-4" />
              {t("files.upload")}
            </Button>
          </>
        }
      />

      {/* Degraded / Disabled / Quota banners */}
      {cap.data?.degraded && (
        <div role="alert" className="mb-4 flex items-center gap-2 rounded-xl border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{t("files.degradedBanner")}</span>
        </div>
      )}
      {!enabled && (
        <div role="status" className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-border bg-subtle px-4 py-3 text-xs text-fg-muted">
          <span>{t("files.uploadsDisabledBanner")}</span>
          <Link to="/settings?tab=Integrations" className="font-medium text-accent hover:underline">
            {t("files.openSettings")}
          </Link>
        </div>
      )}
      {quotaNearLimit && (
        <div role="status" className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-fg">
          <span>{t("files.quotaNearBanner")}</span>
          <Link to="/settings?tab=Integrations" className="font-medium text-accent hover:underline">
            {t("files.openSettings")}
          </Link>
        </div>
      )}

      {/* Drag overlay notice */}
      {dragging && (
        <div className="mb-4 rounded-xl border-2 border-dashed border-accent bg-accent-soft/40 p-6 text-center text-sm font-medium text-accent">
          {t("files.dropToUpload")}
        </div>
      )}

      {/* Active upload queue */}
      <div className="mb-4">
        <FileUploader />
      </div>

      {/* Filter pills + search + sort + view toggle */}
      <div className="mb-4 space-y-3">
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label={t("files.filtersLabel")}>
          {FILTER_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              onClick={() => {
                setCategory(tab.id);
                if (tab.id !== "all") setFolderId(null);
              }}
              className={cn(
                "cursor-pointer rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
                category === tab.id
                  ? "bg-accent text-accent-fg"
                  : "border border-border bg-surface text-fg-muted hover:bg-subtle hover:text-fg",
              )}
            >
              {t(tab.label)}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("files.searchPlaceholder")}
              aria-label={t("files.searchPlaceholder")}
              className="h-9 pl-9 text-sm"
            />
          </div>
          <Select
            value={sort}
            onChange={(e) => setSort(e.target.value as FileSortField)}
            aria-label={t("files.sortLabel")}
            className="h-9 w-auto text-xs"
          >
            <option value="updated_at">{t("files.sortModified")}</option>
            <option value="name">{t("files.sortName")}</option>
            <option value="size_bytes">{t("files.sortSize")}</option>
            <option value="created_at">{t("files.sortCreated")}</option>
          </Select>
          <div className="flex rounded-lg border border-border bg-surface p-0.5">
            <button
              type="button"
              onClick={() => setView("list")}
              aria-pressed={view === "list"}
              aria-label={t("files.viewList")}
              className={cn("cursor-pointer rounded-md p-1.5", view === "list" ? "bg-muted text-fg" : "text-fg-subtle hover:text-fg")}
            >
              <List className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setView("grid")}
              aria-pressed={view === "grid"}
              aria-label={t("files.viewGrid")}
              className={cn("cursor-pointer rounded-md p-1.5", view === "grid" ? "bg-muted text-fg" : "text-fg-subtle hover:text-fg")}
            >
              <LayoutGrid className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Folder breadcrumb & child folders */}
      {showFolderHierarchy && (
        <div className="mb-4 space-y-3">
          <FolderBreadcrumb path={breadcrumbPath} onNavigate={setFolderId} />
          {childFolders.length > 0 && (
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {childFolders.map((folder) => {
                const isEmpty = (folder.file_count ?? 0) === 0 && (folder.subfolder_count ?? 0) === 0;
                return (
                  <li
                    key={folder.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2.5 transition-colors hover:border-border-strong"
                  >
                    <button
                      type="button"
                      onClick={() => setFolderId(folder.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                    >
                      <FolderIcon className="h-4 w-4 shrink-0 text-accent" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-fg">{folder.name}</span>
                        <span className="text-xs text-fg-subtle">
                          {t("files.folderSummary", { files: folder.file_count ?? 0, folders: folder.subfolder_count ?? 0 })}
                        </span>
                      </span>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        onClick={() => {
                          setRenameFolder(folder);
                          setRenameFolderName(folder.name);
                        }}
                        aria-label={t("files.renameFolder")}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      {isEmpty && (
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7 hover:text-danger"
                          onClick={() => deleteFolder.mutate(folder)}
                          aria-label={t("files.deleteEmptyFolder")}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* Files list / grid */}
      {filesQuery.error ? (
        <ErrorNotice error={filesQuery.error} onRetry={() => void filesQuery.refetch()} />
      ) : filesQuery.isLoading ? (
        <div className="flex justify-center py-16">
          <Spinner />
        </div>
      ) : files.length === 0 ? (
        <EmptyState
          icon={<HardDrive className="h-9 w-9" />}
          title={category === "trash" ? t("files.emptyTrashTitle") : debouncedQ ? t("files.emptySearchTitle") : t("files.emptyTitle")}
          action={
            enabled && category === "all" && !debouncedQ ? (
              <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                <Upload className="h-4 w-4" />
                {t("files.uploadFirst")}
              </Button>
            ) : undefined
          }
        >
          {category === "trash" ? t("files.emptyTrashBody") : debouncedQ ? t("files.emptySearchBody") : enabled ? t("files.emptyBody") : null}
        </EmptyState>
      ) : (
        <div className="space-y-4">
          {view === "list" ? (
            <FileList files={files} selectedId={selectedFileId} actions={fileActions} />
          ) : (
            <FileGrid files={files} selectedId={selectedFileId} actions={fileActions} />
          )}
          {filesQuery.hasNextPage && (
            <div className="flex justify-center">
              <Button variant="outline" size="sm" loading={filesQuery.isFetchingNextPage} onClick={() => void filesQuery.fetchNextPage()}>
                {t("common.loadMore")}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Details drawer & safe preview modal */}
      <FileDetails
        fileId={selectedFileId}
        highlightVersionId={highlightVersionId}
        onClose={() => {
          setSelectedFileId(null);
          if (fileId) navigate("/files", { replace: true });
          else if (highlightVersionId) {
            const next = new URLSearchParams(searchParams);
            next.delete("version");
            setSearchParams(next, { replace: true });
          }
        }}
        onPreview={(fid, vid, name) => setPreviewTarget({ fileId: fid, versionId: vid, name })}
      />
      <FilePreview
        fileId={previewTarget?.fileId ?? null}
        versionId={previewTarget?.versionId}
        fileName={previewTarget?.name}
        onClose={() => setPreviewTarget(null)}
      />

      {/* New folder dialog */}
      <Dialog
        open={newFolderOpen}
        onClose={() => {
          setNewFolderOpen(false);
          setNewFolderName("");
        }}
        title={t("files.newFolder")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setNewFolderOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              form="new-folder-form"
              loading={createFolder.isPending}
              disabled={!newFolderName.trim()}
            >
              {t("common.create")}
            </Button>
          </>
        }
      >
        <form
          id="new-folder-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (newFolderName.trim()) createFolder.mutate(newFolderName.trim());
          }}
        >
          <Label htmlFor="new-folder-name">{t("files.folderNameLabel")}</Label>
          <Input
            id="new-folder-name"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            maxLength={120}
            autoFocus
          />
        </form>
      </Dialog>

      {/* Rename folder dialog */}
      <Dialog
        open={!!renameFolder}
        onClose={() => setRenameFolder(null)}
        title={t("files.renameFolder")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameFolder(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              form="rename-folder-form"
              loading={updateFolder.isPending}
              disabled={!renameFolderName.trim()}
            >
              {t("common.save")}
            </Button>
          </>
        }
      >
        <form
          id="rename-folder-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (renameFolder && renameFolderName.trim()) {
              updateFolder.mutate({ id: renameFolder.id, name: renameFolderName.trim(), revision: renameFolder.revision });
            }
          }}
        >
          <Label htmlFor="rename-folder-name">{t("files.folderNameLabel")}</Label>
          <Input
            id="rename-folder-name"
            value={renameFolderName}
            onChange={(e) => setRenameFolderName(e.target.value)}
            maxLength={120}
            autoFocus
          />
        </form>
      </Dialog>
    </div>
  );
}
