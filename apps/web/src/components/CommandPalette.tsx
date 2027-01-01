import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import type { Settings } from "@talorys/shared";
import {
  AlertCircle,
  Brain,
  CalendarClock,
  CheckSquare,
  FileText,
  FolderKanban,
  HardDrive,
  House,
  Loader2,
  LogOut,
  type LucideIcon,
  MessageSquare,
  Moon,
  NotebookPen,
  Plus,
  Search,
  Settings as SettingsIcon,
  Sun,
  Webhook,
  X,
} from "lucide-react";
import { useConversations, useNotes, useProjects, useSetTheme } from "../hooks/queries";
import { useFileCapability, useFilesSearch } from "../hooks/files";
import { useSession } from "../hooks/session";
import { filterAndRankGroups, type RankableItem, type SearchGroupInput } from "../lib/commandSearch";
import { displayNoteTitle } from "../lib/noteTitle";
import { cn } from "../lib/utils";
import { useI18n } from "../lib/i18n";

interface CommandItem extends RankableItem {
  icon: LucideIcon;
  run: () => void;
}

/** Global Cmd/Ctrl+K quick switcher for pages, actions, notes, projects, and conversations. */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { logout } = useSession();
  const setTheme = useSetTheme();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const listboxId = `${baseId}-listbox`;

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 200);
    return () => clearTimeout(timer);
  }, [query]);

  // Reuse centralized query hooks & keys so searching for "palette" cannot collide with cache entries.
  const notes = useNotes(debouncedQuery, { enabled: open, staleTime: 30_000 });
  const projects = useProjects({ enabled: open, staleTime: 30_000 });
  const conversations = useConversations(debouncedQuery, { enabled: open, staleTime: 30_000 });
  const fileCap = useFileCapability();
  const filesEnabled = open && !!fileCap.data?.configured;
  const filesSearch = useFilesSearch(debouncedQuery, { enabled: filesEnabled, staleTime: 30_000 });

  const restorePreviousFocus = useCallback(() => {
    if (skipFocusRestoreRef.current) {
      skipFocusRestoreRef.current = false;
      previousFocusRef.current = null;
      return;
    }
    const target = previousFocusRef.current;
    previousFocusRef.current = null;
    if (target?.isConnected) {
      requestAnimationFrame(() => target.focus());
    }
  }, []);

  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      skipFocusRestoreRef.current = false;
      el.showModal();
      setQuery("");
      setDebouncedQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
    if (!open && el.open) {
      el.close();
      restorePreviousFocus();
    }
  }, [open, restorePreviousFocus]);

  const runNavigation = useCallback(
    (to: string, state?: Record<string, unknown>) => {
      skipFocusRestoreRef.current = true;
      onClose();
      navigate(to, state ? { state } : undefined);
    },
    [navigate, onClose],
  );

  const toggleTheme = useCallback(() => {
    const isDark = document.documentElement.classList.contains("dark");
    const next: Settings["theme"] = isDark ? "light" : "dark";
    setTheme.mutate(next);
    onClose();
  }, [onClose, setTheme]);

  const isDark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const isServerSynced = debouncedQuery === query.trim() && debouncedQuery.length > 0;

  const groups = useMemo<SearchGroupInput<CommandItem>[]>(() => {
    const actionItems: CommandItem[] = [
      {
        id: "act-task",
        label: t("command.newTask"),
        secondary: "add create todo task",
        icon: Plus,
        run: () => runNavigation("/tasks?new=1", { focusQuickAdd: Date.now() }),
      },
      { id: "act-chat", label: t("command.newChat"), secondary: "ask ai assistant", icon: MessageSquare, run: () => runNavigation("/chat") },
      { id: "act-auto", label: t("command.newAutomation"), secondary: "reminder schedule", icon: CalendarClock, run: () => runNavigation("/automations?new=1") },
      { id: "act-theme", label: t("command.toggleTheme"), secondary: "dark light mode appearance", icon: isDark ? Sun : Moon, run: toggleTheme },
      {
        id: "act-lock",
        label: t("nav.lock"),
        secondary: "logout sign out",
        icon: LogOut,
        run: () => {
          skipFocusRestoreRef.current = true;
          onClose();
          void logout();
        },
      },
    ];

    const pageItems: CommandItem[] = [
      { id: "nav-today", label: t("nav.today"), icon: House, run: () => runNavigation("/today") },
      { id: "nav-chat", label: t("nav.chat"), icon: MessageSquare, run: () => runNavigation("/chat") },
      { id: "nav-tasks", label: t("nav.tasks"), icon: CheckSquare, run: () => runNavigation("/tasks") },
      { id: "nav-projects", label: t("nav.projects"), icon: FolderKanban, run: () => runNavigation("/projects") },
      { id: "nav-notes", label: t("nav.notes"), icon: NotebookPen, run: () => runNavigation("/notes") },
      ...(fileCap.data?.configured
        ? [{ id: "nav-files", label: t("nav.files"), icon: HardDrive, run: () => runNavigation("/files") }]
        : []),
      { id: "nav-memory", label: t("nav.memory"), icon: Brain, run: () => runNavigation("/memory") },
      { id: "nav-automations", label: t("nav.automations"), icon: CalendarClock, run: () => runNavigation("/automations") },
      { id: "nav-events", label: t("nav.events"), icon: Webhook, run: () => runNavigation("/events") },
      { id: "nav-settings", label: t("nav.settings"), icon: SettingsIcon, run: () => runNavigation("/settings") },
    ];

    const projectItems: CommandItem[] = (projects.data ?? []).map((p) => ({
      id: `proj-${p.id}`,
      label: p.name,
      secondary: p.description,
      icon: FolderKanban,
      run: () => runNavigation(`/projects/${p.id}`),
    }));

    const noteItems: CommandItem[] = (notes.data ?? []).map((n) => ({
      id: `note-${n.id}`,
      label: displayNoteTitle(n.title, t),
      secondary: n.content,
      serverMatched: isServerSynced && !notes.isPlaceholderData,
      icon: NotebookPen,
      run: () => runNavigation(`/notes/${n.id}`),
    }));

    const chatItems: CommandItem[] = (conversations.data ?? []).map((c) => ({
      id: `chat-${c.id}`,
      label: c.title,
      serverMatched: isServerSynced && !conversations.isPlaceholderData,
      icon: MessageSquare,
      run: () => runNavigation(`/chat/${c.id}`),
    }));

    const fileItems: CommandItem[] = fileCap.data?.configured
      ? (filesSearch.data ?? []).map((f) => ({
          id: `file-${f.id}`,
          label: f.name,
          secondary: f.content_snippet ?? f.description,
          serverMatched: isServerSynced && !filesSearch.isPlaceholderData,
          icon: FileText,
          run: () => runNavigation(`/files/${f.id}`),
        }))
      : [];

    return [
      { id: "actions", title: t("command.groupActions"), items: actionItems, defaultLimit: 5, searchLimit: 5 },
      { id: "pages", title: t("command.groupPages"), items: pageItems, defaultLimit: 10, searchLimit: 5 },
      { id: "projects", title: t("command.groupProjects"), items: projectItems, defaultLimit: 4, searchLimit: 6 },
      ...(fileItems.length > 0 ? [{ id: "files", title: t("command.groupFiles"), items: fileItems, defaultLimit: 4, searchLimit: 6 }] : []),
      { id: "notes", title: t("command.groupNotes"), items: noteItems, defaultLimit: 4, searchLimit: 6 },
      { id: "chats", title: t("command.groupChats"), items: chatItems, defaultLimit: 4, searchLimit: 6 },
    ];
  }, [
    t,
    isDark,
    fileCap.data?.configured,
    filesSearch.data,
    filesSearch.isPlaceholderData,
    projects.data,
    notes.data,
    notes.isPlaceholderData,
    conversations.data,
    conversations.isPlaceholderData,
    isServerSynced,
    runNavigation,
    toggleTheme,
    onClose,
    logout,
  ]);

  const rankedGroups = useMemo(() => filterAndRankGroups(groups, query), [groups, query]);
  const flatItems = useMemo(() => rankedGroups.flatMap((g) => g.items), [rankedGroups]);
  const safeIndex = flatItems.length ? Math.min(activeIndex, flatItems.length - 1) : -1;
  const activeItem = safeIndex >= 0 ? flatItems[safeIndex] : undefined;
  const activeOptionId = activeItem ? `${baseId}-opt-${activeItem.id}` : undefined;

  const isSearching = open && (notes.isFetching || conversations.isFetching || projects.isLoading || (filesEnabled && filesSearch.isFetching));
  const hasLoadError = open && (notes.isError || conversations.isError || projects.isError);

  useEffect(() => {
    if (!open || !activeOptionId) return;
    document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest", behavior: "auto" });
  }, [open, activeOptionId]);

  // Keep a running index map for rendering grouped options with stable flat indices.
  const indexById = useMemo(() => new Map(flatItems.map((item, idx) => [item.id, idx])), [flatItems]);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Native dialog Escape triggers onCancel.
    <dialog
      ref={dialogRef}
      data-command-palette=""
      aria-labelledby={titleId}
      onClose={() => {
        // Ignore stale async `close` events queued by a prior el.close() if the dialog already reopened.
        if (open && !dialogRef.current?.open) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="fixed inset-x-0 top-4 bottom-auto mx-auto my-0 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-hidden rounded-2xl border border-border bg-surface p-0 text-fg shadow-2xl backdrop:bg-black/40 backdrop:backdrop-blur-[2px] sm:top-[12dvh] sm:max-h-[min(36rem,76dvh)]"
    >
      {open && (
        <div className="flex max-h-[inherit] flex-col animate-slide-up">
          <h2 id={titleId} className="sr-only">
            {t("command.trigger")}
          </h2>
          <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-fg-subtle" aria-hidden />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded={open}
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              aria-label={t("command.trigger")}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  if (flatItems.length) setActiveIndex((i) => (i + 1) % flatItems.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  if (flatItems.length) setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
                } else if (e.key === "Home") {
                  if (flatItems.length) {
                    e.preventDefault();
                    setActiveIndex(0);
                  }
                } else if (e.key === "End") {
                  if (flatItems.length) {
                    e.preventDefault();
                    setActiveIndex(flatItems.length - 1);
                  }
                } else if (e.key === "Tab") {
                  e.preventDefault();
                } else if (e.key === "Enter") {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (activeItem) {
                    e.preventDefault();
                    activeItem.run();
                  }
                }
              }}
              placeholder={t("command.placeholder")}
              className="w-full bg-transparent text-[15px] text-fg placeholder:text-fg-subtle focus:outline-none"
            />
            {isSearching && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-fg-subtle" aria-label={t("common.loading")} />}
            <button
              type="button"
              onClick={onClose}
              aria-label={t("common.close")}
              className="shrink-0 cursor-pointer rounded-md p-1 text-fg-subtle hover:bg-muted hover:text-fg sm:hidden"
            >
              <X className="h-4 w-4" />
            </button>
            <kbd className="hidden rounded border border-border bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle sm:inline">ESC</kbd>
          </div>
          {hasLoadError && (
            <div role="status" className="flex shrink-0 items-center gap-2 border-b border-border bg-danger-soft/50 px-4 py-2 text-xs text-danger">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>{t("command.loadError")}</span>
            </div>
          )}
          <div id={listboxId} role="listbox" aria-label={t("command.results")} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-2">
            {rankedGroups.length === 0 ? (
              <p className="px-3 py-8 text-center text-sm text-fg-subtle">
                {isSearching ? t("common.loading") : t("command.empty")}
              </p>
            ) : (
              rankedGroups.map((group) => {
                const groupLabelId = `${baseId}-grp-${group.id}`;
                return (
                  <div key={group.id} role="group" aria-labelledby={groupLabelId} className="mb-2 last:mb-0">
                    <p id={groupLabelId} role="presentation" className="px-2.5 py-1 text-[11px] font-medium uppercase tracking-wider text-fg-subtle">
                      {group.title}
                    </p>
                    {group.items.map((item) => {
                      const Icon = item.icon;
                      const idx = indexById.get(item.id) ?? 0;
                      const active = idx === safeIndex;
                      const optionId = `${baseId}-opt-${item.id}`;
                      return (
                        // biome-ignore lint/a11y/useKeyWithClickEvents: The combobox handles arrows and Enter through aria-activedescendant.
                        <div
                          key={item.id}
                          id={optionId}
                          role="option"
                          aria-selected={active}
                          tabIndex={-1}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => item.run()}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
                            active ? "bg-accent-soft font-medium text-accent" : "text-fg hover:bg-subtle",
                          )}
                        >
                          <Icon className="h-4 w-4 shrink-0" aria-hidden />
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        </div>
                      );
                    })}
                  </div>
                );
              })
            )}
          </div>
          <div className="hidden border-t border-border px-4 py-2 text-[11px] text-fg-subtle sm:block">
            {t("command.hint")}
          </div>
        </div>
      )}
    </dialog>
  );
}
