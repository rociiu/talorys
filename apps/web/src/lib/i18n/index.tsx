import { Fragment, type ReactNode, useSyncExternalStore } from "react";
import type { Language } from "@talorys/shared";
import { format, isLanguage, loadLanguage, type MessageKey, type MessageParams, translate } from "./core";

export type { MessageKey, PlainMessageKey } from "./core";
export type LanguagePreference = "system" | Language;

/** Each language's name in that language, as shown in the language picker. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: "English", ko: "한국어", pl: "Polski", "zh-CN": "简体中文", "zh-TW": "繁體中文" };

export interface I18n {
  /** What the owner picked in Settings. */
  preference: LanguagePreference;
  /** The language messages are shown in. */
  language: Language;
  /** BCP 47 locale for dates and numbers. With "system" it is the browser's, as before localization. */
  locale: string;
  t<K extends MessageKey>(key: K, ...params: MessageParams<K, string>): string;
  /** Like t, but parameters may be elements, for messages with links or code inside. */
  rich<K extends MessageKey>(key: K, ...params: MessageParams<K, ReactNode>): ReactNode;
}

const KEY = "talorys.language";

/** The first browser language we have messages for, else English. */
export function browserLanguage(): Language {
  if (typeof navigator === "undefined") return "en";
  for (const tag of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const normalized = tag?.toLowerCase();
    const base = normalized?.split("-")[0];
    if (base === "zh") {
      return /(?:^|-)(?:hant|tw|hk|mo)(?:-|$)/.test(normalized) ? "zh-TW" : "zh-CN";
    }
    if (isLanguage(base)) return base;
  }
  return "en";
}

function create(preference: LanguagePreference): I18n {
  const language = preference === "system" ? browserLanguage() : preference;
  const locale = preference === "system" ? new Intl.NumberFormat().resolvedOptions().locale : language;
  return {
    preference,
    language,
    locale,
    t: (key, ...params) => translate(language, locale, key, ...params),
    rich: (key, ...[params]) => format<ReactNode>(language, locale, key, params).map((part, i) => <Fragment key={i}>{part}</Fragment>),
  };
}

let current: I18n | null = null;
let languageRequest = 0;
const listeners = new Set<() => void>();
const onBrowserChange = () => applyLanguage("system");

export async function applyLanguage(preference: LanguagePreference): Promise<void> {
  try {
    localStorage.setItem(KEY, preference);
  } catch {
    /* storage unavailable */
  }
  const request = ++languageRequest;
  let next = create(preference);
  if (current?.preference === preference && current.language === next.language && current.locale === next.locale) return;
  if (typeof window !== "undefined") {
    window.removeEventListener("languagechange", onBrowserChange);
    if (preference === "system") window.addEventListener("languagechange", onBrowserChange);
  }
  if (next.language !== "en") {
    try {
      await loadLanguage(next.language);
    } catch {
      // Keep English available offline and allow the next language selection to retry.
      next = create("en");
    }
    if (request !== languageRequest) return;
  }
  current = next;
  if (typeof document !== "undefined") document.documentElement.lang = current.language;
  for (const listener of listeners) listener();
}

/** Applies the last known language before first render, so the sign-in screen is translated too. */
export function initLanguage(): Promise<void> {
  let preference: LanguagePreference = "system";
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "system" || isLanguage(stored)) preference = stored;
  } catch {
    /* ignore */
  }
  return applyLanguage(preference);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): I18n {
  if (!current) {
    current = create("en");
    void initLanguage();
  }
  return current;
}

/** The active language for code outside React. Components use `useI18n`, which also follows changes. */
export function i18nNow(): I18n {
  return snapshot();
}

/** The active language, its message lookup and its formatting locale. Re-renders when the language changes. */
export function useI18n(): I18n {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
