import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FILE_LIMITS,
  type EntityFileLink,
  type FileCapability,
  type FileCategory,
  type FileDetail,
  type FileEntityType,
  type FileJob,
  type FileListPage,
  type FilePreviewResult,
  type FileProcessingSummary,
  type FileRecord,
  type FileSortField,
  type FileUploadCompleteResult,
  type FileUsageReport,
  type FileVersion,
  type Folder,
  type ReverseFileLinksPage,
} from "@talorys/shared";
import { api, ApiError, onUnauthorized } from "../lib/api";
import { uploadFileThreeStep } from "../lib/file-transfer";
import { errorMessage } from "./toast";
import { useI18n } from "../lib/i18n";

export const fileKeys = {
  all: ["files"] as const,
  capability: ["files", "capability"] as const,
  usage: ["files", "usage"] as const,
  jobs: ["files", "jobs"] as const,
  folders: (parentId?: string | null) => ["folders", parentId ?? "all"] as const,
  list: (params: Record<string, unknown>) => ["files", "list", params] as const,
  search: (q: string) => ["files", "search", q] as const,
  detail: (id: string) => ["files", "detail", id] as const,
  versions: (id: string) => ["files", "versions", id] as const,
  links: (id: string) => ["files", "links", id] as const,
  preview: (id: string, versionId?: string) => ["files", "preview", id, versionId ?? "current"] as const,
  processing: (id: string, versionId?: string) => ["files", "processing", id, versionId ?? "current"] as const,
  entityFiles: (entityType: Exclude<FileEntityType, "message">, entityId: string) => ["files", "entity", entityType, entityId] as const,
};

export function useFileCapability(watchSetup = false) {
  return useQuery({
    queryKey: fileKeys.capability,
    queryFn: ({ signal }) => api<FileCapability>("/files/capability", { signal }),
    staleTime: 60_000,
    // Poll the binding only while setup is visible. Capability reads never access R2.
    refetchInterval: (query) => watchSetup && query.state.data?.configured === false ? 15_000 : false,
    refetchOnWindowFocus: (query) => watchSetup && query.state.data?.configured === false ? "always" : true,
    retry: false,
  });
}

export function useFileUsage(enabled = true) {
  return useQuery({
    queryKey: fileKeys.usage,
    queryFn: ({ signal }) => api<FileUsageReport>("/files/usage", { signal }),
    enabled,
  });
}

export function useFileJobs(enabled = true) {
  return useQuery({
    queryKey: fileKeys.jobs,
    queryFn: ({ signal }) => api<{ jobs: FileJob[] }>("/files/jobs?limit=30", { signal }).then((r) => r.jobs),
    enabled,
  });
}

export function useFolders(parentId?: string | null, enabled = true) {
  const qs = parentId === undefined ? "" : `?parent_id=${encodeURIComponent(parentId === null ? "root" : parentId)}`;
  return useQuery({
    queryKey: fileKeys.folders(parentId),
    queryFn: ({ signal }) => api<{ folders: Folder[] }>(`/folders${qs}`, { signal }).then((r) => r.folders),
    enabled,
  });
}

export interface FileListFilter {
  folder_id?: string | null;
  q?: string;
  category?: FileCategory;
  sort?: FileSortField;
  order?: "asc" | "desc";
  limit?: number;
  include_content_matches?: boolean;
}

export function useFilesInfinite(filter: FileListFilter, enabled = true) {
  return useInfiniteQuery({
    queryKey: fileKeys.list(filter as Record<string, unknown>),
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) => {
      const qs = new URLSearchParams();
      if (filter.folder_id !== undefined) qs.set("folder_id", filter.folder_id === null ? "root" : filter.folder_id);
      if (filter.q?.trim()) qs.set("q", filter.q.trim());
      if (filter.category) qs.set("category", filter.category);
      if (filter.sort) qs.set("sort", filter.sort);
      if (filter.order) qs.set("order", filter.order);
      if (filter.limit) qs.set("limit", String(filter.limit));
      if (filter.include_content_matches) qs.set("include_content_matches", "true");
      if (pageParam) qs.set("cursor", pageParam);
      return api<FileListPage>(`/files?${qs}`, { signal });
    },
    getNextPageParam: (last) => (last.has_more ? last.next_cursor ?? undefined : undefined),
  });
}

export function useFilesSearch(q: string, opts: { enabled?: boolean; staleTime?: number } = {}) {
  const normalized = q.trim();
  return useQuery<FileRecord[]>({
    queryKey: fileKeys.search(normalized),
    enabled: opts.enabled,
    staleTime: opts.staleTime,
    placeholderData: (prev) => prev,
    queryFn: ({ signal }) => {
      const qs = new URLSearchParams({ limit: "10", include_content_matches: "true" });
      if (normalized) qs.set("q", normalized);
      return api<FileListPage>(`/files?${qs}`, { signal }).then((r) => r.files);
    },
  });
}

