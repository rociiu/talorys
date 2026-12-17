import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Conversation, Note, Project, Settings } from "@talorys/shared";
import {
  Brain,
  CalendarClock,
  CheckSquare,
  FolderKanban,
  House,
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
} from "lucide-react";
import { keys, useApiMutation } from "../hooks/queries";
import { useSession } from "../hooks/session";
import { api } from "../lib/api";
import { displayNoteTitle } from "../lib/noteTitle";
import { applyTheme } from "../lib/theme";
import { cn } from "../lib/utils";
import { useI18n } from "../lib/i18n";

interface CommandItem {
  id: string;
  group: string;
  label: string;
  keywords?: string;
  icon: LucideIcon;
  run: () => void;
}

/** Global Cmd/Ctrl+K quick switcher for pages, actions, notes, projects, and recent chats. */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { logout } = useSession();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const notes = useQuery({
    queryKey: ["notes", "palette"],
    queryFn: () => api<{ notes: Note[] }>("/notes").then((r) => r.notes),
    enabled: open,
    staleTime: 30_000,
  });
  const projects = useQuery({
    queryKey: keys.projects,
    queryFn: () => api<{ projects: Project[] }>("/projects").then((r) => r.projects),
    enabled: open,
    staleTime: 30_000,
  });
  const conversations = useQuery({
    queryKey: ["conversations", "palette"],
    queryFn: () => api<{ conversations: Conversation[] }>("/conversations").then((r) => r.conversations),
    enabled: open,
    staleTime: 30_000,
  });

  const saveTheme = useApiMutation(
    (theme: Settings["theme"]) => api<{ settings: Settings }>("/settings", { method: "PATCH", body: { theme } }),
    {
      quiet: true,
      onSuccess: (r) => qc.setQueryData(keys.settings, r.settings),
    },
  );

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      setQuery("");
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
    if (!open && el.open) el.close();
  }, [open]);

  const go = (to: string) => {
    onClose();
    navigate(to);
  };

  const toggleTheme = () => {
    const isDark = document.documentElement.classList.contains("dark");
    const next: Settings["theme"] = isDark ? "light" : "dark";
    applyTheme(next);
    saveTheme.mutate(next);
    onClose();
  };

  const isDark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");

  const items = useMemo<CommandItem[]>(() => {
    const actionsGroup = t("command.groupActions");
    const pagesGroup = t("command.groupPages");
    const projectsGroup = t("command.groupProjects");
    const notesGroup = t("command.groupNotes");
    const chatsGroup = t("command.groupChats");

    const list: CommandItem[] = [
      { id: "act-task", group: actionsGroup, label: t("command.newTask"), keywords: "add create todo", icon: Plus, run: () => go("/tasks?new=1") },
      { id: "act-chat", group: actionsGroup, label: t("command.newChat"), keywords: "ask ai assistant", icon: MessageSquare, run: () => go("/chat") },
      { id: "act-auto", group: actionsGroup, label: t("command.newAutomation"), keywords: "reminder schedule", icon: CalendarClock, run: () => go("/automations?new=1") },
      { id: "act-theme", group: actionsGroup, label: t("command.toggleTheme"), keywords: "dark light mode appearance", icon: isDark ? Sun : Moon, run: toggleTheme },
      {
        id: "act-lock",
        group: actionsGroup,
        label: t("nav.lock"),
        keywords: "logout sign out",
        icon: LogOut,
        run: () => {
          onClose();
          void logout();
        },
      },

      { id: "nav-today", group: pagesGroup, label: t("nav.today"), icon: House, run: () => go("/today") },
      { id: "nav-chat", group: pagesGroup, label: t("nav.chat"), icon: MessageSquare, run: () => go("/chat") },
      { id: "nav-tasks", group: pagesGroup, label: t("nav.tasks"), icon: CheckSquare, run: () => go("/tasks") },
      { id: "nav-projects", group: pagesGroup, label: t("nav.projects"), icon: FolderKanban, run: () => go("/projects") },
      { id: "nav-notes", group: pagesGroup, label: t("nav.notes"), icon: NotebookPen, run: () => go("/notes") },
      { id: "nav-memory", group: pagesGroup, label: t("nav.memory"), icon: Brain, run: () => go("/memory") },
      { id: "nav-automations", group: pagesGroup, label: t("nav.automations"), icon: CalendarClock, run: () => go("/automations") },
      { id: "nav-events", group: pagesGroup, label: t("nav.events"), icon: Webhook, run: () => go("/events") },
      { id: "nav-settings", group: pagesGroup, label: t("nav.settings"), icon: SettingsIcon, run: () => go("/settings") },
    ];

    for (const p of (projects.data ?? []).slice(0, 8)) {
      list.push({ id: `proj-${p.id}`, group: projectsGroup, label: p.name, keywords: p.description, icon: FolderKanban, run: () => go(`/projects/${p.id}`) });
    }
    for (const n of (notes.data ?? []).slice(0, 8)) {
      list.push({ id: `note-${n.id}`, group: notesGroup, label: displayNoteTitle(n.title, t), keywords: n.content.slice(0, 120), icon: NotebookPen, run: () => go(`/notes/${n.id}`) });
    }
    for (const c of (conversations.data ?? []).slice(0, 6)) {
      list.push({ id: `chat-${c.id}`, group: chatsGroup, label: c.title, icon: MessageSquare, run: () => go(`/chat/${c.id}`) });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, isDark, projects.data, notes.data, conversations.data]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 14);
    return items
      .filter((item) => item.label.toLowerCase().includes(q) || item.group.toLowerCase().includes(q) || item.keywords?.toLowerCase().includes(q))
      .slice(0, 20);
  }, [items, query]);

  const safeIndex = filtered.length ? Math.min(activeIndex, filtered.length - 1) : 0;

  const grouped = useMemo(() => {
    const map = new Map<string, { item: CommandItem; index: number }[]>();
    filtered.forEach((item, index) => {
      const arr = map.get(item.group) ?? [];
      arr.push({ item, index });
      map.set(item.group, arr);
    });
    return [...map.entries()];
  }, [filtered]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={() => {
        if (open) onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="mx-auto mt-[12vh] mb-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-border bg-surface p-0 text-fg shadow-2xl backdrop:bg-black/40 backdrop:backdrop-blur-[2px]"
    >
      {open && (
        <div className="animate-slide-up">
          <h2 id={titleId} className="sr-only">{t("command.trigger")}</h2>
          <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-fg-subtle" aria-hidden />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveIndex((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
                } else if (e.key === "Enter" && filtered[safeIndex]) {
                  e.preventDefault();
                  filtered[safeIndex].run();
                }
              }}
              placeholder={t("command.placeholder")}
              aria-label={t("command.trigger")}
              className="w-full bg-transparent text-[15px] text-fg placeholder:text-fg-subtle focus:outline-none"
            />
            <kbd className="hidden rounded border border-border bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle sm:inline">ESC</kbd>
          </div>
          <div className="scrollbar-thin max-h-[55vh] overflow-y-auto p-2">
            {grouped.length === 0 ? (
              <p className="px-3 py-8 text-center text-sm text-fg-subtle">{t("command.empty")}</p>
            ) : (
              grouped.map(([group, entries]) => (
                <div key={group} className="mb-2 last:mb-0">
                  <p className="px-2.5 py-1 text-[11px] font-medium uppercase tracking-wider text-fg-subtle">{group}</p>
                  <ul>
                    {entries.map(({ item, index }) => {
                      const Icon = item.icon;
                      const active = index === safeIndex;
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            onMouseEnter={() => setActiveIndex(index)}
                            onClick={() => item.run()}
                            className={cn(
                              "flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
                              active ? "bg-accent-soft text-accent font-medium" : "text-fg hover:bg-subtle",
                            )}
                          >
                            <Icon className="h-4 w-4 shrink-0" aria-hidden />
                            <span className="min-w-0 flex-1 truncate">{item.label}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))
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
