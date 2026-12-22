import { CSRF_HEADER, type ApiErrorBody, type ApiErrorCode, type ApiErrorReason, type ChatAttachmentInput, type ChatStreamEvent } from "@talorys/shared";
import { readBackupFiles } from "./backup";
import { i18nNow } from "./i18n";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly details?: unknown,
    readonly reason?: ApiErrorReason,
  ) {
    super(message);
  }
}

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();
export function onUnauthorized(fn: Listener): () => void {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
}

export function notifyUnauthorized(): void {
  for (const fn of unauthorizedListeners) fn();
}

/** The request never got an answer: the device is offline or Talorys can't be reached. */
export class NetworkError extends Error {}

/** `fetch` and body reads reject with a bare TypeError ("Failed to fetch"), which means nothing to the owner. */
function rethrowNetworkFailure(error: unknown): never {
  if (error instanceof TypeError) throw new NetworkError(i18nNow().t("common.connectionFailed"));
  throw error;
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: Partial<ApiErrorBody> = {};
  try {
    body = (await res.json()) as ApiErrorBody;
  } catch {
    /* non-JSON error */
  }
  const code = body.error?.code ?? (res.status === 401 ? "UNAUTHORIZED" : "INTERNAL_ERROR");
  const message =
    body.error?.message ??
    (res.status >= 500 ? i18nNow().t("common.temporarilyUnavailable") : i18nNow().t("common.requestFailed", { status: res.status }));
  return new ApiError(res.status, code, message, body.error?.details, body.error?.reason);
}

export async function downloadBackup(signal: AbortSignal) {
  const response = await fetch("/api/export?parts=1", {
    credentials: "same-origin", headers: { [CSRF_HEADER]: "1" }, signal,
  }).catch(rethrowNetworkFailure);
  if (!response.ok) {
    if (response.status === 401) for (const fn of unauthorizedListeners) fn();
    throw await toApiError(response);
  }
  if (!response.body) throw new NetworkError(i18nNow().t("common.connectionFailed"));
  return readBackupFiles(response.body).catch(rethrowNetworkFailure);
}

/** Same-origin JSON API call. Cookies carry the session; the custom header defeats CSRF. */
export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    headers: {
      [CSRF_HEADER]: "1",
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: init.signal,
  }).catch(rethrowNetworkFailure);
  if (!res.ok) {
    const error = await toApiError(res);
    if (res.status === 401 && !path.startsWith("/auth/")) for (const fn of unauthorizedListeners) fn();
    throw error;
  }
  return (await res.json()) as T;
}

/**
 * POSTs a chat message and consumes the Server-Sent Events response incrementally.
 */
export async function streamChat(
  payload: { conversation_id?: string; message: string; retry?: boolean; attachments?: ChatAttachmentInput[]; project_id?: string },
  onEvent: (event: ChatStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/chat", {
    method: "POST",
    credentials: "same-origin",
    headers: { [CSRF_HEADER]: "1", "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(payload),
    signal,
  }).catch(rethrowNetworkFailure);
  if (!res.ok || !res.body) {
    const error = await toApiError(res);
    if (res.status === 401) for (const fn of unauthorizedListeners) fn();
    throw error;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read().catch(rethrowNetworkFailure);
    if (done) break;
    buffer += value;
    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = raw
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        onEvent(JSON.parse(data) as ChatStreamEvent);
      } catch {
        /* ignore malformed frame */
      }
    }
  }
}
