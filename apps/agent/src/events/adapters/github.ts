import { EVENT_LIMITS, type EventRuleTemplate } from "@talorys/shared";
import { ValidationError } from "../../api/errors";
import { normalizeTimestamp, parseJsonBytes, sanitizeEventPayload, stripUnsafeControlChars } from "../normalization";
import type { NormalizedIncomingEvent } from "./generic";

const MAX_GITHUB_DELIVERY_LENGTH = 128;
const SAFE_GITHUB_EVENT_HEADER = /^[a-z0-9_]{1,64}$/;

type Obj = Record<string, unknown>;

const asObj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const asStr = (v: unknown, max = 500): string => (typeof v === "string" ? stripUnsafeControlChars(v).slice(0, max) : "");
const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const asBool = (v: unknown): boolean => v === true;

/** Accepts only http(s) URLs from GitHub payloads so javascript: or data: URLs can never enter stored payloads. */
function safeHttpUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href.slice(0, 500);
  } catch {
    /* ignore */
  }
  return "";
}

function safeIsoOrNull(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return normalizeTimestamp(raw);
  } catch {
    return null;
  }
}

function clipTitle(text: string): string {
  return stripUnsafeControlChars(text).trim().slice(0, EVENT_LIMITS.maxTitleLength) || "GitHub event";
}

function clipDesc(text: string): string {
  return stripUnsafeControlChars(text).trim().slice(0, EVENT_LIMITS.maxDescriptionLength);
}

/**
 * Normalizes a verified GitHub webhook delivery into a bounded Talorys event.
 * Never persists the raw GitHub webhook body and never performs outbound network fetches.
 */
