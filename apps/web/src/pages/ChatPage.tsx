import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { getZonedParts, type ChatMessage, type Conversation, type ToolActivity } from "@talorys/shared";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Brain,
  CalendarClock,
  Check,
  CheckCircle2,
  CheckSquare,
  Copy,
  History,
  Loader2,
  type LucideIcon,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Trash2,
  XCircle,
} from "lucide-react";
import { ApprovalCard } from "../components/ApprovalCard";
import { TaskPlanCard } from "../components/TaskPlanCard";
import { ChatUsage } from "../components/ChatUsage";
import { Markdown } from "../components/Markdown";
import { Button, ConfirmDialog, Dialog, Drawer, Input, Spinner } from "../components/ui";
import { Logo } from "../components/Logo";
import { keys, taskDataKeys, useApiMutation, useConversation, useConversations, useSettings, useTimezone } from "../hooks/queries";
import { usePageTitle } from "../hooks/pageTitle";
import { api, streamChat } from "../lib/api";
import { notifyChatFailure, notifyChatTurn } from "../lib/chatAlerts";
import { cn, copyText, relativeTime } from "../lib/utils";
import { type I18n, type PlainMessageKey, useI18n } from "../lib/i18n";
import { translate } from "../lib/i18n/core";
import { translateApiError } from "../lib/i18n/errors";

interface StreamState {
  conversationId: string | null;
  userText: string;
  userMessageId: string | null;
  assistantId: string | null;
  text: string;
  tools: ToolActivity[];
  error: string | null;
  done: boolean;
  /** The server has the owner's message, so a failed reply can be retried. Otherwise it goes back to the composer. */
  canRetry: boolean;
}

const SUGGESTIONS: readonly { key: PlainMessageKey; icon: LucideIcon }[] = [
  { key: "chat.suggestion1", icon: CheckSquare },
  { key: "chat.suggestion2", icon: CalendarClock },
  { key: "chat.suggestion3", icon: Brain },
  { key: "chat.suggestion4", icon: Sparkles },
];

