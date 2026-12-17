import { BellOff, Check, Trash2 } from "lucide-react";
import { Button, Drawer, EmptyState, Spinner } from "./ui";
import { Markdown } from "./Markdown";
import { keys, useApiMutation, useNotifications } from "../hooks/queries";
import { api } from "../lib/api";
import { cn, relativeTime } from "../lib/utils";
import { useI18n } from "../lib/i18n";

/** In-app notification center for reminders and automation results. */
export function NotificationCenter({ open, onClose }: { open: boolean; onClose: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const { data, isLoading } = useNotifications();
  const markRead = useApiMutation((id?: string) => api("/notifications/read", { method: "POST", body: id ? { id } : {} }), {
    invalidate: [keys.notifications],
  });
  const remove = useApiMutation((id: string) => api(`/notifications/${id}`, { method: "DELETE" }), { invalidate: [keys.notifications] });

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t("notifications.title")}
      side="right"
      footer={
        (data?.unread ?? 0) > 0 ? (
          <Button variant="outline" size="sm" onClick={() => markRead.mutate(undefined)} loading={markRead.isPending && markRead.variables === undefined}>
            {t("notifications.markAllRead")}
          </Button>
        ) : undefined
      }
    >
      {isLoading ? (
        <div className="flex justify-center py-10">
          <Spinner />
        </div>
      ) : !data?.notifications.length ? (
        <EmptyState icon={<BellOff className="h-8 w-8" />} title={t("notifications.empty")}>
          {t("notifications.emptyHint")}
        </EmptyState>
      ) : (
        <ul className="-mx-2 divide-y divide-border">
          {data.notifications.map((n) => {
            const marking = markRead.isPending && markRead.variables === n.id;
            const deleting = remove.isPending && remove.variables === n.id;
            return (
              <li key={n.id} className={cn("group flex gap-3 rounded-lg px-2 py-3 transition-colors hover:bg-subtle/70", !n.read_at && "bg-accent-soft/60")}>
                <span className={cn("mt-2 h-2 w-2 shrink-0 rounded-full", n.read_at ? "bg-transparent" : "bg-accent")} aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    {n.read_at ? (
                      <p className="min-w-0 break-words font-medium text-fg">{n.title}</p>
                    ) : (
                      <button
                        type="button"
                        disabled={marking}
                        onClick={() => markRead.mutate(n.id)}
                        className="min-w-0 cursor-pointer break-words text-left font-medium text-fg transition-colors hover:text-accent disabled:opacity-50"
                        title={t("notifications.markRead")}
                      >
                        {n.title}
                      </button>
                    )}
                    <time className="shrink-0 text-xs text-fg-subtle">{relativeTime(n.created_at, i18n)}</time>
                  </div>
                  <div className="mt-1 text-sm text-fg-muted">
                    <Markdown content={n.body} compact />
                  </div>
                </div>
                <div className="flex shrink-0 items-start gap-0.5 self-start">
                  {!n.read_at && (
                    <button
                      type="button"
                      disabled={marking}
                      onClick={() => markRead.mutate(n.id)}
                      className="cursor-pointer rounded p-1 text-fg-subtle opacity-100 transition-opacity hover:bg-accent-soft hover:text-accent disabled:opacity-50 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
                      aria-label={t("notifications.markRead")}
                      title={t("notifications.markRead")}
                    >
                      <Check className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => remove.mutate(n.id)}
                    className="cursor-pointer rounded p-1 text-fg-subtle opacity-100 transition-opacity hover:bg-danger-soft hover:text-danger disabled:opacity-50 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
                    aria-label={t("notifications.delete")}
                    title={t("notifications.delete")}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Drawer>
  );
}
