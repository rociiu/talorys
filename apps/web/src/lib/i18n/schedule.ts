import type { ScheduleSpec } from "@talorys/shared";
import type { I18n } from "./index";

// 2023-01-01 is a Sunday, so UTC day index 0..6 maps directly to Sun..Sat.
const WEEK_DATES = Array.from({ length: 7 }, (_, i) => new Date(Date.UTC(2023, 0, 1 + i)));

function englishOrdinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

function joinList(items: string[], locale: string): string {
  if (items.length <= 1) return items[0] ?? "";
  if (typeof Intl !== "undefined" && "ListFormat" in Intl) {
    return new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(items);
  }
  return items.join(", ");
}

/** Short weekday names (Sun..Sat) formatted for `locale`. */
export function shortWeekdays(locale: string): string[] {
  const fmt = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  return WEEK_DATES.map((d) => fmt.format(d));
}

function longWeekday(dayIndex: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(WEEK_DATES[dayIndex]!);
}

/** Localized equivalent of `@talorys/shared`'s `describeSchedule` for the web UI. */
export function formatSchedule(spec: ScheduleSpec, i18n: Pick<I18n, "language" | "locale" | "t">): string {
  switch (spec.type) {
    case "once":
      return i18n.t("schedule.once", { at: spec.at.replace("T", " ") });
    case "daily":
      return i18n.t("schedule.daily", { time: spec.time });
    case "weekly": {
      const days = [...new Set(spec.days)].sort((a, b) => a - b);
      const key = days.join("");
      if (days.length === 7) return i18n.t("schedule.daily", { time: spec.time });
      if (key === "12345") return i18n.t("schedule.weekdays", { time: spec.time });
      if (key === "06") return i18n.t("schedule.weekends", { time: spec.time });
      const names = days.map((d) => longWeekday(d, i18n.locale));
      return i18n.t("schedule.weekly", { days: joinList(names, i18n.locale), time: spec.time });
    }
    case "monthly": {
      const day = i18n.language === "en" ? englishOrdinal(spec.day) : String(spec.day);
      return spec.day > 28
        ? i18n.t("schedule.monthlyFallback", { day, time: spec.time })
        : i18n.t("schedule.monthly", { day, time: spec.time });
    }
    case "interval": {
      const { minutes } = spec;
      if (minutes % 1440 === 0) return i18n.t("schedule.intervalDays", { count: minutes / 1440 });
      if (minutes % 60 === 0) return i18n.t("schedule.intervalHours", { count: minutes / 60 });
      if (minutes > 60) return i18n.t("schedule.intervalHoursMinutes", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
      return i18n.t("schedule.intervalMinutes", { count: minutes });
    }
  }
}
