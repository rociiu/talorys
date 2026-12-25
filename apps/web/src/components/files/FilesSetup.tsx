import { R2_DASHBOARD_URL } from "@talorys/shared";
import { ExternalLink, HardDrive } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { CloudflareSetup } from "./CloudflareSetup";
import { CopyCode } from "../ui";

export function FilesSetup({ configured }: { configured: boolean }) {
  const { t } = useI18n();
  return (
    <div className="space-y-3">
      <h3 className="flex items-center gap-2 text-sm font-medium text-fg">
        <HardDrive className="h-4 w-4 text-accent" />
        {t(configured ? "files.healthFailed" : "files.enableFiles")}
      </h3>
      <div className="space-y-1 text-sm leading-5 text-fg-muted">
        <p>{t("files.r2BillingDisclosure")}</p>
        {!configured && <p>{t("files.skipSetup")}</p>}
      </div>
      <ol className="list-decimal space-y-3 pl-5 text-sm leading-6 text-fg-muted marker:font-medium marker:text-fg">
        <li className="space-y-1 pl-1">
          <p className="font-medium text-fg">{t("files.activateStep")}</p>
          <p>{t("files.activateR2")}</p>
          <a
            href={R2_DASHBOARD_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1 font-medium text-accent-fg hover:opacity-90"
          >
            {t("files.openR2Dashboard")} <ExternalLink aria-hidden className="h-3.5 w-3.5" />
          </a>
        </li>
        <li className="space-y-2 pl-1">
          {configured ? (
            <p>{t("files.checkBucket")}</p>
          ) : (
            <>
              <p className="font-medium text-fg">{t("files.connectStep")}</p>
              <CloudflareSetup
                fallback={
                  <>
                    <p>{t("files.notConfiguredSetupHint")}</p>
                    <CopyCode className="[&_code]:whitespace-normal [&_code]:break-words">npx create-talorys@latest enable files</CopyCode>
                    <InstallationHelp />
                  </>
                }
              />
            </>
          )}
        </li>
        <li className="pl-1">
          <p className="font-medium text-fg">{t("files.verifyStep")}</p>
          {t("files.verifySetup")}
        </li>
      </ol>
    </div>
  );
}

export function InstallationHelp() {
  const { t } = useI18n();
  return (
    <details className="text-xs leading-5 text-fg-muted">
      <summary className="cursor-pointer font-medium text-accent">{t("files.setupHelp")}</summary>
      <p className="mt-2">{t("files.findFolder")}</p>
      <p className="mt-2">{t("files.tokenHelp")}</p>
      <p className="mt-2">{t("files.standaloneSetup")}</p>
    </details>
  );
}
