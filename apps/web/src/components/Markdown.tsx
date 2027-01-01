import { memo, useMemo, useState } from "react";
import { Link } from "react-router";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { FILE_NOTE_LINK_SCHEME } from "@talorys/shared";
import { Check, Copy, FileText } from "lucide-react";
import { cn, copyText } from "../lib/utils";
import { useI18n } from "../lib/i18n";

function CodeBlock({ children, className }: { children?: React.ReactNode; className?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const text = String(children ?? "").replace(/\n$/, "");
  const lang = /language-(\S+)/.exec(className ?? "")?.[1];
  return (
    <div className="group relative">
      <div className="absolute right-2 top-2 flex items-center gap-2">
        {lang && <span className="text-[11px] uppercase tracking-wide text-fg-subtle">{lang}</span>}
        <button type="button"
          onClick={() => {
            void copyText(text).then((ok) => {
              if (!ok) return;
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
          className="cursor-pointer rounded-md border border-border bg-surface p-1 text-fg-subtle opacity-100 transition-opacity hover:text-fg md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
          aria-label={t("markdown.copyCode")}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
      <pre>
        <code className={className}>{text}</code>
      </pre>
    </div>
  );
}

function ImagePlaceholder({ alt }: { alt?: string }) {
  const { t } = useI18n();
  return <span className="text-fg-subtle">{t("markdown.imagePlaceholder", { alt: alt ?? "" })}</span>;
}

function TaskCheckbox({ checked }: { checked?: boolean }) {
  const { t } = useI18n();
  return <input type="checkbox" checked={!!checked} readOnly aria-label={checked ? t("markdown.markNotDone") : t("markdown.markDone")} />;
}

const components: Components = {
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const isBlock = /language-/.test(className ?? "") || String(children).includes("\n");
    return isBlock ? <CodeBlock className={className}>{children}</CodeBlock> : <code>{children}</code>;
  },
  // Internal Talorys file references render as safe SPA links; external links open in a new tab without referrer or opener.
  a: ({ href, children }) => {
    if (href?.startsWith(FILE_NOTE_LINK_SCHEME)) {
      const id = href.slice(FILE_NOTE_LINK_SCHEME.length).trim();
      if (/^[0-9a-f-]{36}$/i.test(id)) {
        return (
          <Link
            to={`/files/${encodeURIComponent(id)}`}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-subtle px-1.5 py-0.5 text-xs font-medium text-accent no-underline hover:border-border-strong hover:bg-muted"
          >
            <FileText className="h-3 w-3 shrink-0" aria-hidden />
            {children}
          </Link>
        );
      }
    }
    return (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  },
  // Never load remote images from model output (privacy + exfiltration defence).
  img: ({ alt }) => <ImagePlaceholder alt={alt} />,
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};

/** Task list items with clickable checkboxes; `line` is the 0-based source line. */
export function taskComponents(onToggleTask: (line: number) => void): Components {
  return {
    ...components,
    input: ({ checked, type }) => (type === "checkbox" ? <TaskCheckbox checked={checked} /> : null),
    li: ({ node, className, children }) => {
      const line = (node?.position?.start.line ?? 0) - 1;
      const isTask = className?.includes("task-list-item");
      const done = isTask && node?.children.some((c) => c.type === "element" && c.tagName === "input" && c.properties?.checked);
      return (
        // biome-ignore lint/a11y/useKeyWithClickEvents: The native checkbox handles keyboard activation and bubbles its click here.
        <li
          className={cn(className, done && "task-done")}
          onClick={isTask ? (e) => {
            // The click also bubbles to the item of a parent task; only the item holding the box toggles.
            const target = e.target as HTMLElement;
            if (target.tagName === "INPUT" && target.closest("li") === e.currentTarget) onToggleTask(line);
          } : undefined}
        >
          {children}
        </li>
      );
    },
  };
}

function safeUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (trimmed.startsWith(FILE_NOTE_LINK_SCHEME)) {
    const id = trimmed.slice(FILE_NOTE_LINK_SCHEME.length).trim();
    return /^[0-9a-f-]{36}$/i.test(id) ? `${FILE_NOTE_LINK_SCHEME}${id}` : "";
  }
  const colon = trimmed.indexOf(":");
  const slash = trimmed.indexOf("/");
  const question = trimmed.indexOf("?");
  const hash = trimmed.indexOf("#");
  if (
    colon === -1
    || (slash !== -1 && slash < colon)
    || (question !== -1 && question < colon)
    || (hash !== -1 && hash < colon)
  ) {
    return trimmed;
  }
  const protocol = trimmed.slice(0, colon).toLowerCase();
  if (protocol === "http" || protocol === "https" || protocol === "mailto" || protocol === "tel") {
    return trimmed;
  }
  return "";
}

/** Safe Markdown renderer: raw HTML is not rendered (react-markdown default). */
export const Markdown = memo(function Markdown({ content, compact, onToggleTask }: { content: string; compact?: boolean; onToggleTask?: (line: number) => void }) {
  const comps = useMemo(() => (onToggleTask ? taskComponents(onToggleTask) : components), [onToggleTask]);
  return (
    <div className={cn("prose-talorys", compact && "text-sm leading-6")}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={comps} urlTransform={safeUrlTransform} skipHtml>
        {content}
      </ReactMarkdown>
    </div>
  );
});