export function normalizeGithubWebhook(rawBytes: Uint8Array, request: Request): NormalizedIncomingEvent {
  const ghEvent = request.headers.get("x-github-event")?.trim().toLowerCase() ?? "";
  const delivery = request.headers.get("x-github-delivery")?.trim() ?? "";

  if (!ghEvent || !SAFE_GITHUB_EVENT_HEADER.test(ghEvent)) {
    throw new ValidationError("Missing or invalid X-GitHub-Event header.");
  }
  if (!delivery || delivery.length > MAX_GITHUB_DELIVERY_LENGTH) {
    throw new ValidationError("Missing or invalid X-GitHub-Delivery header.");
  }

  const body = asObj(parseJsonBytes(rawBytes));
  const repoObj = asObj(body.repository);
  const repo = asStr(repoObj.full_name, 200) || asStr(repoObj.name, 200);
  const sender = asStr(asObj(body.sender).login, 100);
  const action = asStr(body.action, 64).toLowerCase();

  if (ghEvent === "ping") {
    return {
      event_type: "ping",
      external_id: delivery,
      title: clipTitle(repo ? `GitHub webhook connected (${repo})` : "GitHub webhook ping"),
      description: clipDesc(asStr(body.zen, 300)),
      occurred_at: null,
      payload: sanitizeEventPayload({
        repository: repo,
        hook_id: asNum(body.hook_id),
        zen: asStr(body.zen, 300),
      }),
      ping: true,
    };
  }

  if (ghEvent === "pull_request") {
    const pr = asObj(body.pull_request);
    const prNumber = asNum(pr.number) ?? asNum(body.number);
    const prTitle = asStr(pr.title, 200);
    const author = asStr(asObj(pr.user).login, 100) || sender;
    const url = safeHttpUrl(pr.html_url);
    const eventType = action ? `pull_request.${action}` : "pull_request";
    const merged = asBool(pr.merged);
    const verb = action === "closed" && merged ? "merged" : action || "updated";

    return {
      event_type: eventType,
      external_id: delivery,
      title: clipTitle(`PR #${prNumber ?? "?"} ${verb}: ${prTitle || repo}`),
      description: clipDesc(asStr(pr.body, 800)),
      occurred_at: safeIsoOrNull(pr.updated_at ?? pr.created_at),
      payload: sanitizeEventPayload({
        repository: repo,
        number: prNumber,
        title: prTitle,
        author,
        url,
        action,
        merged,
        draft: asBool(pr.draft),
        base_branch: asStr(asObj(pr.base).ref, 120),
        head_branch: asStr(asObj(pr.head).ref, 120),
      }),
    };
  }

  if (ghEvent === "issues") {
    const issue = asObj(body.issue);
    const issueNumber = asNum(issue.number);
    const issueTitle = asStr(issue.title, 200);
    const author = asStr(asObj(issue.user).login, 100) || sender;
    const url = safeHttpUrl(issue.html_url);
    const labelsRaw = Array.isArray(issue.labels) ? issue.labels : [];
    const labels = labelsRaw
      .slice(0, 15)
      .map((l) => asStr(asObj(l).name, 60))
      .filter(Boolean);
    const eventType = action ? `issues.${action}` : "issues";

    return {
      event_type: eventType,
      external_id: delivery,
      title: clipTitle(`Issue #${issueNumber ?? "?"} ${action || "updated"}: ${issueTitle || repo}`),
      description: clipDesc(asStr(issue.body, 800)),
      occurred_at: safeIsoOrNull(issue.updated_at ?? issue.created_at),
      payload: sanitizeEventPayload({
        repository: repo,
        number: issueNumber,
        title: issueTitle,
        author,
        url,
        action,
        labels,
      }),
    };
  }

  if (ghEvent === "push") {
    const ref = asStr(body.ref, 200);
    const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    const commits = Array.isArray(body.commits) ? body.commits : [];
    const headCommit = asObj(body.head_commit);
    const headMessage = asStr(headCommit.message, 300).split("\n")[0] ?? "";
    const pusher = asStr(asObj(body.pusher).name, 100) || sender;
    const compareUrl = safeHttpUrl(body.compare);

    return {
      event_type: "push",
      external_id: delivery,
      title: clipTitle(`Push to ${repo || "repository"}${branch ? ` (${branch})` : ""}: ${commits.length} commit(s)`),
      description: clipDesc(headMessage),
      occurred_at: safeIsoOrNull(headCommit.timestamp),
      payload: sanitizeEventPayload({
        repository: repo,
        ref,
        branch,
        commits_count: commits.length,
        pusher,
        url: compareUrl,
        head_commit_message: headMessage,
      }),
    };
  }

  if (ghEvent === "workflow_run") {
    const run = asObj(body.workflow_run);
    const workflowName = asStr(run.name, 120) || "Workflow";
    const conclusion = asStr(run.conclusion, 40).toLowerCase();
    const status = asStr(run.status, 40).toLowerCase();
    const branch = asStr(run.head_branch, 120);
    const runNumber = asNum(run.run_number);
    const actor = asStr(asObj(run.actor).login, 100) || sender;
    const url = safeHttpUrl(run.html_url);
    const eventType = action ? `workflow_run.${action}` : "workflow_run";

    return {
      event_type: eventType,
      external_id: delivery,
      title: clipTitle(`${workflowName} ${conclusion || action || status} on ${repo || "repository"}`),
      description: clipDesc(`Branch: ${branch || "unknown"} · Run #${runNumber ?? "?"}`),
      occurred_at: safeIsoOrNull(run.updated_at ?? run.created_at),
      payload: sanitizeEventPayload({
        repository: repo,
        workflow_name: workflowName,
        conclusion,
        status,
        branch,
        run_number: runNumber,
        actor,
        url,
        action,
      }),
    };
  }

  if (ghEvent === "release") {
    const release = asObj(body.release);
    const tagName = asStr(release.tag_name, 100);
    const releaseName = asStr(release.name, 160) || tagName;
    const author = asStr(asObj(release.author).login, 100) || sender;
    const url = safeHttpUrl(release.html_url);
    const eventType = action ? `release.${action}` : "release";

    return {
      event_type: eventType,
      external_id: delivery,
      title: clipTitle(`Release ${releaseName || tagName} ${action || "published"} (${repo || "repository"})`),
      description: clipDesc(asStr(release.body, 800)),
      occurred_at: safeIsoOrNull(release.published_at ?? release.created_at),
      payload: sanitizeEventPayload({
        repository: repo,
        tag_name: tagName,
        name: releaseName,
        author,
        url,
        action,
        prerelease: asBool(release.prerelease),
      }),
    };
  }

  // Fallback for other GitHub events: keep minimal, bounded metadata only.
  const eventType = action ? `${ghEvent}.${action}` : ghEvent;
  return {
    event_type: eventType.slice(0, EVENT_LIMITS.maxEventTypeLength),
    external_id: delivery,
    title: clipTitle(`GitHub ${eventType}${repo ? ` on ${repo}` : ""}`),
    description: "",
    occurred_at: null,
    payload: sanitizeEventPayload({
      repository: repo,
      action,
      sender,
      url: safeHttpUrl(repoObj.html_url),
    }),
  };
}

