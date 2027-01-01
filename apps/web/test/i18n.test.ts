import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLanguage, format, formatMessage, translate } from "../src/lib/i18n/core";
import { en } from "../src/lib/i18n/en";
import { ko } from "../src/lib/i18n/ko";
import { pl } from "../src/lib/i18n/pl";
import { zhCN } from "../src/lib/i18n/zhCN";
import { zhTW } from "../src/lib/i18n/zhTW";
import { applyLanguage, browserLanguage, i18nNow, type I18n } from "../src/lib/i18n";
import { translateApiError, translatePasswordPolicy, translateValidationDetails, translateZodError } from "../src/lib/i18n/errors";
import { formatSchedule, formatWallDateTime, formatWallTime } from "../src/lib/i18n/schedule";
import { ApiError } from "../src/lib/api";
import { formatDateTime, relativeTime } from "../src/lib/utils";
import { LANGUAGES, scheduleSpecSchema, serializeZodIssues, settingsSchema, taskCreateSchema, type Language } from "@talorys/shared";

beforeAll(async () => { await Promise.all(LANGUAGES.map(loadLanguage)); });

it("keeps the latest choice when a dictionary finishes loading late", async () => {
  await applyLanguage("en");
  const pending = applyLanguage("pl");
  await applyLanguage("en");
  await pending;
  expect(i18nNow().language).toBe("en");
});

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
      const expected = placeholders(english[key]!);
      expect(placeholders(message), key).toEqual(expected);
      for (const text of texts(message)) {
        expect(text, key).not.toBe("");
        // Every individual plural form must only use valid placeholders from English.
        const formPlaceholders = [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!))];
        for (const p of formPlaceholders) expect(expected, `${key} (${p})`).toContain(p);
      }
    }
  });

  it("provides one, few, many and other plural forms for every Polish plural message", () => {
    for (const [key, message] of Object.entries(english)) {
      if (typeof message === "string") continue;
      const plMsg = (pl as unknown as Record<string, Record<string, string>>)[key];
      expect(plMsg, key).toBeDefined();
      for (const category of ["one", "few", "many", "other"] as const) {
        expect(plMsg?.[category], `${key}.${category}`).toBeTruthy();
      }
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
  const makeI18n = (language: Language, locale: string = language): Pick<I18n, "language" | "locale" | "t"> => ({
    language,
    locale,
    t: (key, ...params) => translate(language, locale, key, ...params),
  });

  it("formats schedules in English with locale-aware wall-clock presentation", () => {
    const enUS = makeI18n("en", "en-US");
    const enGB = makeI18n("en", "en-GB");
    expect(formatSchedule({ type: "once", at: "2026-12-24T18:00" }, enUS)).toBe("Once at Dec 24, 2026, 18:00");
    expect(formatSchedule({ type: "once", at: "2026-12-24T18:00" }, enGB)).toBe("Once at 24 Dec 2026, 18:00");
    expect(formatSchedule({ type: "daily", time: "07:30" }, enUS)).toBe("Every day at 07:30");
    expect(formatSchedule({ type: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" }, enUS)).toBe("Every weekday at 09:00");
    expect(formatSchedule({ type: "weekly", days: [0, 6], time: "10:00" }, enUS)).toBe("Every weekend day at 10:00");
    expect(formatSchedule({ type: "monthly", day: 28, time: "09:00" }, enUS)).toBe("Monthly on the 28th at 09:00");
    expect(formatSchedule({ type: "monthly", day: 29, time: "09:00" }, enUS)).toBe("Monthly on the 29th at 09:00, or the last day of shorter months");
    expect(formatSchedule({ type: "monthly", day: 30, time: "09:00" }, enUS)).toBe("Monthly on the 30th at 09:00, or the last day of shorter months");
    expect(formatSchedule({ type: "monthly", day: 31, time: "09:00" }, enUS)).toBe("Monthly on the 31st at 09:00, or the last day of shorter months");
    expect(formatSchedule({ type: "interval", minutes: 60 }, enUS)).toBe("Every hour");
    expect(formatSchedule({ type: "interval", minutes: 90 }, enUS)).toBe("Every 1 h 30 min");
  });

  it("formats midnight, noon, and DST-transition wall times without timezone drift", () => {
    expect(formatWallTime("00:00", "en-US")).toBe("00:00");
    expect(formatWallTime("12:00", "en-US")).toBe("12:00");
    expect(formatWallTime("00:00", "pl")).toBe("00:00");
    expect(formatWallTime("12:00", "pl")).toBe("12:00");
    // US spring-forward gap & fall-back overlap stay exact wall-clock values.
    expect(formatWallDateTime("2026-03-08T02:30", "en-US")).toBe("Mar 8, 2026, 02:30");
    expect(formatWallDateTime("2026-11-01T01:30", "en-US")).toBe("Nov 1, 2026, 01:30");
    expect(formatWallDateTime("2026-03-08T02:30", "pl")).toBe("8 mar 2026, 02:30");
  });

  it("formats schedules in Polish, Korean, and Chinese with proper Polish plurals", () => {
    const plI18n = makeI18n("pl");
    expect(formatSchedule({ type: "once", at: "2026-12-24T18:00" }, plI18n)).toBe("Jednorazowo 24 gru 2026, 18:00");
    expect(formatSchedule({ type: "monthly", day: 31, time: "09:00" }, plI18n)).toBe("Co miesiąc 31. o 09:00 lub ostatniego dnia krótszych miesięcy");
    expect(formatSchedule({ type: "interval", minutes: 60 }, plI18n)).toBe("Co godzinę");
    expect(formatSchedule({ type: "interval", minutes: 180 }, plI18n)).toBe("Co 3 godziny");
    expect(formatSchedule({ type: "interval", minutes: 300 }, plI18n)).toBe("Co 5 godzin");
    expect(formatSchedule({ type: "interval", minutes: 1440 * 2 }, plI18n)).toBe("Co 2 dni");
    expect(formatSchedule({ type: "interval", minutes: 1440 * 5 }, plI18n)).toBe("Co 5 dni");
    expect(formatSchedule({ type: "weekly", days: [1, 3], time: "09:00" }, plI18n)).toContain("poniedziałek");

    expect(formatSchedule({ type: "once", at: "2026-12-24T18:00" }, makeI18n("ko"))).toContain("2026년 12월 24일");
    expect(formatSchedule({ type: "once", at: "2026-12-24T18:00" }, makeI18n("zh-CN"))).toContain("2026年12月24日");
    expect(formatSchedule({ type: "once", at: "2026-12-24T18:00" }, makeI18n("zh-TW"))).toContain("2026年12月24日");
  });

  it("never throws when passed malformed schedule inputs", () => {
    const plI18n = makeI18n("pl");
    expect(() => formatSchedule({ type: "once", at: "not-a-date" }, plI18n)).not.toThrow();
    expect(() => formatSchedule({ type: "daily", time: "" }, plI18n)).not.toThrow();
    expect(() => formatSchedule({ type: "weekly", days: [], time: "bad" }, plI18n)).not.toThrow();
    expect(() => formatSchedule({ type: "monthly", day: Number.NaN, time: "bad" }, plI18n)).not.toThrow();
    expect(() => formatSchedule({ type: "interval", minutes: Number.NaN }, plI18n)).not.toThrow();
  });
});

describe("error and validation translation", () => {
  const makeI18n = (language: Language): Pick<I18n, "t"> => ({
    t: (key, ...params) => translate(language, language, key, ...params),
  });
  const plI18n = makeI18n("pl");

  it("translates password policy codes in all five languages", () => {
    for (const lang of LANGUAGES) {
      const i18n = makeI18n(lang);
      expect(translatePasswordPolicy("PASSWORD_TOO_SHORT", i18n)).toBe(translate(lang, lang, "errors.passwordTooShort", { min: 10 }));
      expect(translatePasswordPolicy("PASSWORD_COMMON_WORD", i18n)).toBe(translate(lang, lang, "errors.passwordCommonWord"));
    }
  });

  it("translates ApiError by reason and falls back safely on unknown or legacy errors", () => {
    const withReason = new ApiError(401, "UNAUTHORIZED", "Incorrect password.", undefined, "INCORRECT_PASSWORD");
    expect(translateApiError(withReason, plI18n, "fallback")).toBe(translate("pl", "pl", "errors.incorrectPassword"));

    const withDetails = new ApiError(400, "VALIDATION_ERROR", "Newer backup", { version: 9 }, "BACKUP_VERSION_UNSUPPORTED");
    expect(translateApiError(withDetails, plI18n, "fallback")).toBe(translate("pl", "pl", "errors.backupVersionUnsupported", { version: 9 }));

    const unknownReason = new ApiError(400, "VALIDATION_ERROR", "Legacy English server message", undefined, "FUTURE_UNKNOWN_CODE" as never);
    expect(translateApiError(unknownReason, plI18n, "fallback")).toBe("Legacy English server message");

    const malformedDetails = new ApiError(400, "VALIDATION_ERROR", "Malformed fallback", [null, 42, { bad: true }, { code: "too_small", minimum: Number.NaN }]);
    expect(translateApiError(malformedDetails, plI18n, "fallback")).toBe(translate("pl", "pl", "validation.invalidInput"));

    const emptyMessage = new ApiError(500, "INTERNAL_ERROR", "   ");
    expect(translateApiError(emptyMessage, plI18n, "localized-fallback")).toBe("localized-fallback");
  });

  it("translates structured backend validation errors across all five languages", () => {
    const badTask = taskCreateSchema.safeParse({ title: "", priority: "extreme" });
    expect(badTask.success).toBe(false);
    const badTz = settingsSchema.shape.timezone.safeParse("Mars/Base");
    expect(badTz.success).toBe(false);
    const badModel = settingsSchema.shape.model.safeParse("not-a-model");
    expect(badModel.success).toBe(false);

    for (const lang of LANGUAGES) {
      const i18n = makeI18n(lang);
      if (!badTask.success) {
        const err = new ApiError(400, "VALIDATION_ERROR", "title: Too small", serializeZodIssues(badTask.error));
        expect(translateApiError(err, i18n, "fallback")).toBe(translate(lang, lang, "validation.required"));
      }
      if (!badTz.success) {
        const err = new ApiError(400, "VALIDATION_ERROR", "timezone: Unknown IANA timezone", serializeZodIssues(badTz.error));
        expect(translateApiError(err, i18n, "fallback")).toBe(translate(lang, lang, "validation.invalidTimezone"));
      }
      if (!badModel.success) {
        const err = new ApiError(400, "VALIDATION_ERROR", "model: Must be a Workers AI model id", serializeZodIssues(badModel.error));
        expect(translateApiError(err, i18n, "fallback")).toBe(translate(lang, lang, "validation.invalidModelId"));
      }
      expect(translateValidationDetails([{ path: "url", code: "invalid_format", format: "url", message: "Invalid URL" }], i18n)).toBe(
        translate(lang, lang, "validation.invalidUrl"),
      );
      expect(translateValidationDetails([{ path: "limit", code: "too_big", origin: "number", maximum: 500, message: "Too big" }], i18n)).toBe(
        translate(lang, lang, "validation.numberMax", { max: 500 }),
      );
    }
  });

  it("translates client-side automation schedule validation errors in all languages", () => {
    const cases: [unknown, (lang: Language) => string][] = [
      [{ type: "weekly", days: [], time: "09:00" }, (l) => translate(l, l, "validation.scheduleNoDays")],
      [{ type: "daily", time: "99:99" }, (l) => translate(l, l, "validation.scheduleInvalidTime")],
      [{ type: "once", at: "" }, (l) => translate(l, l, "validation.scheduleInvalidDatetime")],
      [{ type: "once", at: "2026-02-31T09:00" }, (l) => translate(l, l, "validation.scheduleInvalidDate")],
      [{ type: "monthly", day: 32, time: "09:00" }, (l) => translate(l, l, "validation.scheduleDayRange", { min: 1, max: 31 })],
      [{ type: "interval", minutes: 5 }, (l) => translate(l, l, "validation.scheduleIntervalMin", { min: 15 })],
      [{ type: "interval", minutes: 50000 }, (l) => translate(l, l, "validation.scheduleIntervalMax", { max: 44640 })],
    ];
    for (const [input, expectedFor] of cases) {
      const parsed = scheduleSpecSchema.safeParse(input);
      expect(parsed.success).toBe(false);
      if (parsed.success) continue;
      for (const lang of LANGUAGES) {
        expect(translateZodError(parsed.error, makeI18n(lang), "fallback")).toBe(expectedFor(lang));
      }
    }
  });
});
