import { getZonedParts, type TaskCategory, zonedTimeToUtc } from "@talorys/shared";

export type QuickDue = "today" | "tomorrow" | "none";

/** End of the local calendar day `daysOffset` days from `now` in `tz` (23:59:59.999 local, DST-safe). */
export function endOfLocalDayOffset(tz: string, daysOffset: number, now = new Date()): string {
  const p = getZonedParts(now, tz);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1 + daysOffset));
  const nextMidnight = zonedTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz);
  return new Date(nextMidnight.getTime() - 1).toISOString();
}

export function endOfLocalDay(tz: string, now = new Date()): string {
  return endOfLocalDayOffset(tz, 0, now);
}

/** Converts a quick-add due preset into a UTC ISO timestamp (or null) in `tz`. */
export function resolveQuickDueAt(due: QuickDue, tz: string, now = new Date()): string | null {
  if (due === "today") return endOfLocalDayOffset(tz, 0, now);
  if (due === "tomorrow") return endOfLocalDayOffset(tz, 1, now);
  return null;
}

/** Sensible default due-date preset for the currently active category tab. */
export function defaultDueForTab(tab: TaskCategory): QuickDue {
  if (tab === "today" || tab === "overdue") return "today";
  if (tab === "upcoming") return "tomorrow";
  return "none";
}

/**
 * Returns the category tab to show after quick-adding a new `todo` task with `due`,
 * ensuring the newly created task is visible in the resulting category.
 */
export function resolveTargetCategoryAfterQuickAdd(currentTab: TaskCategory, due: QuickDue): TaskCategory {
  if (due === "today") {
    return currentTab === "today" || currentTab === "open" ? currentTab : "today";
  }
  if (due === "tomorrow") {
    return currentTab === "upcoming" || currentTab === "open" ? currentTab : "upcoming";
  }
  return currentTab === "unscheduled" || currentTab === "open" ? currentTab : "unscheduled";
}
