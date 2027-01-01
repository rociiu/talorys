import { lazy, Suspense, useEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router";
import {
  Bell,
  Brain,
  CalendarClock,
  CheckSquare,
  FolderKanban,
  HardDrive,
  House,
  LayoutGrid,
  LogOut,
  type LucideIcon,
  MessageSquare,
  NotebookPen,
  Search,
  Settings,
  Webhook,
} from "lucide-react";
import { CommandPalette } from "./CommandPalette";
import { ErrorBoundary } from "./ErrorBoundary";
import { Logo } from "./Logo";

import { Drawer } from "./ui";
import { useKeyboardOpenFlag } from "../hooks/keyboard";
import { usePageTitle } from "../hooks/pageTitle";
import { useSession } from "../hooks/session";
import { useNotifications, useSettings } from "../hooks/queries";
import { useFileCapability } from "../hooks/files";
import { cn } from "../lib/utils";
import { type MessageKey, useI18n } from "../lib/i18n";

const NotificationCenter = lazy(() => import("./NotificationCenter").then((m) => ({ default: m.NotificationCenter })));

type NavKey = Extract<MessageKey, `nav.${string}`>;

interface NavItem {
  to: string;
  label: NavKey;
  mobileLabel?: NavKey;
  icon: LucideIcon;
  group?: "primary" | "workspace" | "automate";
  mobilePrimary?: boolean;
}

const NAV: readonly NavItem[] = [
  { to: "/today", label: "nav.today", icon: House, group: "primary", mobilePrimary: true },
  { to: "/chat", label: "nav.chat", icon: MessageSquare, group: "primary", mobilePrimary: true },
  { to: "/tasks", label: "nav.tasks", icon: CheckSquare, group: "workspace", mobilePrimary: true },
  { to: "/projects", label: "nav.projects", icon: FolderKanban, group: "workspace" },
  { to: "/notes", label: "nav.notes", icon: NotebookPen, group: "workspace", mobilePrimary: true },
  { to: "/files", label: "nav.files", icon: HardDrive, group: "workspace" },
  { to: "/memory", label: "nav.memory", icon: Brain, group: "automate" },
  { to: "/automations", label: "nav.automations", mobileLabel: "nav.automationsShort", icon: CalendarClock, group: "automate" },
  { to: "/events", label: "nav.events", icon: Webhook, group: "automate" },
];

const SIDEBAR_GROUPS: readonly { id: NonNullable<NavItem["group"]>; title?: NavKey }[] = [
  { id: "primary" },
  { id: "workspace", title: "nav.groupWorkspace" },
  { id: "automate", title: "nav.groupAutomate" },
];

export function AppShell() {
  const { t } = useI18n();
  const { logout } = useSession();
  const settings = useSettings();
  const notifications = useNotifications();
  const fileCap = useFileCapability();
  const visibleNav = NAV.filter((item) => item.to !== "/files" || fileCap.data?.configured);

  const [notifOpen, setNotifOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  useKeyboardOpenFlag();
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        // Do not hijack Cmd/Ctrl+K while another modal dialog or drawer is open.
        if (document.querySelector("dialog[open]:not([data-command-palette])")) return;
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  useEffect(() => {
    if (!moreOpen || typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) setMoreOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [moreOpen]);
  const location = useLocation();
  const navigate = useNavigate();
  // A clicked notification asks this window to open the conversation it is about.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "talorys.navigate" && typeof event.data.path === "string") navigate(event.data.path);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [navigate]);
  const unread = notifications.data?.unread ?? 0;
  const agentName = settings.data?.agentName ?? "Talorys";
  const isChat = location.pathname.startsWith("/chat");
  // Chat titles itself after the open conversation.
  const section = location.pathname.startsWith("/settings") ? "nav.settings" : NAV.find((n) => location.pathname.startsWith(n.to))?.label;
  usePageTitle(isChat || !section ? null : t(section));

  const mobilePrimaryItems = visibleNav.filter((item) => item.mobilePrimary);
  const mobileMoreItems = visibleNav.filter((item) => !item.mobilePrimary);
  const moreActive =
    mobileMoreItems.some((item) => location.pathname.startsWith(item.to)) || location.pathname.startsWith("/settings");

  const bell = (
    <button
      type="button"
      onClick={() => setNotifOpen(true)}
      className="relative cursor-pointer rounded-lg p-2 text-fg-muted transition-colors hover:bg-muted hover:text-fg"
      aria-label={unread ? t("notifications.titleUnread", { count: unread }) : t("notifications.title")}
    >
      <Bell className="h-[18px] w-[18px]" />
      {unread > 0 && (
        <span className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold text-accent-fg">
          {unread > 9 ? "9+" : unread}
        </span>
      )}
    </button>
  );

  return (
    <div className="flex h-full">
      {/* Desktop sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-border bg-subtle md:flex">
        <div className="flex h-14 items-center justify-between px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <Logo />
            <span className="truncate text-[15px] font-semibold tracking-tight">{agentName}</span>
          </div>
          {bell}
        </div>
        <div className="px-3 pb-2">
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs text-fg-subtle transition-colors hover:border-border-strong hover:text-fg"
          >
            <Search className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="flex-1 truncate text-left">{t("command.trigger")}</span>
            <kbd className="rounded border border-border bg-subtle px-1 py-0.5 font-mono text-[10px]">⌘K</kbd>
          </button>
        </div>
        <nav className="scrollbar-thin flex-1 overflow-y-auto px-3 py-2" aria-label={t("nav.main")}>
          {SIDEBAR_GROUPS.map((group, idx) => {
            const items = visibleNav.filter((item) => item.group === group.id);
            return (
              <div key={group.id} className={cn(idx > 0 && "mt-5")}>
                {group.title && (
                  <p className="mb-1 px-3 text-[11px] font-medium uppercase tracking-wider text-fg-subtle">
                    {t(group.title)}
                  </p>
                )}
                <div className="space-y-0.5">
                  {items.map(({ to, label, icon: Icon }) => (
                    <NavLink
                      key={to}
                      to={to}
                      className={({ isActive }) =>
                        cn(
                          "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                          isActive ? "bg-surface text-fg shadow-sm ring-1 ring-border" : "text-fg-muted hover:bg-muted hover:text-fg",
                        )
                      }
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      {t(label)}
                    </NavLink>
                  ))}
                </div>
              </div>
            );
          })}
        </nav>
        <div className="space-y-0.5 border-t border-border px-3 py-3">
          <NavLink
            to="/settings"
            className={({ isActive }) =>
              cn(
                "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                isActive ? "bg-surface text-fg shadow-sm ring-1 ring-border" : "text-fg-muted hover:bg-muted hover:text-fg",
              )
            }
          >
            <Settings className="h-4 w-4" />
            {t("nav.settings")}
          </NavLink>
          <button
            type="button"
            onClick={() => void logout()}
            className="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-fg-muted transition-colors hover:bg-muted hover:text-fg"
          >
            <LogOut className="h-4 w-4" />
            {t("nav.lock")}
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile top bar */}
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-border bg-surface/80 px-4 backdrop-blur md:hidden">
          <div className="flex items-center gap-2">
            <Logo className="h-6 w-6" />
            <span className="font-semibold tracking-tight">{agentName}</span>
          </div>
          <div className="flex items-center">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="cursor-pointer rounded-lg p-2 text-fg-muted hover:bg-muted hover:text-fg"
              aria-label={t("command.trigger")}
            >
              <Search className="h-[18px] w-[18px]" />
            </button>
            {bell}
            <NavLink to="/settings" className="rounded-lg p-2 text-fg-muted hover:bg-muted" aria-label={t("nav.settings")}>
              <Settings className="h-[18px] w-[18px]" />
            </NavLink>
          </div>
        </header>

        <main className={cn("min-h-0 flex-1", isChat ? "overflow-hidden" : "overflow-y-auto pb-20 md:pb-0")}>
          <ErrorBoundary resetKey={location.pathname}>
            <Outlet />
          </ErrorBoundary>
        </main>

        {/* Mobile bottom navigation (5 thumb-friendly slots) */}
        <nav
          aria-label={t("nav.main")}
          className="mobile-nav fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-border bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden"
        >
          {mobilePrimaryItems.map(({ to, label, mobileLabel, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                cn("flex flex-col items-center gap-1 py-2 text-[11px] font-medium transition-colors", isActive ? "text-accent" : "text-fg-subtle")
              }
            >
              <Icon className="h-5 w-5" />
              <span className="truncate">{t(mobileLabel ?? label)}</span>
            </NavLink>
          ))}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            aria-expanded={moreOpen}
            className={cn(
              "flex cursor-pointer flex-col items-center gap-1 py-2 text-[11px] font-medium transition-colors",
              moreActive || moreOpen ? "text-accent" : "text-fg-subtle",
            )}
          >
            <LayoutGrid className="h-5 w-5" />
            <span className="truncate">{t("nav.more")}</span>
          </button>
        </nav>
      </div>

      <Drawer open={moreOpen} onClose={() => setMoreOpen(false)} title={t("nav.more")} side="bottom">
        <div className="grid grid-cols-2 gap-2">
          {mobileMoreItems.map(({ to, label, icon: Icon }) => {
            const active = location.pathname.startsWith(to);
            return (
              <NavLink
                key={to}
                to={to}
                onClick={() => setMoreOpen(false)}
                className={cn(
                  "flex items-center gap-3 rounded-xl border px-3.5 py-3 text-sm font-medium transition-colors",
                  active
                    ? "border-accent/40 bg-accent-soft text-accent"
                    : "border-border bg-bg text-fg hover:bg-subtle",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{t(label)}</span>
              </NavLink>
            );
          })}
          <NavLink
            to="/settings"
            onClick={() => setMoreOpen(false)}
            className={({ isActive }) =>
              cn(
                "flex items-center gap-3 rounded-xl border px-3.5 py-3 text-sm font-medium transition-colors",
                isActive
                  ? "border-accent/40 bg-accent-soft text-accent"
                  : "border-border bg-bg text-fg hover:bg-subtle",
              )
            }
          >
            <Settings className="h-4 w-4 shrink-0" />
            <span className="truncate">{t("nav.settings")}</span>
          </NavLink>
          <button
            type="button"
            onClick={() => {
              setMoreOpen(false);
              void logout();
            }}
            className="flex cursor-pointer items-center gap-3 rounded-xl border border-border bg-bg px-3.5 py-3 text-sm font-medium text-fg-muted transition-colors hover:bg-subtle hover:text-fg"
          >
            <LogOut className="h-4 w-4 shrink-0" />
            <span className="truncate">{t("nav.lock")}</span>
          </button>
        </div>
      </Drawer>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
      {notifOpen && <Suspense fallback={null}><NotificationCenter open onClose={() => setNotifOpen(false)} /></Suspense>}
    </div>
  );
}
