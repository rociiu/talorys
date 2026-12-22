import { ChevronRight, Home } from "lucide-react";
import { useI18n } from "../../lib/i18n";

export interface BreadcrumbFolder {
  id: string;
  name: string;
}

export function FolderBreadcrumb({
  path,
  onNavigate,
}: {
  path: readonly BreadcrumbFolder[];
  onNavigate: (folderId: string | null) => void;
}) {
  const { t } = useI18n();
  return (
    <nav aria-label={t("files.breadcrumbLabel")} className="flex flex-wrap items-center gap-1 text-sm">
      <button
        type="button"
        onClick={() => onNavigate(null)}
        aria-current={path.length === 0 ? "page" : undefined}
        className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 font-medium text-fg-muted transition-colors hover:bg-muted hover:text-fg"
      >
        <Home className="h-3.5 w-3.5" aria-hidden />
        <span>{t("files.rootFolder")}</span>
      </button>
      {path.map((folder, index) => {
        const current = index === path.length - 1;
        return (
          <span key={folder.id} className="inline-flex items-center gap-1">
            <ChevronRight className="h-3.5 w-3.5 text-fg-subtle" aria-hidden />
            <button
              type="button"
              onClick={() => onNavigate(folder.id)}
              aria-current={current ? "page" : undefined}
              className={
                current
                  ? "cursor-pointer rounded-md px-2 py-1 font-semibold text-fg"
                  : "cursor-pointer rounded-md px-2 py-1 font-medium text-fg-muted transition-colors hover:bg-muted hover:text-fg"
              }
            >
              {folder.name}
            </button>
          </span>
        );
      })}
    </nav>
  );
}
