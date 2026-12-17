import type { TodaySuggestion } from "@talorys/shared";

const STORAGE_KEY = "talorys.today.suggestions.dismissed.v1";
const MAX_STORED_KEYS = 25;

/** Deterministic identity derived from meaningful suggestion attributes (never volatile timestamps). */
export function suggestionIdentity(suggestion: TodaySuggestion): string {
  switch (suggestion.kind) {
    case "review_overdue":
      return `review_overdue:${suggestion.count}`;
    case "plan_project":
    case "review_project":
      return `${suggestion.kind}:${suggestion.project_id}:${suggestion.count}`;
    case "create_first_task":
      return "create_first_task";
  }
}

function defaultStorage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function readDismissedSuggestions(storage: Storage | null = defaultStorage()): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string").slice(-MAX_STORED_KEYS);
  } catch {
    return [];
  }
}

export function recordDismissedSuggestion(id: string, storage: Storage | null = defaultStorage()): string[] {
  const existing = readDismissedSuggestions(storage).filter((entry) => entry !== id);
  const next = [...existing, id].slice(-MAX_STORED_KEYS);
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable or full */
    }
  }
  return next;
}