export function useFileDetail(id: string | null) {
  return useQuery({
    queryKey: fileKeys.detail(id ?? ""),
    enabled: !!id,
    queryFn: ({ signal }) => api<{ file: FileDetail }>(`/files/${encodeURIComponent(id ?? "")}`, { signal }).then((r) => r.file),
    refetchInterval: (query) => {
      const status = query.state.data?.processing_status;
      return status === "queued" || status === "processing" || status === "retry_scheduled" ? 2500 : false;
    },
  });
}

export function useFileVersions(id: string | null) {
  return useQuery({
    queryKey: fileKeys.versions(id ?? ""),
    enabled: !!id,
    queryFn: ({ signal }) => api<{ versions: FileVersion[] }>(`/files/${encodeURIComponent(id ?? "")}/versions`, { signal }).then((r) => r.versions),
  });
}

export function useFileLinks(id: string | null) {
  return useQuery({
    queryKey: fileKeys.links(id ?? ""),
    enabled: !!id,
    queryFn: ({ signal }) => api<ReverseFileLinksPage>(`/files/${encodeURIComponent(id ?? "")}/links`, { signal }),
  });
}

export function useFilePreview(id: string | null, versionId?: string) {
  const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
  return useQuery({
    queryKey: fileKeys.preview(id ?? "", versionId),
    enabled: !!id,
    staleTime: 0,
    gcTime: 0,
    queryFn: ({ signal }) => api<{ preview: FilePreviewResult }>(`/files/${encodeURIComponent(id ?? "")}/preview${qs}`, { signal }).then((r) => r.preview),
  });
}

export function useFileProcessing(id: string | null, versionId?: string) {
  const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
  return useQuery({
    queryKey: fileKeys.processing(id ?? "", versionId),
    enabled: !!id,
    queryFn: ({ signal }) =>
      api<{ processing: FileProcessingSummary | null }>(`/files/${encodeURIComponent(id ?? "")}/processing${qs}`, { signal }).then((r) => r.processing),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "queued" || status === "processing" || status === "retry_scheduled" ? 2000 : false;
    },
  });
}

export function useEntityFiles(entityType: Exclude<FileEntityType, "message">, entityId: string | null, enabled = true) {
  const segment = entityType === "task" ? "tasks" : entityType === "project" ? "projects" : "notes";
  return useQuery({
    queryKey: fileKeys.entityFiles(entityType, entityId ?? ""),
    enabled: !!entityId && enabled,
    queryFn: ({ signal }) => api<{ files: EntityFileLink[] }>(`/${segment}/${encodeURIComponent(entityId ?? "")}/files`, { signal }).then((r) => r.files),
  });
}

// ---------- Shared Upload Queue Manager ----------

export interface QueuedUploadItem {
  localId: string;
  idempotencyKey: string;
  uploadId: string | null;
  file: File;
  folderId: string | null;
  replaceFileId?: string;
  expectedFileRevision?: number;
  status: "queued" | "uploading" | "completed" | "failed" | "cancelled";
  progress: number;
  error: string | null;
  result: FileUploadCompleteResult | null;
  revisionConflict?: boolean;
}

interface UploadQueueContextValue {
  items: QueuedUploadItem[];
  enqueue: (
    files: File[],
    opts?: {
      folderId?: string | null;
      replaceFileId?: string;
      expectedFileRevision?: number;
      onComplete?: (result: FileUploadCompleteResult) => void;
    },
  ) => void;
  cancel: (localId: string) => void;
  retry: (localId: string) => void;
  clearCompleted: () => void;
}

const UploadQueueContext = createContext<UploadQueueContextValue | null>(null);

