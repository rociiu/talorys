import { useEffect, useRef, useState } from "react";
import { Download } from "lucide-react";
import { useToast, errorMessage } from "../hooks/toast";
import { downloadBackup } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { Button } from "./ui";

function downloadJson(json: Blob, filename: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(json);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function BackupDownload() {
  const { t } = useI18n();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<Blob[] | null>([]);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function prepare() {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFiles([]);
    try {
      const parts = await downloadBackup(controller.signal);
      if (controller.signal.aborted) return;
      if (parts?.length === 1) downloadJson(parts[0]!, "talorys-backup.json");
      else setFiles(parts);
    } catch (error) {
      if (!controller.signal.aborted) toast(errorMessage(error, t("common.somethingWentWrong")), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button variant="outline" className="w-full" loading={busy} onClick={prepare}>
        <Download className="h-4 w-4" /> {t("settings.downloadBackup")}
      </Button>
      {files === null ? (
        <div role="alert" className="text-sm text-danger">
          {t("settings.backupIndivisible")}{" "}
          <a className="underline" href="/api/export" download="talorys-archive.json">{t("settings.downloadArchive")}</a>
        </div>
      ) : files.length > 0 && (
        <>
          <p role="status" className="text-sm text-fg-muted">{t("settings.backupParts")}</p>
          {files.map((file, i) => {
            const part = String(i + 1).padStart(String(files.length).length, "0");
            const name = `talorys-backup-${part}-of-${files.length}.json`;
            return <Button key={name} variant="outline" className="w-full" onClick={() => downloadJson(file, name)}>{name}</Button>;
          })}
        </>
      )}
    </div>
  );
}
