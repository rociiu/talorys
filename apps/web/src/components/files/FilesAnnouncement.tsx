import { ArrowRight, FolderOpen, X } from "lucide-react";
import { Link } from "react-router";
import { useDismissibleNotice } from "../../hooks/dismissibleNotice";
import { useFileCapability } from "../../hooks/files";
import { useI18n } from "../../lib/i18n";

export function FilesAnnouncement() {
  const { visible, dismiss } = useDismissibleNotice("talorys.files.announcement.v1.dismissed");
  return visible ? <FilesNotice onDismiss={dismiss} /> : null;
}

function FilesNotice({ onDismiss }: { onDismiss: () => void }) {
  const { t } = useI18n();
  const { data } = useFileCapability();
  const needsSetup = data?.configured === false || data?.degraded;
  return (
    <section aria-labelledby="files-announcement" className="flex items-start gap-3 rounded-xl border border-accent/20 bg-accent-soft px-4 py-3">
      <FolderOpen aria-hidden className="mt-1 h-5 w-5 shrink-0 text-accent" />
      <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div>
          <h2 id="files-announcement" className="text-sm font-semibold">{t("today.filesTitle")}</h2>
          <p className="mt-0.5 text-sm leading-5 text-fg-muted">{t("today.filesBody")}</p>
        </div>
        <Link
          to={needsSetup ? "/settings?tab=Integrations" : "/files"}
          className="inline-flex w-fit shrink-0 items-center gap-1 py-1 text-sm font-medium text-accent hover:underline"
        >
          {t(data?.degraded ? "files.openSettings" : needsSetup ? "files.enableFiles" : "files.openLibrary")}
          <ArrowRight aria-hidden className="h-4 w-4" />
        </Link>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("today.dismissFiles")}
        className="-mr-2 -mt-1 cursor-pointer rounded-lg p-2 text-fg-muted hover:bg-surface hover:text-fg"
      >
        <X aria-hidden className="h-4 w-4" />
      </button>
    </section>
  );
}
