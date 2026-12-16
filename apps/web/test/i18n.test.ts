import { afterEach, describe, expect, it, vi } from "vitest";
import { format, formatMessage, translate } from "../src/lib/i18n/core";
import { en } from "../src/lib/i18n/en";
import { ko } from "../src/lib/i18n/ko";
import { pl } from "../src/lib/i18n/pl";
import { zhCN } from "../src/lib/i18n/zhCN";
import { zhTW } from "../src/lib/i18n/zhTW";
import { browserLanguage, type I18n } from "../src/lib/i18n";
import { translateApiError, translatePasswordPolicy } from "../src/lib/i18n/errors";
import { formatSchedule } from "../src/lib/i18n/schedule";
import { ApiError } from "../src/lib/api";
import { formatDateTime, relativeTime } from "../src/lib/utils";

describe("translate", () => {
  it("returns the English message", () => {
    expect(translate("en", "en", "login.unlock")).toBe("Unlock");
  });

  it("fills placeholders and formats numbers for the locale", () => {
    expect(translate("en", "en", "login.tryAgainIn", { seconds: 30 })).toBe("Try again in 30s");
    expect(translate("en", "de-DE", "login.tryAgainIn", { seconds: 1500 })).toBe("Try again in 1.500s");
  });

  it("keeps elements as separate parts for rich messages", () => {
    const command = { element: "code" };
    expect(format("en", "en", "login.notConfigured", { command })).toEqual([
      "This deployment has no owner password configured yet. Run ",
      command,
      " again to finish setup.",
    ]);
  });

  it("has no empty English messages", () => {
    for (const [key, message] of Object.entries(en)) expect(message, key).not.toBe("");
  });

  it("returns the Korean message", () => {
    expect(translate("ko", "ko", "login.unlock")).toBe("잠금 해제");
    expect(translate("ko", "ko", "login.tryAgainIn", { seconds: 30 })).toBe("30초 뒤에 다시 시도");
    expect(translate("ko", "ko", "time.justNow")).toBe("방금");
  });

  it("returns Simplified and Traditional Chinese messages", () => {
    expect(translate("zh-CN", "zh-CN", "login.unlock")).toBe("解锁");
    expect(translate("zh-TW", "zh-TW", "login.unlock")).toBe("解鎖");
    expect(translate("zh-CN", "zh-CN", "notifications.titleUnread", { count: 3 })).toBe("通知（3 条未读）");
    expect(translate("zh-TW", "zh-TW", "notifications.titleUnread", { count: 3 })).toBe("通知（3 則未讀）");
  });

  it("returns Polish messages with proper plural categories", () => {
    expect(translate("pl", "pl", "login.unlock")).toBe("Odblokuj");
    expect(translate("pl", "pl", "plan.taskCount", { count: 1 })).toContain("1");
    expect(translate("pl", "pl", "plan.taskCount", { count: 3 })).not.toBe(translate("pl", "pl", "plan.taskCount", { count: 5 }));
  });

  it("uses the singular English plan prompt for one task", () => {
    expect(translate("en", "en", "today.planPrompt", { project: "Launch", count: 1 })).toContain("1 task has an approaching deadline");
    expect(translate("en", "en", "today.planPrompt", { project: "Launch", count: 2 })).toContain("2 tasks have approaching deadlines");
  });
});

type Message = string | Record<string, string>;
const dictionaries: Record<string, Record<string, Message>> = { ko, pl, "zh-CN": zhCN, "zh-TW": zhTW };
const english = en as unknown as Record<string, Message>;

function texts(message: Message): string[] {
  return typeof message === "string" ? [message] : Object.values(message);
}

function placeholders(message: Message): string[] {
  return [...new Set(texts(message).flatMap((text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!)))].sort();
}

describe("translation dictionaries", () => {
  it.each(Object.entries(dictionaries))("%s has every English key", (_, dictionary) => {
    expect(Object.keys(dictionary).sort()).toEqual(Object.keys(en).sort());
  });

  it.each(Object.entries(dictionaries))("%s preserves placeholders and has no empty messages", (_, dictionary) => {
    for (const [key, message] of Object.entries(dictionary)) {
      expect(placeholders(message), key).toEqual(placeholders(english[key]!));
      for (const text of texts(message)) expect(text, key).not.toBe("");
    }
  });
});

describe("browserLanguage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["zh", "zh-CN"],
    ["zh-CN", "zh-CN"],
    ["zh-SG", "zh-CN"],
    ["zh-Hans-CN", "zh-CN"],
    ["zh-TW", "zh-TW"],
    ["zh-HK", "zh-TW"],
    ["zh-MO", "zh-TW"],
    ["zh-Hant", "zh-TW"],
    ["zh-Hant-HK", "zh-TW"],
  ] as const)("maps %s to %s", (tag, language) => {
    vi.stubGlobal("navigator", { languages: [tag], language: tag });
    expect(browserLanguage()).toBe(language);
  });

  it("uses the first supported browser language", () => {
    vi.stubGlobal("navigator", { languages: ["fr-FR", "zh-Hant-HK", "en-US"], language: "fr-FR" });
    expect(browserLanguage()).toBe("zh-TW");
  });

  it("falls back to navigator.language and then English", () => {
    vi.stubGlobal("navigator", { languages: [], language: "ko-KR" });
    expect(browserLanguage()).toBe("ko");
    vi.stubGlobal("navigator", { languages: ["pl-PL"], language: "pl-PL" });
    expect(browserLanguage()).toBe("pl");
    vi.stubGlobal("navigator", { languages: ["fr-FR"], language: "fr-FR" });
    expect(browserLanguage()).toBe("en");
  });
});