export function FileUploadProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const qc = useQueryClient();
  const [items, setItems] = useState<QueuedUploadItem[]>([]);
  const controllersRef = useRef(new Map<string, AbortController>());
  const callbacksRef = useRef(new Map<string, (r: FileUploadCompleteResult) => void>());
  const itemsRef = useRef<QueuedUploadItem[]>([]);
  itemsRef.current = items;

  const abortAll = useCallback(() => {
    for (const ctrl of controllersRef.current.values()) ctrl.abort();
    controllersRef.current.clear();
    callbacksRef.current.clear();
    setItems([]);
  }, []);

  // Clear all sensitive in-memory upload references immediately on sign-out / 401.
  useEffect(() => {
    const unsub = onUnauthorized(abortAll);
    return () => {
      unsub();
      abortAll();
    };
  }, [abortAll]);

  const pump = useCallback(() => {
    const current = itemsRef.current;
    const active = current.filter((i) => i.status === "uploading").length;
    const slots = Math.max(0, FILE_LIMITS.maxActiveUploads - active);
    if (slots === 0) return;

    const nextBatch = current.filter((i) => i.status === "queued").slice(0, slots);
    for (const item of nextBatch) {
      const controller = new AbortController();
      controllersRef.current.set(item.localId, controller);
      setItems((prev) => prev.map((x) => (x.localId === item.localId ? { ...x, status: "uploading", error: null, progress: 1 } : x)));

      void uploadFileThreeStep({
        file: item.file,
        folderId: item.folderId,
        replaceFileId: item.replaceFileId,
        expectedFileRevision: item.expectedFileRevision,
        idempotencyKey: item.idempotencyKey,
        signal: controller.signal,
        onNewKey: (idempotencyKey) => {
          setItems((prev) => prev.map((x) => x.localId === item.localId ? { ...x, idempotencyKey, uploadId: null } : x));
        },
        onSession: (uploadId) => {
          setItems((prev) => prev.map((x) => (x.localId === item.localId ? { ...x, uploadId } : x)));
        },
        onProgress: (progress) => {
          setItems((prev) => prev.map((x) => (x.localId === item.localId ? { ...x, progress } : x)));
        },
      })
        .then((result) => {
          if (controllersRef.current.get(item.localId) !== controller) return;
          controllersRef.current.delete(item.localId);
          setItems((prev) => prev.map((x) => (x.localId === item.localId ? { ...x, status: "completed", progress: 100, result } : x)));
          void qc.invalidateQueries({ queryKey: fileKeys.all });
          void qc.invalidateQueries({ queryKey: fileKeys.usage });
          void qc.invalidateQueries({ queryKey: fileKeys.jobs });
          void qc.invalidateQueries({ queryKey: ["folders"] });
          callbacksRef.current.get(item.localId)?.(result);
          callbacksRef.current.delete(item.localId);
        })
        .catch((error: unknown) => {
          if (controllersRef.current.get(item.localId) !== controller) return;
          controllersRef.current.delete(item.localId);
          const revisionConflict = error instanceof ApiError && error.reason === "FILES_REVISION_CONFLICT";
          if (revisionConflict) void qc.invalidateQueries({ queryKey: fileKeys.all });
          const aborted = error instanceof DOMException && error.name === "AbortError";
          setItems((prev) =>
            prev.map((x) =>
              x.localId === item.localId
                ? {
                    ...x,
                    revisionConflict,
                    status: aborted ? "cancelled" : "failed",
                    error: aborted ? null : errorMessage(error, t("files.uploadFailed")),
                  }
                : x,
            ),
          );
        });
    }
  }, [qc, t]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Queue mutations wake the pump, which reads the latest items through a ref.
  useEffect(() => {
    pump();
  }, [items, pump]);

  const enqueue = useCallback(
    (
      files: File[],
      opts: {
        folderId?: string | null;
        replaceFileId?: string;
        expectedFileRevision?: number;
        onComplete?: (result: FileUploadCompleteResult) => void;
      } = {},
    ) => {
      const additions: QueuedUploadItem[] = [];
      for (const file of files) {
        const localId = crypto.randomUUID();
        if (file.size <= 0) {
          additions.push({
            localId,
            idempotencyKey: crypto.randomUUID(),
            uploadId: null,
            file,
            folderId: opts.folderId ?? null,
            replaceFileId: opts.replaceFileId,
            expectedFileRevision: opts.expectedFileRevision,
            status: "failed",
            progress: 0,
            error: t("errors.filesEmptyNotSupported"),
            result: null,
          });
          continue;
        }
        if (opts.onComplete) callbacksRef.current.set(localId, opts.onComplete);
        additions.push({
          localId,
          idempotencyKey: crypto.randomUUID(),
          uploadId: null,
          file,
          folderId: opts.folderId ?? null,
          replaceFileId: opts.replaceFileId,
          expectedFileRevision: opts.expectedFileRevision,
          status: "queued",
          progress: 0,
          error: null,
          result: null,
        });
      }
      if (additions.length > 0) setItems((prev) => [...additions, ...prev]);
    },
    [t],
  );

  const cancel = useCallback((localId: string) => {
    controllersRef.current.get(localId)?.abort();
    controllersRef.current.delete(localId);
    const target = itemsRef.current.find((i) => i.localId === localId);
    if (target?.uploadId) {
      void api(`/files/uploads/${encodeURIComponent(target.uploadId)}`, { method: "DELETE" })
        .then(() => {
          void qc.invalidateQueries({ queryKey: fileKeys.usage });
        })
        .catch(() => {});
    }
    setItems((prev) => prev.map((x) => (x.localId === localId ? { ...x, status: "cancelled", error: null } : x)));
  }, [qc]);

  const retry = useCallback((localId: string) => {
    setItems((prev) =>
      prev.map((x) =>
        x.localId === localId
          ? {
              ...x,
              status: "queued",
              error: null,
              progress: 0,
              uploadId: null,
            }
          : x,
      ),
    );
  }, []);

  const clearCompleted = useCallback(() => {
    for (const item of itemsRef.current) {
      if (item.status !== "queued" && item.status !== "uploading") callbacksRef.current.delete(item.localId);
    }
    setItems((prev) => prev.filter((x) => x.status === "queued" || x.status === "uploading"));
  }, []);

  const value = useMemo(
    () => ({ items, enqueue, cancel, retry, clearCompleted }),
    [items, enqueue, cancel, retry, clearCompleted],
  );

  return <UploadQueueContext.Provider value={value}>{children}</UploadQueueContext.Provider>;
}

export function useFileUploads(): UploadQueueContextValue {
  const ctx = useContext(UploadQueueContext);
  if (!ctx) throw new Error("useFileUploads must be used inside FileUploadProvider");
  return ctx;
}
