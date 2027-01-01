import { DEFAULT_FILE_SETTINGS, FILE_LIMITS, type FileSettings } from "@talorys/shared";
import { useId, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { Button, Input } from "../ui";

const GB = 1_000_000_000;
const fields = [
  { key: "maxStorageBytes", label: "files.limitStorage", min: 10 * 1024 * 1024 / GB, max: FILE_LIMITS.maxStorageBytesCeiling / GB },
  // Even the first upload needs two operations beyond reserved cleanup capacity.
  { key: "maxClassAOpsPerDay", label: "files.limitA", min: FILE_LIMITS.cleanupOpReserve + 2, max: FILE_LIMITS.maxClassAOpsPerDayCeiling },
  { key: "maxClassBOpsPerDay", label: "files.limitB", min: 500, max: FILE_LIMITS.maxClassBOpsPerDayCeiling },
  { key: "maxProcessingJobsPerDay", label: "files.limitJobs", min: 0, max: FILE_LIMITS.maxProcessingJobsPerDayCeiling },
] as const;

function values(settings: FileSettings) {
  return {
    maxStorageBytes: String(settings.maxStorageBytes / GB),
    maxClassAOpsPerDay: String(settings.maxClassAOpsPerDay),
    maxClassBOpsPerDay: String(settings.maxClassBOpsPerDay),
    maxProcessingJobsPerDay: String(settings.maxProcessingJobsPerDay),
  };
}

export function StorageLimits({ settings, pending, onSave }: {
  settings: FileSettings;
  pending: boolean;
  onSave: (patch: Partial<FileSettings>, saved: () => void) => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const [draft, setDraft] = useState<ReturnType<typeof values> | null>(null);
  const current = values(settings);
  const inputs = draft ?? current;
  return (
    <details className="px-5 py-4">
      <summary className="cursor-pointer text-sm font-medium">{t("files.advanced")}</summary>
      <form className="mt-3 space-y-3" onSubmit={(event) => {
        event.preventDefault();
        onSave({
          maxStorageBytes: Math.round(Number(inputs.maxStorageBytes) * GB),
          maxClassAOpsPerDay: Number(inputs.maxClassAOpsPerDay),
          maxClassBOpsPerDay: Number(inputs.maxClassBOpsPerDay),
          maxProcessingJobsPerDay: Number(inputs.maxProcessingJobsPerDay),
        }, () => setDraft(null));
      }}>
        <p className="text-xs leading-5 text-fg-muted">{t("files.limitHint", { count: FILE_LIMITS.cleanupOpReserve })}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {fields.map(({ key, label, min, max }) => (
            <label htmlFor={id + key} key={key} className="min-w-0 space-y-1 text-sm">
              <span>{t(label)}</span>
              <Input id={id + key} type="number" required min={min} max={max} step={key === "maxStorageBytes" ? "any" : 1}
                disabled={pending} value={inputs[key]} onChange={(e) => setDraft({ ...inputs, [key]: e.target.value })} />
              <span className="block text-xs tabular-nums text-fg-subtle">
                {key === "maxStorageBytes" ? "10 MiB" : min.toLocaleString(locale)} – {max.toLocaleString(locale)}{key === "maxStorageBytes" && " GB"}
              </span>
            </label>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={!fields.some(({ key }) => current[key] !== inputs[key])} loading={pending}>
            {t("common.save")}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setDraft(values(DEFAULT_FILE_SETTINGS))}>
            {t("files.defaults")}
          </Button>
        </div>
      </form>
    </details>
  );
}