export function ChatPage() {
  const i18n = useI18n();
  const { t } = i18n;
  const { conversationId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const settings = useSettings();
  const conversation = useConversation(conversationId);
  const [stream, setStream] = useState<StreamState | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  /** Identifies the newest send; an older one still running elsewhere no longer drives this page. */
  const latestSend = useRef(0);
  const sendsInFlight = useRef(0);
  const restoreDraft = useRef<(text: string) => void>(() => {});
  const [announcement, setAnnouncement] = useState("");

  const messages = conversation.data?.messages ?? [];
  const streaming = !!stream && !stream.done;
  // The local stream may belong to a conversation the owner navigated away from; only render it in its own.
  const streamHere = stream && stream.conversationId === (conversationId ?? null) ? stream : null;
  const streamingHere = !!streamHere && !streamHere.done;
  // A reply generating server-side that this page isn't streaming (started before a reload, in another tab, or in another conversation here).
  const remoteStreaming = !streamHere && !!conversation.data?.streaming;

  usePageTitle(conversation.data?.conversation.title ?? t("nav.chat"));

  // Reset transient stream state when switching conversations (unless it belongs to the new one).
  useEffect(() => {
    setStream((s) => (s && s.conversationId === (conversationId ?? null) ? s : streaming ? s : null));
    stickToBottom.current = true;
    setScrolledUp(false);
    // A cached copy can predate a reply this page started there and has since stopped showing.
    if (conversationId && sendsInFlight.current > 0) void qc.invalidateQueries({ queryKey: keys.conversation(conversationId) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, stream?.text, stream?.tools.length, stream?.error]);

  async function send(text: string, opts: { retry?: boolean } = {}) {
    if (streamingHere) return;
    if (searchParams.has("prompt")) {
      const next = new URLSearchParams(searchParams);
      next.delete("prompt");
      setSearchParams(next, { replace: true });
    }
    const controller = new AbortController();
    abortRef.current = controller;
    stickToBottom.current = true;
    setScrolledUp(false);
    const sendId = ++latestSend.current;
    sendsInFlight.current++;
    const isLatest = () => latestSend.current === sendId;
    const update: typeof setStream = (next) => {
      if (isLatest()) setStream(next);
    };
    setAnnouncement("");
    let convId = conversationId ?? null;
    // Most turns end with `done`, which alerts. One that doesn't still needs to tell the owner it failed.
    let sawDone = false;
    let streamError: string | null = null;
    // A retry answers a message the server already has; a new one is saved just before `start`.
    let saved = !!opts.retry;
    if (opts.retry && convId) {
      // Optimistically hide the failed reply that the server is about to replace.
      qc.setQueryData<{ conversation: Conversation; messages: ChatMessage[] }>(keys.conversation(convId), (old) =>
        old ? { ...old, messages: old.messages.filter((m) => !(m.role === "assistant" && m.status !== "complete" && m === old.messages.at(-1))) } : old,
      );
    }
    setStream({ conversationId: convId, userText: opts.retry ? "" : text, userMessageId: null, assistantId: null, text: "", tools: [], error: null, done: false, canRetry: saved });
    try {
      await streamChat(
        { conversation_id: convId ?? undefined, message: opts.retry ? "retry" : text, retry: opts.retry },
        (event) => {
          switch (event.type) {
            case "title":
              void qc.invalidateQueries({ queryKey: ["conversations"] });
              break;
            case "start":
              saved = true;
              if (!convId) {
                convId = event.conversation_id;
                navigate(`/chat/${convId}`, { replace: true });
              }
              update((s) => s && { ...s, conversationId: event.conversation_id, userMessageId: event.user_message_id, assistantId: event.assistant_message_id, canRetry: true });
              break;
            case "text":
              update((s) => s && { ...s, text: s.text + event.delta });
              break;
            case "tool":
              update((s) => {
                if (!s) return s;
                const tools = s.tools.some((t) => t.id === event.tool.id)
                  ? s.tools.map((t) => (t.id === event.tool.id ? event.tool : t))
                  : [...s.tools, event.tool];
                return { ...s, tools };
              });
              break;
            case "error":
              streamError = event.message;
              update((s) => s && { ...s, error: event.message });
              break;
            case "done": {
              const id = event.message.conversation_id;
              sawDone = true;
              void notifyChatTurn(event.message, t);
              void qc
                .invalidateQueries({ queryKey: keys.conversation(id) })
                .then(() => update((s) => (s && s.assistantId === event.message.id ? null : s)));
              update((s) => s && { ...s, done: true });
              // Announced whole: reading each streamed fragment aloud would be unusable.
              if (isLatest() && event.message.status === "complete") setAnnouncement(event.message.content);
              break;
            }
          }
        },
        controller.signal,
      );
      // The stream closed without finishing the turn, so nothing else would release the composer.
      if (!sawDone) throw new Error(streamError ?? t("chat.connectionLost"));
    } catch (error) {
      // The server never got this message: hand it back instead of showing a bubble that was never sent.
      if (!saved) restoreDraft.current(text);
      if (controller.signal.aborted) {
        update((s) => s && { ...s, done: true, userText: saved ? s.userText : "" });
      } else {
        const message = translateApiError(error, i18n, t("chat.connectionLost"));
        update((s) => s && { ...s, error: message, done: true, userText: saved ? s.userText : "" });
        if (!sawDone) void notifyChatFailure(convId, message, t);
      }
    } finally {
      sendsInFlight.current--;
      if (isLatest()) abortRef.current = null;
      void qc.invalidateQueries({ queryKey: ["conversations"] });
      void qc.invalidateQueries({ queryKey: keys.usage });
      if (saved) {
        for (const queryKey of taskDataKeys) void qc.invalidateQueries({ queryKey });
      }
      if (convId) void qc.invalidateQueries({ queryKey: keys.conversation(convId) });
      // Drop the transient bubble once persisted messages are back. An error may have no saved message, so it stays.
      setTimeout(() => update((s) => (s?.done && !s.error ? null : s)), 400);
    }
  }

  function stop() {
    const convId = streamHere?.conversationId ?? (remoteStreaming ? conversationId : null);
    // The local request may belong to another conversation, which stopping this one must leave running.
    if (streamHere) abortRef.current?.abort();
    if (convId) void api("/chat/cancel", { method: "POST", body: { conversation_id: convId } }).catch(() => {});
  }

  const lastFailed = useMemo(() => {
    const last = messages.at(-1);
    return last && last.role === "assistant" && last.status === "error" ? last : null;
  }, [messages]);

  const showEmpty = !conversationId && !streamHere;
  const initialPrompt = searchParams.get("prompt") ?? "";

  function scrollToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = true;
    setScrolledUp(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  return (
    <div className="flex h-full">
      <aside className="hidden w-72 shrink-0 flex-col border-r border-border lg:flex">
        <ConversationList activeId={conversationId} onNavigate={() => {}} />
      </aside>

      <section className="relative flex min-w-0 flex-1 flex-col">
        <ChatHeader
          conversation={conversation.data?.conversation}
          onOpenHistory={() => setHistoryOpen(true)}
          onNew={() => navigate("/chat")}
        />

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={scrollRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              stickToBottom.current = atBottom;
              const shouldShowJump = !atBottom && el.scrollHeight - el.clientHeight > 200;
              setScrolledUp((prev) => (prev === shouldShowJump ? prev : shouldShowJump));
            }}
            className="scrollbar-thin min-h-0 flex-1 overflow-y-auto"
          >
            {showEmpty ? (
              <EmptyChat name={settings.data?.agentName ?? "Talorys"} onPick={(s) => void send(s)} />
            ) : conversation.isLoading && !streamHere ? (
              <div className="flex justify-center py-16">
                <Spinner />
              </div>
            ) : conversation.isError && !streamHere ? (
              <div className="p-8 text-center text-sm text-fg-muted">{t("chat.loadError")}</div>
            ) : (
              <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 md:px-6">
                {messages.map((m) =>
                  stream && stream.assistantId === m.id ? null : (
                    <MessageView
                      key={m.id}
                      message={m}
                      onRetry={lastFailed?.id === m.id && !streamingHere && !remoteStreaming ? () => void send("", { retry: true }) : undefined}
                    />
                  ),
                )}
                {streamHere && (
                  <>
                    {/* The server saves the owner's message before streaming, so a refetch mid-stream can already include it. */}
                    {streamHere.userText && !messages.some((m) => m.id === streamHere.userMessageId) && (
                      <UserBubble text={streamHere.userText} />
                    )}
                    <AssistantBubble
                      text={streamHere.text}
                      tools={streamHere.tools}
                      error={streamHere.error}
                      streaming={!streamHere.done}
                      onRetry={streamHere.error && streamHere.done && streamHere.canRetry && conversationId ? () => void send("", { retry: true }) : undefined}
                    />
                  </>
                )}
                {remoteStreaming && <AssistantBubble text="" tools={[]} error={null} streaming />}
              </div>
            )}
          </div>
          {scrolledUp && !showEmpty && (
            <button
              type="button"
              onClick={scrollToBottom}
              className="absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-surface/95 px-3 py-1.5 text-xs font-medium text-fg shadow-md backdrop-blur transition-colors hover:bg-subtle animate-fade-in"
            >
              <ArrowDown className="h-3.5 w-3.5" aria-hidden />
              {t("chat.scrollToBottom")}
            </button>
          )}
        </div>

        <Composer initialValue={initialPrompt} streaming={streamingHere || remoteStreaming} onSend={(t) => void send(t)} onStop={stop} autoFocus={showEmpty} restoreRef={restoreDraft} />
        <div role="status" className="sr-only">{announcement}</div>
      </section>

      <Drawer open={historyOpen} onClose={() => setHistoryOpen(false)} title={t("chat.conversations")} side="left">
        <div className="-mx-5 -my-4 flex h-full flex-col">
          <ConversationList activeId={conversationId} onNavigate={() => setHistoryOpen(false)} />
        </div>
      </Drawer>
    </div>
  );
}

function ChatHeader({
  conversation,
  onOpenHistory,
  onNew,
}: {
  conversation?: Conversation;
  onOpenHistory: () => void;
  onNew: () => void;
}) {
  const { t } = useI18n();
  // With no conversation open, the greeting is the page's main heading.
  const Title = conversation ? "h1" : "h2";
  return (
    <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3 md:px-4">
      <div className="flex min-w-0 items-center gap-1">
        <button type="button" onClick={onOpenHistory} className="rounded-lg p-2 text-fg-muted hover:bg-muted lg:hidden" aria-label={t("chat.conversationHistory")}>
          <History className="h-[18px] w-[18px]" />
        </button>
        <Title className="truncate text-sm font-medium text-fg">{conversation?.title ?? t("chat.newConversation")}</Title>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <ChatUsage />
        <Button variant="ghost" size="sm" onClick={onNew} className="lg:hidden">
          <Plus className="h-4 w-4" />
          <span className="hidden sm:inline">{t("chat.newChat")}</span>
        </Button>
      </div>
    </div>
  );
}

/** Time-of-day greeting for the hour of `now` in `timeZone`. */
export function chatGreeting(now: Date, timeZone: string, t?: I18n["t"]): string {
  const hour = getZonedParts(now, timeZone).hour;
  const key = hour < 12 ? "today.goodMorning" : hour < 18 ? "today.goodAfternoon" : "today.goodEvening";
  return t ? t(key) : translate("en", "en", key);
}

function EmptyChat({ name, onPick }: { name: string; onPick: (s: string) => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const tz = useTimezone();
  const recent = useConversations();
  const navigate = useNavigate();
  const greeting = chatGreeting(new Date(), tz, t);
  return (
    <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col justify-center px-5 py-10 animate-fade-in">
      <div className="flex items-center gap-3 text-fg-muted">
        <Logo className="h-8 w-8" />
        <span className="text-sm font-medium">{name}</span>
      </div>
      <h1 className="mt-6 text-3xl font-semibold tracking-tight text-fg md:text-4xl">{greeting}.</h1>
      <p className="mt-2 text-lg text-fg-muted">{t("chat.promptQuestion")}</p>
      <div className="mt-8 grid gap-2.5 sm:grid-cols-2">
        {SUGGESTIONS.map(({ key, icon: Icon }) => {
          const text = t(key);
          return (
            <button
              type="button"
              key={key}
              onClick={() => onPick(text)}
              className="group flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-surface px-4 py-3 text-left text-sm text-fg-muted transition-colors hover:border-border-strong hover:bg-subtle hover:text-fg"
            >
              <Icon className="mt-0.5 h-4 w-4 shrink-0 text-accent/80 transition-colors group-hover:text-accent" aria-hidden />
              <span>{text}</span>
            </button>
          );
        })}
      </div>
      {!!recent.data?.length && (
        <div className="mt-10">
          <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-fg-subtle">{t("chat.recentConversations")}</h3>
          <ul className="space-y-0.5">
            {recent.data.slice(0, 4).map((c) => (
              <li key={c.id}>
                <button type="button"
                  onClick={() => navigate(`/chat/${c.id}`)}
                  className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-sm text-fg-muted hover:bg-muted hover:text-fg"
                >
                  <span className="truncate">{c.title}</span>
                  <span className="shrink-0 text-xs text-fg-subtle">{relativeTime(c.updated_at, i18n)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ConversationList({ activeId, onNavigate }: { activeId?: string; onNavigate: () => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const list = useConversations(debounced || undefined);
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState<Conversation | null>(null);
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const openMenuItem = useRef<HTMLLIElement>(null);

  // The options menu closes on Escape (returning focus to its button) or a press anywhere else.
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!openMenuItem.current?.contains(e.target as Node)) setMenu(null);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      openMenuItem.current?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.focus();
      setMenu(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);

  const rename = useApiMutation(
    (v: { id: string; title: string }) => api(`/conversations/${v.id}`, { method: "PATCH", body: { title: v.title } }),
    { invalidate: [["conversations"], ["conversation"]], onSuccess: () => setRenaming(null) },
  );
  const remove = useApiMutation((id: string) => api(`/conversations/${id}`, { method: "DELETE" }), {
    invalidate: [["conversations"]],
    success: t("chat.conversationDeleted"),
    onSuccess: (_r, id) => {
      setDeleting(null);
      if (id === activeId) navigate("/chat");
    },
  });

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2 p-3">
        <Button
          variant="outline"
          className="w-full justify-start"
          onClick={() => {
            navigate("/chat");
            onNavigate();
          }}
        >
          <Plus className="h-4 w-4" /> {t("chat.newConversation")}
        </Button>
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("chat.searchHistory")} className="h-9 pl-9 text-sm" aria-label={t("chat.searchConversations")} />
        </div>
      </div>
      <nav className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 pb-3" aria-label={t("chat.conversations")}>
        {list.isLoading ? (
          <div className="flex justify-center py-6">
            <Spinner />
          </div>
        ) : !list.data?.length ? (
          <p className="px-3 py-6 text-center text-sm text-fg-subtle">{debounced ? t("chat.noMatches") : t("chat.emptyConversations")}</p>
        ) : (
          <ul className="space-y-0.5">
            {list.data.map((c) => (
              <li key={c.id} ref={menu === c.id ? openMenuItem : undefined} className="group relative">
                <button type="button"
                  onClick={() => {
                    navigate(`/chat/${c.id}`);
                    onNavigate();
                  }}
                  className={cn(
                    "flex w-full flex-col rounded-lg px-3 py-2 pr-9 text-left transition-colors",
                    c.id === activeId ? "bg-muted text-fg" : "text-fg-muted hover:bg-muted/60 hover:text-fg",
                  )}
                >
                  <span className="truncate text-sm">{c.title}</span>
                  <span className="text-xs text-fg-subtle">{relativeTime(c.updated_at, i18n)}</span>
                </button>
                <button type="button"
                  onClick={() => setMenu(menu === c.id ? null : c.id)}
                  className="absolute right-1.5 top-2 rounded-md p-1 text-fg-subtle opacity-100 hover:bg-border hover:text-fg md:opacity-0 md:group-hover:opacity-100 md:focus:opacity-100"
                  aria-label={t("chat.optionsFor", { title: c.title })}
                  aria-expanded={menu === c.id}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
                {menu === c.id && (
                  <div className="absolute right-1 top-9 z-10 w-36 rounded-lg border border-border bg-surface py-1 shadow-lg animate-fade-in">
                    <button type="button"
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-sm hover:bg-muted"
                      onClick={() => {
                        setTitle(c.title);
                        setRenaming(c);
                        setMenu(null);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" /> {t("chat.rename")}
                    </button>
                    <button type="button"
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-sm text-danger hover:bg-danger-soft"
                      onClick={() => {
                        setDeleting(c);
                        setMenu(null);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" /> {t("common.delete")}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </nav>

      <Dialog
        open={!!renaming}
        onClose={() => setRenaming(null)}
        title={t("chat.renameTitle")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenaming(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={() => renaming && title.trim() && rename.mutate({ id: renaming.id, title: title.trim() })}
              loading={rename.isPending}
            >
              {t("common.save")}
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (renaming && title.trim()) rename.mutate({ id: renaming.id, title: title.trim() });
          }}
        >
          <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} autoFocus aria-label={t("chat.renameField")} />
        </form>
      </Dialog>
      <ConfirmDialog
        open={!!deleting}
        title={t("chat.deleteTitle")}
        message={t("chat.deleteMessage", { title: deleting?.title ?? "" })}
        onCancel={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        loading={remove.isPending}
      />
    </div>
  );
}

function MessageView({ message, onRetry }: { message: ChatMessage; onRetry?: () => void }) {
  if (message.role === "user") return <UserBubble text={message.content} />;
  return (
    <AssistantBubble
      text={message.content}
      tools={message.tools}
      error={message.status === "error" ? message.error : null}
      cancelled={message.status === "cancelled"}
      streaming={false}
      onRetry={onRetry}
    />
  );
}

function UserBubble({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="group flex flex-col items-end gap-1 animate-fade-in">
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-muted px-4 py-2.5 text-[15px] leading-6 text-fg">{text}</div>
      <div className="flex opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
        <button
          type="button"
          onClick={() =>
            void copyText(text).then((ok) => {
              if (!ok) return;
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
          className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-fg-subtle hover:bg-muted hover:text-fg"
          aria-label={t("chat.copyMessage")}
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          {copied ? t("common.copied") : t("common.copy")}
        </button>
      </div>
    </div>
  );
}

function toolDestination(name: string): string | null {
  const lower = name.toLowerCase();
  if (lower.includes("task")) return "/tasks?view=open";
  if (lower.includes("note")) return "/notes";
  if (lower.includes("memor")) return "/memory";
  if (lower.includes("automation") || lower.includes("reminder")) return "/automations";
  if (lower.includes("project")) return "/projects";
  return null;
}

function ToolChip({ tool }: { tool: ToolActivity }) {
  const dest = tool.status === "success" ? toolDestination(tool.name) : null;
  const classes = cn(
    "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors",
    tool.status === "error"
      ? "border-danger/30 bg-danger-soft text-danger"
      : dest
        ? "border-border bg-subtle text-fg-muted hover:border-border-strong hover:text-fg"
        : "border-border bg-subtle text-fg-muted",
  );
  const content = (
    <>
      {tool.status === "running" ? (
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
      ) : tool.status === "success" ? (
        <CheckCircle2 className="h-3 w-3 shrink-0 text-success" />
      ) : (
        <XCircle className="h-3 w-3 shrink-0" />
      )}
      <span className="truncate">{tool.label}</span>
      {dest && <ArrowUpRight className="h-3 w-3 shrink-0 text-fg-subtle" aria-hidden />}
    </>
  );
  if (dest) {
    return (
      <Link to={dest} title={tool.label} className={classes}>
        {content}
      </Link>
    );
  }
  return (
    <span title={tool.error} className={classes}>
      {content}
    </span>
  );
}

function AssistantBubble({
  text,
  tools,
  error,
  streaming,
  cancelled,
  onRetry,
}: {
  text: string;
  tools: ToolActivity[];
  error: string | null;
  streaming: boolean;
  cancelled?: boolean;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="group flex gap-3 animate-fade-in">
      <Logo className="mt-0.5 h-6 w-6 shrink-0" />
      <div className="min-w-0 flex-1 space-y-2.5">
        {tools.length > 0 && (
          <div role="group" className="flex flex-wrap gap-1.5" aria-label={t("chat.actionsTaken")}>
            {tools.map((tool) => (
              <ToolChip key={tool.id} tool={tool} />
            ))}
          </div>
        )}
        {tools.map((tool) => tool.approval && <ApprovalCard key={tool.approval.id} action={tool.approval} />)}
        {tools.map((tool) => tool.plan && <TaskPlanCard key={tool.plan.id} plan={tool.plan} />)}
        {text ? (
          <Markdown content={text} />
        ) : streaming && tools.every((tool) => tool.status !== "running") ? (
          <div role="status" className="flex h-7 items-center gap-1" aria-label={t("chat.thinking")}>
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-fg-subtle" />
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-fg-subtle [animation-delay:150ms]" />
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-fg-subtle [animation-delay:300ms]" />
          </div>
        ) : null}
        {cancelled && <p className="text-xs text-fg-subtle">{t("chat.stopped")}</p>}
        {error && (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-sm text-danger">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span className="flex-1">{error}</span>
            {onRetry && (
              <button type="button" onClick={onRetry} className="inline-flex items-center gap-1 font-medium underline-offset-2 hover:underline">
                <RotateCcw className="h-3.5 w-3.5" /> {t("common.retry")}
              </button>
            )}
          </div>
        )}
        {!streaming && text && (
          <div className="flex gap-1 opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100">
            <button type="button"
              onClick={() =>
                void copyText(text).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                })
              }
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-subtle hover:bg-muted hover:text-fg"
              aria-label={t("chat.copyResponse")}
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? t("common.copied") : t("common.copy")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Composer({
  streaming,
  onSend,
  onStop,
  autoFocus,
  restoreRef,
  initialValue,
}: {
  streaming: boolean;
  onSend: (t: string) => void;
  onStop: () => void;
  autoFocus?: boolean;
  /** Filled with a function that puts unsent text back, ahead of anything typed since. */
  restoreRef: RefObject<(text: string) => void>;
  initialValue: string;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initialValue);
  const appliedInitialRef = useRef(initialValue);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!initialValue) {
      appliedInitialRef.current = "";
      return;
    }
    if (initialValue !== appliedInitialRef.current) {
      appliedInitialRef.current = initialValue;
      setValue(initialValue);
    }
  }, [initialValue]);

  restoreRef.current = (text) => {
    setValue((typed) => (typed.trim() ? `${text}\n\n${typed}` : text));
    ref.current?.focus();
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [value]);

  function submit() {
    const text = value.trim();
    if (!text || streaming) return;
    onSend(text);
    setValue("");
  }
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div className="chat-composer shrink-0 border-t border-border bg-bg px-3 pb-[calc(env(safe-area-inset-bottom)+4.5rem)] pt-3 md:px-6 md:pb-5">
      <div className="mx-auto flex w-full max-w-3xl items-end gap-2 rounded-2xl border border-border bg-surface p-2 shadow-sm focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15">
        <textarea
          ref={ref}
          rows={1}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={onKeyDown}
          autoFocus={autoFocus}
          maxLength={16000}
          placeholder={t("chat.composerPlaceholder")}
          aria-label={t("chat.composerLabel")}
          className="max-h-[200px] min-h-[40px] flex-1 resize-none bg-transparent px-2 py-2 text-[15px] leading-6 placeholder:text-fg-subtle focus:outline-none"
        />
        {streaming ? (
          <Button variant="secondary" size="icon" onClick={onStop} aria-label={t("chat.stopGenerating")} className="rounded-xl">
            <Square className="h-3.5 w-3.5 fill-current" />
          </Button>
        ) : (
          <Button size="icon" onClick={submit} disabled={!value.trim()} aria-label={t("chat.sendMessage")} className="rounded-xl">
            <ArrowUp className="h-4 w-4" />
          </Button>
        )}
      </div>
      <p className="mx-auto mt-2 hidden max-w-3xl text-center text-[11px] text-fg-subtle md:block">
        {t("chat.disclaimer")}
      </p>
    </div>
  );
}