describe("formatMessage", () => {
  const files = { one: "{count} plik", few: "{count} pliki", many: "{count} plików", other: "{count} pliku" };

  it("picks the plural form for the language", () => {
    expect(formatMessage(files, "pl", "pl", { count: 1 }).join("")).toBe("1 plik");
    expect(formatMessage(files, "pl", "pl", { count: 3 }).join("")).toBe("3 pliki");
    expect(formatMessage(files, "pl", "pl", { count: 5 }).join("")).toBe("5 plików");
    expect(formatMessage(files, "pl", "pl", { count: 22 }).join("")).toBe("22 pliki");
    expect(formatMessage(files, "pl", "pl", { count: 1.5 }).join("")).toBe("1,5 pliku");
  });

  it("falls back to the other form when a category is missing", () => {
    expect(formatMessage({ other: "{count} items" }, "en", "en", { count: 1 }).join("")).toBe("1 items");
  });

  it("leaves placeholders without a value as written", () => {
    expect(formatMessage("Hello {name}", "en", "en").join("")).toBe("Hello {name}");
  });
});

describe("display formatters", () => {
  // English messages with a Polish locale, as with "system" in a Polish browser before a Polish translation exists.
  const i18n = (locale: string) => ({ locale, t: (key: "time.justNow" | "time.inAMoment") => translate("en", locale, key) }) as Parameters<typeof relativeTime>[1];

  it("formats relative times in the given locale", () => {
    const yesterday = new Date(Date.now() - 86400_000).toISOString();
    expect(relativeTime(yesterday, i18n("en"))).toBe("yesterday");
    expect(relativeTime(yesterday, i18n("pl"))).toBe("wczoraj");
    expect(relativeTime(new Date(Date.now() - 1000).toISOString(), i18n("pl"))).toBe("just now");
    expect(relativeTime(new Date(Date.now() + 5000).toISOString(), i18n("pl"))).toBe("in a moment");
  });

  it("formats dates in the given locale and the owner's timezone", () => {
    const iso = `${new Date().getFullYear()}-03-05T12:00:00Z`;
    expect(formatDateTime(iso, "UTC", "en", { dateOnly: true })).toBe("Mar 5");
    expect(formatDateTime(iso, "UTC", "pl", { dateOnly: true })).toBe("5 mar");
  });
});

describe("formatSchedule", () => {
  const makeI18n = (language: "en" | "pl"): Pick<I18n, "language" | "locale" | "t"> => ({
    language,
    locale: language,
    t: (key, ...params) => translate(language, language, key, ...params),
  });

  it("formats schedules in English matching describeSchedule", () => {
    const enI18n = makeI18n("en");
    expect(formatSchedule({ type: "once", at: "2026-12-24T18:00" }, enI18n)).toBe("Once at 2026-12-24 18:00");
    expect(formatSchedule({ type: "daily", time: "09:00" }, enI18n)).toBe("Every day at 09:00");
    expect(formatSchedule({ type: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" }, enI18n)).toBe("Every weekday at 09:00");
    expect(formatSchedule({ type: "weekly", days: [0, 6], time: "10:00" }, enI18n)).toBe("Every weekend day at 10:00");
    expect(formatSchedule({ type: "monthly", day: 28, time: "09:00" }, enI18n)).toBe("Monthly on the 28th at 09:00");
    expect(formatSchedule({ type: "monthly", day: 31, time: "09:00" }, enI18n)).toBe("Monthly on the 31st at 09:00, or the last day of shorter months");
    expect(formatSchedule({ type: "interval", minutes: 60 }, enI18n)).toBe("Every hour");
    expect(formatSchedule({ type: "interval", minutes: 90 }, enI18n)).toBe("Every 1 h 30 min");
  });

  it("formats schedules in Polish", () => {
    const plI18n = makeI18n("pl");
    expect(formatSchedule({ type: "monthly", day: 31, time: "09:00" }, plI18n)).toBe("Co miesiąc 31. o 09:00 lub ostatniego dnia krótszych miesięcy");
    expect(formatSchedule({ type: "interval", minutes: 180 }, plI18n)).toContain("3");
  });
});

describe("error translation", () => {
  const plI18n: Pick<I18n, "t"> = {
    t: (key, ...params) => translate("pl", "pl", key, ...params),
  };

  it("translates password policy codes", () => {
    expect(translatePasswordPolicy("PASSWORD_TOO_SHORT", plI18n)).toBe(translate("pl", "pl", "errors.passwordTooShort", { min: 10 }));
    expect(translatePasswordPolicy("PASSWORD_COMMON_WORD", plI18n)).toBe(translate("pl", "pl", "errors.passwordCommonWord"));
  });

  it("translates ApiError by reason and falls back to message when unknown", () => {
    const withReason = new ApiError(401, "UNAUTHORIZED", "Incorrect password.", undefined, "INCORRECT_PASSWORD");
    expect(translateApiError(withReason, plI18n, "fallback")).toBe(translate("pl", "pl", "errors.incorrectPassword"));

    const withDetails = new ApiError(400, "VALIDATION_ERROR", "Newer backup", { version: 9 }, "BACKUP_VERSION_UNSUPPORTED");
    expect(translateApiError(withDetails, plI18n, "fallback")).toBe(translate("pl", "pl", "errors.backupVersionUnsupported", { version: 9 }));

    const withoutReason = new ApiError(400, "VALIDATION_ERROR", "Custom server error");
    expect(translateApiError(withoutReason, plI18n, "fallback")).toBe("Custom server error");
  });
});
