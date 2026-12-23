import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Download, ExternalLink, HardDrive, RefreshCw, ShieldCheck, Square, Upload } from "lucide-react";
import type { Settings } from "@talorys/shared";
import { fileKeys, useFileCapability, useFileJobs, useFileUsage } from "../../hooks/files";
import { keys, useApiMutation } from "../../hooks/queries";
import { api } from "../../lib/api";
import {
  exportCompleteFilesBackup,
  formatBytes,
  importCompleteFilesBackup,
  pickExportDirectory,
  supportsDirectoryExport,
  triggerBlobDownload,
  type CompleteFilesBackupResult,
  type DirectoryHandleLike,
} from "../../lib/file-transfer";
import { errorMessage, useToast } from "../../hooks/toast";
import { useI18n } from "../../lib/i18n";
import { Badge, Button, Card, CopyCode, Spinner, Switch } from "../ui";

/**
 * Storage usage, R2 setup instructions, health diagnostics, reconciliation, and bounded-memory
 * complete Files backup/restore controls shown in Settings.
 */
export function StorageUsage({ settings }: { settings?: Settings }) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const cap = useFileCapability();
  const usage = useFileUsage(!!cap.data?.configured);
  const jobs = useFileJobs(!!cap.data?.configured);

  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<CompleteFilesBackupResult | null>(null);
  const [importing, setImporting] = useState(false);
  const [healthStatus, setHealthStatus] = useState<{ ok: boolean; latency_ms: number | null; error?: string } | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const exportDirRef = useRef<DirectoryHandleLike | null>(null);
  const manifestInputRef = useRef<HTMLInputElement>(null);
  const objectsInputRef = useRef<HTMLInputElement>(null);
  const [stagedManifest, setStagedManifest] = useState<unknown>(null);
  const [stagedManifestName, setStagedManifestName] = useState<string | null>(null);

  const updateFiles = useApiMutation(
    (files: Partial<Settings["files"]>) => api("/settings", { method: "PATCH", body: { files } }),
    {
      invalidate: [keys.settings, fileKeys.capability, fileKeys.usage, fileKeys.jobs],
      success: t("settings.saved"),
    },
  );

  const runHealthCheck = useApiMutation(
    () => api<{ ok: boolean; configured: boolean; latency_ms: number | null; error?: string }>("/files/health-check", { method: "POST", body: {} }),
    {
      invalidate: [fileKeys.capability, fileKeys.usage],
      onSuccess: (res) => {
        setHealthStatus(res);
        toast(res.ok ? t("files.healthOk") : (res.error ?? t("files.healthFailed")), res.ok ? "success" : "error");
      },
      quiet: true,
      onError: (err) => {
        setHealthStatus({ ok: false, latency_ms: null, error: errorMessage(err, t("files.healthFailed")) });
        toast(errorMessage(err, t("files.healthFailed")), "error");
      },
    },
  );

  const runReconcile = useApiMutation(
    (enqueueOrphans: boolean) =>
      api<{ reconcile: { scannedObjects: number; orphanObjects: number; missingVersions: number } }>("/files/reconcile", {
        method: "POST",
        body: { enqueue_orphans: enqueueOrphans },
      }),
    {
      invalidate: [fileKeys.usage, fileKeys.all],
      success: (r) =>
        t("files.reconcileDone", {
          scanned: r.reconcile.scannedObjects,
          orphans: r.reconcile.orphanObjects,
          missing: r.reconcile.missingVersions,
        }),
    },
  );

  const retryJob = useApiMutation(
    (jobId: string) => api(`/files/jobs/${encodeURIComponent(jobId)}/retry`, { method: "POST", body: {} }),
    {
      invalidate: [fileKeys.jobs, fileKeys.usage, fileKeys.all],
      success: t("files.jobRetried"),
    },
  );

  async function runExport(opts: { onlyVersionIds?: string[]; reuseDirectory?: boolean } = {}) {
    let dirHandle: DirectoryHandleLike | null = opts.reuseDirectory ? exportDirRef.current : null;
    if (!dirHandle && supportsDirectoryExport()) {
      try {
        dirHandle = await pickExportDirectory();
        if (!dirHandle) return; // Owner dismissed directory picker.
        exportDirRef.current = dirHandle;
      } catch {
        dirHandle = null;
      }
    }

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExporting(true);
    setExportProgress(null);
    setExportResult(null);
    try {
      const result = await exportCompleteFilesBackup({
        directoryHandle: dirHandle,
        onlyVersionIds: opts.onlyVersionIds,
        signal: controller.signal,
        onProgress: (done, total) => setExportProgress(`${done} / ${total}`),
      });
      setExportResult(result);
      if (result.mode === "limit_exceeded") {
        toast(t("files.exportBrowserLimitToast"), "error");
      } else if (result.cancelled) {
        toast(t("files.exportCancelled"), "error");
      } else if (result.failedVersions.length > 0 || result.missingVersions.length > 0) {
        toast(
          t("files.exportPartialSummary", {
            exported: result.exportedCount,
            failed: result.failedVersions.length,
            missing: result.missingVersions.length,
          }),
          "error",
        );
      } else {
        toast(t("files.backupExported", { count: result.exportedCount }));
      }
    } catch (error) {
      toast(errorMessage(error, t("common.somethingWentWrong")), "error");
    } finally {
      exportAbortRef.current = null;
      setExporting(false);
      setExportProgress(null);
    }
  }

  function cancelExport() {
    exportAbortRef.current?.abort();
  }

  function downloadMetadataManifestOnly() {
    if (!exportResult) return;
    const blob = new Blob([JSON.stringify(exportResult.manifest, null, 2)], { type: "application/json" });
    triggerBlobDownload(blob, "talorys-files-manifest.json");
  }

  async function onSelectManifest(file: File | undefined) {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      setStagedManifest(parsed);
      setStagedManifestName(file.name);
      toast(t("files.manifestLoaded"));
    } catch {
      toast(t("settings.invalidJsonFile"), "error");
    } finally {
      if (manifestInputRef.current) manifestInputRef.current.value = "";
    }
  }

  async function onRunImport(binaryFiles: File[]) {
    if (!stagedManifest) return;
    setImporting(true);
    try {
      const res = await importCompleteFilesBackup(stagedManifest, binaryFiles);
      const failed = res.binaries_failed.length;
      const conflicts = res.summary.conflicts.length;
      const incomplete = failed > 0 || conflicts > 0 || (binaryFiles.length > 0 && res.binaries_missing > 0);
      toast(
        t("files.backupImported", {
          files: res.summary.files_imported,
          binaries: res.binaries_restored,
          reused: res.binaries_reused,
          missing: res.binaries_missing,
          failed,
          conflicts,
        }),
        incomplete ? "error" : "success",
      );
      void qc.invalidateQueries({ queryKey: fileKeys.all });
      void qc.invalidateQueries({ queryKey: fileKeys.usage });
      void qc.invalidateQueries({ queryKey: fileKeys.jobs });
      void qc.invalidateQueries({ queryKey: ["folders"] });
      if (!incomplete) {
        setStagedManifest(null);
        setStagedManifestName(null);
      }
    } catch (error) {
      toast(errorMessage(error, t("common.somethingWentWrong")), "error");
    } finally {
      setImporting(false);
      if (objectsInputRef.current) objectsInputRef.current.value = "";
    }
  }

  if (cap.isLoading) {
    return (
      <Card>
        <div className="flex justify-center p-6">
          <Spinner />
        </div>
      </Card>
    );
  }

  const configured = !!cap.data?.configured;
  const filesEnabled = settings?.files.enabled ?? cap.data?.enabled ?? true;
  const u = usage.data;
  const storagePct = u ? Math.min(100, Math.round((u.storage.total_managed_bytes / Math.max(1, u.storage.limit_bytes)) * 100)) : 0;

  return (
    <section className="space-y-2">
      <h2 className="px-1 text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("files.settingsSection")}</h2>
      <Card>
        <div className="divide-y divide-border">
          {!configured ? (
            <div className="space-y-3 px-5 py-4 text-sm">
              <div className="flex items-center gap-2 font-medium text-fg">
                <HardDrive className="h-4 w-4 text-accent" />
                <span>{t("files.notConfiguredTitle")}</span>
              </div>
              <p className="text-xs leading-5 text-fg-muted">{t("files.notConfiguredSetupHint")}</p>
              <CopyCode>npx create-talorys@latest enable files</CopyCode>
              <p className="text-xs leading-5 text-fg-subtle">{t("files.r2BillingDisclosure")}</p>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{t("files.enableUploads")}</p>
                  <p className="mt-0.5 text-xs leading-5 text-fg-subtle">{t("files.enableUploadsHint")}</p>
                </div>
                <div className="flex justify-end">
                  <Switch
                    checked={filesEnabled}
                    disabled={updateFiles.isPending}
                    onChange={(enabled) => updateFiles.mutate({ enabled })}
                    label={t("files.enableUploads")}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 px-5 py-4">
                <div>
                  <p className="text-sm font-medium">{t("files.autoExtract")}</p>
                  <p className="mt-0.5 text-xs leading-5 text-fg-subtle">{t("files.autoExtractHint")}</p>
                </div>
                <Switch
                  checked={settings?.files.autoExtract ?? false}
                  disabled={!settings || !filesEnabled || updateFiles.isPending}
                  onChange={(autoExtract) => updateFiles.mutate({ autoExtract })}
                  label={t("files.autoExtract")}
                />
              </div>

              {u && (
                <div className="space-y-4 px-5 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-fg">
                      {t("files.storageMeter", {
                        used: formatBytes(u.storage.total_managed_bytes, locale),
                        limit: formatBytes(u.storage.limit_bytes, locale),
                      })}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {u.degraded && <Badge tone="danger">{t("files.degradedBadge")}</Badge>}
                      <Badge tone="warning">{t("settings.estimatesBadge")}</Badge>
                    </div>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${storagePct}%` }} />
                  </div>
                  <dl className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                    <div>
                      <dt className="text-fg-subtle">{t("files.committedBytes")}</dt>
                      <dd className="font-semibold tabular-nums">{formatBytes(u.storage.committed_bytes, locale)}</dd>
                    </div>
                    <div>
                      <dt className="text-fg-subtle">{t("files.reservedBytes")}</dt>
                      <dd className="font-semibold tabular-nums">{formatBytes(u.storage.reserved_bytes, locale)}</dd>
                    </div>
                    <div>
                      <dt className="text-fg-subtle">{t("files.cleanupBytes")}</dt>
                      <dd className="font-semibold tabular-nums">{formatBytes(u.storage.cleanup_bytes, locale)}</dd>
                    </div>
                    <div>
                      <dt className="text-fg-subtle">{t("files.indexBytes")}</dt>
                      <dd className="font-semibold tabular-nums">
                        {formatBytes(u.index.indexed_bytes, locale)} / {formatBytes(u.index.limit_bytes, locale)}
                      </dd>
                    </div>
                  </dl>

                  <dl className="grid grid-cols-2 gap-3 border-t border-border pt-3 text-xs sm:grid-cols-4">
                    <div>
                      <dt className="text-fg-subtle">{t("files.filesCountLabel")}</dt>
                      <dd className="font-medium tabular-nums">
                        {u.storage.file_count} / {u.storage.max_files}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-fg-subtle">{t("files.todayUploads")}</dt>
                      <dd className="font-medium tabular-nums">
                        {formatBytes(u.today.upload_bytes, locale)} / {formatBytes(u.today.upload_bytes_limit, locale)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-fg-subtle">{t("files.todayOps")}</dt>
                      <dd className="font-medium tabular-nums">
                        A: {u.today.class_a_ops} · B: {u.today.class_b_ops}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-fg-subtle">{t("files.todayProcessing")}</dt>
                      <dd className="font-medium tabular-nums">
                        {u.today.processing_jobs} / {u.today.processing_jobs_limit}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button size="sm" variant="outline" loading={runHealthCheck.isPending} onClick={() => runHealthCheck.mutate(undefined)}>
                      <ShieldCheck className="h-3.5 w-3.5" />
                      {t("files.checkStorageHealth")}
                    </Button>
                    <Button size="sm" variant="outline" loading={runReconcile.isPending} onClick={() => runReconcile.mutate(false)}>
                      <RefreshCw className="h-3.5 w-3.5" />
                      {t("files.reconcileStorage")}
                    </Button>
                    <a
                      href={u.dashboard_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ml-auto inline-flex items-center gap-1 text-xs text-accent hover:underline"
                    >
                      {t("files.openR2Dashboard")} <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>

                  {healthStatus && (
                    <p className={healthStatus.ok ? "text-xs text-success" : "text-xs text-danger"}>
                      {healthStatus.ok
                        ? t("files.healthOkLatency", { ms: healthStatus.latency_ms ?? 0 })
                        : healthStatus.error ?? t("files.healthFailed")}
                    </p>
                  )}

                  <p className="text-xs leading-5 text-fg-subtle">{t("files.r2BillingDisclosure")}</p>
                </div>
              )}

              {/* Complete Files Backup & Restore (bounded-memory streaming + CLI alternative) */}
              <div className="space-y-3 px-5 py-4">
                <div>
                  <p className="text-sm font-medium">{t("files.backupHeading")}</p>
                  <p className="mt-0.5 text-xs leading-5 text-fg-subtle">{t("files.backupHint")}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="outline" loading={exporting} onClick={() => void runExport()}>
                    <Download className="h-3.5 w-3.5" />
                    {exportProgress ? t("files.exportingProgress", { progress: exportProgress }) : t("files.exportComplete")}
                  </Button>
                  {exporting && (
                    <Button size="sm" variant="ghost" onClick={cancelExport}>
                      <Square className="h-3.5 w-3.5" />
                      {t("common.cancel")}
                    </Button>
                  )}
                  <input
                    ref={manifestInputRef}
                    type="file"
                    accept="application/json,.json"
                    className="hidden"
                    onChange={(e) => void onSelectManifest(e.target.files?.[0])}
                  />
                  <Button size="sm" variant="outline" onClick={() => manifestInputRef.current?.click()}>
                    <Upload className="h-3.5 w-3.5" />
                    {stagedManifestName ? stagedManifestName : t("files.selectManifest")}
                  </Button>
                  {stagedManifest !== null && (
                    <>
                      <input
                        ref={objectsInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => void onRunImport([...(e.target.files ?? [])])}
                      />
                      <Button
                        size="sm"
                        loading={importing}
                        disabled={!filesEnabled}
                        title={!filesEnabled ? t("files.uploadsDisabledBanner") : undefined}
                        onClick={() => objectsInputRef.current?.click()}
                      >
                        {t("files.restoreBinaries")}
                      </Button>
                      <Button size="sm" variant="ghost" loading={importing} onClick={() => void onRunImport([])}>
                        {t("files.restoreMetadataOnly")}
                      </Button>
                    </>
                  )}
                </div>

                {exportResult?.mode === "limit_exceeded" && exportResult.exceedsBrowserLimit && (
                  <div className="space-y-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-fg">
                    <p>
                      {t("files.exportBrowserLimitBody", {
                        size: formatBytes(exportResult.exceedsBrowserLimit.totalBytes, locale),
                        maxSize: formatBytes(exportResult.exceedsBrowserLimit.maxBytes, locale),
                        count: exportResult.exceedsBrowserLimit.fileCount,
                        maxCount: exportResult.exceedsBrowserLimit.maxFiles,
                      })}
                    </p>
                    <CopyCode>npx create-talorys@latest backup-files --out ./talorys-files-backup</CopyCode>
                    <div>
                      <Button size="sm" variant="outline" onClick={downloadMetadataManifestOnly}>
                        {t("files.downloadManifestOnly")}
                      </Button>
                    </div>
                  </div>
                )}

                {exportResult && exportResult.failedVersions.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                    <span>{t("files.exportFailedCount", { count: exportResult.failedVersions.length })}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={exporting}
                      onClick={() =>
                        void runExport({
                          onlyVersionIds: exportResult.failedVersions.map((f) => f.versionId),
                          reuseDirectory: true,
                        })
                      }
                    >
                      {t("files.retryFailedExport")}
                    </Button>
                  </div>
                )}

                <p className="text-xs leading-5 text-fg-subtle">{t("files.backupCliHint")}</p>
                <CopyCode>npx create-talorys@latest backup-files --out ./talorys-files-backup</CopyCode>
              </div>

              {/* Failed / pending jobs diagnostics */}
              {(jobs.data?.some((j) => j.status === "failed") ?? false) && (
                <div className="space-y-2 px-5 py-4">
                  <p className="text-xs font-semibold uppercase tracking-wider text-fg-subtle">{t("files.failedJobsHeading")}</p>
                  <ul className="space-y-1.5">
                    {jobs.data!
                      .filter((j) => j.status === "failed")
                      .slice(0, 5)
                      .map((j) => (
                        <li key={j.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-subtle px-3 py-2 text-xs">
                          <span className="truncate text-fg">
                            {j.kind} · {j.error_message ?? j.error_code ?? "Failed"}
                          </span>
                          <Button size="sm" variant="ghost" onClick={() => retryJob.mutate(j.id)} loading={retryJob.isPending}>
                            {t("common.retry")}
                          </Button>
                        </li>
                      ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      </Card>
    </section>
  );
}
