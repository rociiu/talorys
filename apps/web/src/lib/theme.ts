export type ThemePreference = "system" | "light" | "dark";

const KEY = "talorys.theme";
let activePref: ThemePreference = "system";
let media: MediaQueryList | null = null;

function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function resolveTheme(pref: ThemePreference): "light" | "dark" {
  if (pref !== "system") return pref;
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function syncDocumentClass(pref: ThemePreference): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("dark", resolveTheme(pref) === "dark");
}

/** Stable listener reference so removeEventListener always detaches the exact registered handler. */
function onSystemThemeChange(): void {
  if (activePref === "system") syncDocumentClass("system");
}

function detachMediaListener(): void {
  if (media) {
    media.removeEventListener("change", onSystemThemeChange);
    media = null;
  }
}

export function getThemePreference(): ThemePreference {
  return activePref;
}

export function applyTheme(pref: ThemePreference): void {
  const normalized: ThemePreference = isThemePreference(pref) ? pref : "system";
  activePref = normalized;
  try {
    localStorage.setItem(KEY, normalized);
  } catch {
    /* storage unavailable */
  }
  syncDocumentClass(normalized);
  detachMediaListener();
  if (normalized === "system" && typeof window !== "undefined" && typeof window.matchMedia === "function") {
    media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", onSystemThemeChange);
  }
}

/** Applies the last known theme before first render (no inline scripts under our CSP). */
export function initTheme(): void {
  let pref: ThemePreference = "system";
  try {
    const stored = localStorage.getItem(KEY);
    if (isThemePreference(stored)) pref = stored;
  } catch {
    /* ignore */
  }
  applyTheme(pref);
}

/** Detaches listeners and resets module state (for unit tests). */
export function resetThemeState(): void {
  detachMediaListener();
  activePref = "system";
}