/**
 * Built-in rule templates for GitHub integrations.
 * Owners must explicitly review and confirm before creating a rule from a template.
 */
export const BUILTIN_RULE_TEMPLATES: readonly EventRuleTemplate[] = [
  {
    id: "github-pr-review",
    name: "Review new pull requests",
    description: "Create a high-priority review task whenever a new GitHub pull request is opened.",
    source_type: "github",
    event_type: "pull_request.opened",
    conditions: { logic: "and", conditions: [] },
    actions: [
      {
        id: "create-pr-task",
        type: "create_task",
        title: "Review PR #{{payload.number}}: {{payload.title}}",
        description: "Repository: {{payload.repository}}\nAuthor: {{payload.author}}\nURL: {{payload.url}}",
        priority: "high",
        due_preset: "tomorrow",
      },
    ],
    sample_event: {
      event_type: "pull_request.opened",
      title: "PR #125 opened: Improve memory recall",
      description: "Adds semantic recall optimizations.",
      payload: {
        repository: "rociiu/talorys",
        number: 125,
        title: "Improve memory recall",
        author: "contributor",
        url: "https://github.com/rociiu/talorys/pull/125",
        action: "opened",
      },
    },
  },
  {
    id: "github-ci-failure",
    name: "Notify on failed CI workflow",
    description: "Send a notification when a GitHub Actions workflow completes with a failure conclusion.",
    source_type: "github",
    event_type: "workflow_run.completed",
    conditions: {
      logic: "and",
      conditions: [{ field: "payload.conclusion", operator: "equals", value: "failure" }],
    },
    actions: [
      {
        id: "notify-ci-fail",
        type: "send_notification",
        title: "CI failed: {{payload.workflow_name}}",
        message: "Workflow **{{payload.workflow_name}}** failed on `{{payload.repository}}` (`{{payload.branch}}`).",
        destination: "/events",
      },
    ],
    sample_event: {
      event_type: "workflow_run.completed",
      title: "CI failure on rociiu/talorys",
      description: "Branch: main · Run #42",
      payload: {
        repository: "rociiu/talorys",
        workflow_name: "CI",
        conclusion: "failure",
        branch: "main",
        run_number: 42,
        url: "https://github.com/rociiu/talorys/actions/runs/42",
      },
    },
  },
  {
    id: "github-issue-triage",
    name: "Triage new GitHub issues",
    description: "Create a triage task when a new issue is opened in a GitHub repository.",
    source_type: "github",
    event_type: "issues.opened",
    conditions: { logic: "and", conditions: [] },
    actions: [
      {
        id: "create-issue-task",
        type: "create_task",
        title: "Triage issue #{{payload.number}}: {{payload.title}}",
        description: "Repository: {{payload.repository}}\nAuthor: {{payload.author}}\nURL: {{payload.url}}",
        priority: "medium",
        due_preset: "in_3_days",
      },
    ],
    sample_event: {
      event_type: "issues.opened",
      title: "Issue #86 opened: Event ingestion pipeline",
      description: "Proposal for external webhook ingestion.",
      payload: {
        repository: "rociiu/talorys",
        number: 86,
        title: "Event ingestion pipeline",
        author: "rociiu",
        url: "https://github.com/rociiu/talorys/issues/86",
        action: "opened",
      },
    },
  },
  {
    id: "github-release-activity",
    name: "Record published releases",
    description: "Record new GitHub releases in activity history without sending notifications.",
    source_type: "github",
    event_type: "release.published",
    conditions: { logic: "and", conditions: [] },
    actions: [
      {
        id: "record-release",
        type: "record_activity",
        summary: "Published release {{payload.tag_name}} in {{payload.repository}}",
      },
    ],
    sample_event: {
      event_type: "release.published",
      title: "Release v0.4.0 published (rociiu/talorys)",
      description: "Adds event ingestion support.",
      payload: {
        repository: "rociiu/talorys",
        tag_name: "v0.4.0",
        name: "v0.4.0",
        author: "rociiu",
        url: "https://github.com/rociiu/talorys/releases/tag/v0.4.0",
        action: "published",
      },
    },
  },
];
