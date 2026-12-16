import { isValidCalendarDate, type ScheduleSpec } from "@talorys/shared";
import type { I18n } from "./index";

// 2023-01-01 is a Sunday, so UTC day index 0..6 maps directly to Sun..Sat.
const WEEK_DATES = Array.from({ length: 7 }, (_, i) => new Date(Date.UTC(2023, 0, 1 + i)));
const WALL_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const WALL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;

const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const timeFormats = new Map<string, Intl.DateTimeFormat>();
const weekdayShortFormats = new Map<string, Intl.DateTimeFormat>();
const weekdayLongFormats = new Map<string, Intl.DateTimeFormat>();
const numberFormats = new Map<string, Intl.NumberFormat>();
const listFormats = new Map<string, Intl.ListFormat>();

function cached<T>(cache: Map<string, T>, key: string, create: () => T): T {
  let value = cache.get(key);
  if (!value) {
    value = create();
    cache.set(key, value);
  }
  return value;
}

function utcDate(year: number, month: number, day: number, hour: number, minute: number): Date {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, 0, 0);
  return d;
}

function englishOrdinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

function joinList(items: string[], locale: string): string {
  if (items.length <= 1) return items[0] ?? "";
  if (typeof Intl !== "undefined" && "ListFormat" in Intl) {
    return cached(listFormats, locale, () => new Intl.ListFormat(locale, { style: "long", type: "conjunction" })).format(items);
  }
  return items.join(", ");
}

/**
 * Formats a wall-clock "HH:MM" time for display in `locale` without shifting to the browser's
 * timezone. Uses 24-hour clock (`h23`) to match the schedule's 24h semantics and English UI
 * compatibility, while respecting locale digits and time separators.
 */
export function formatWallTime(time: string, locale: string): string {
  const match = WALL_TIME_RE.exec(time);
  if (!match) return time;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const fmt = cached(
    timeFormats,
    locale,
    () => new Intl.DateTimeFormat(locale, { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  );
  return fmt.format(utcDate(2023, 1, 1, hour, minute));
}

/**
 * Formats a wall-clock "YYYY-MM-DDTHH:MM" local date/time in `locale` without converting to the
 * browser's timezone or introducing DST offsets.
 */
export function formatWallDateTime(at: string, locale: string): string {
  const match = WALL_DATETIME_RE.exec(at);
  if (!match) return at.replace("T", " ");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (!isValidCalendarDate(year, month, day)) return at.replace("T", " ");
  const fmt = cached(
    dateTimeFormats,
    locale,
    () =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "UTC",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }),
  );
  return fmt.format(utcDate(year, month, day, hour, minute));
}

/** Short weekday names (Sun..Sat) formatted for `locale`. */
export function shortWeekdays(locale: string): string[] {
  const fmt = cached(weekdayShortFormats, locale, () => new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }));
  return WEEK_DATES.map((d) => fmt.format(d));
}

function longWeekday(dayIndex: number, locale: string): string {
  const fmt = cached(weekdayLongFormats, locale, () => new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }));
  return fmt.format(WEEK_DATES[dayIndex]!);
}

/** Localized equivalent of `@talorys/shared`'s `describeSchedule` for the web UI. */
export function formatSchedule(spec: ScheduleSpec, i18n: Pick<I18n, "language" | "locale" | "t">): string {
  switch (spec.type) {
    case "once":
      return i18n.t("schedule.once", { at: formatWallDateTime(spec.at, i18n.locale) });
    case "daily":
      return i18n.t("schedule.daily", { time: formatWallTime(spec.time, i18n.locale) });
    case "weekly": {
      const days = [...new Set(spec.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
      const time = formatWallTime(spec.time, i18n.locale);
      if (days.length === 0) return i18n.t("automations.noDaysSelected");
      const key = days.join("");
      if (days.length === 7) return i18n.t("schedule.daily", { time });
      if (key === "12345") return i18n.t("schedule.weekdays", { time });
      if (key === "06") return i18n.t("schedule.weekends", { time });
      const names = days.map((d) => longWeekday(d, i18n.locale));
      return i18n.t("schedule.weekly", { days: joinList(names, i18n.locale), time });
    }
    case "monthly": {
      const safeDay = Number.isInteger(spec.day) ? spec.day : 1;
      const day = i18n.language === "en" ? englishOrdinal(safeDay) : cached(numberFormats, i18n.locale, () => new Intl.NumberFormat(i18n.locale)).format(safeDay);
      const time = formatWallTime(spec.time, i18n.locale);
      return safeDay > 28
        ? i18n.t("schedule.monthlyFallback", { day, time })
        : i18n.t("schedule.monthly", { day, time });
    }
    case "interval": {
      const { minutes } = spec;
      if (!Number.isInteger(minutes) || minutes <= 0) return i18n.t("automations.invalidSchedule");
      if (minutes % 1440 === 0) return i18n.t("schedule.intervalDays", { count: minutes / 1440 });
      if (minutes % 60 === 0) return i18n.t("schedule.intervalHours", { count: minutes / 60 });
      if (minutes > 60) return i18n.t("schedule.intervalHoursMinutes", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
      return i18n.t("schedule.intervalMinutes", { count: minutes });
    }
  }
}
