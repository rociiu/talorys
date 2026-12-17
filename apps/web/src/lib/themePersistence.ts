import type { QueryClient } from "@tanstack/react-query";
import type { Settings } from "@talorys/shared";
import { errorMessage, type PushToast } from "../hooks/toast";
import { api } from "./api";
import { i18nNow } from "./i18n";
import { applyTheme, getThemePreference, type ThemePreference } from "./theme";

const SETTINGS_KEY = ["settings"] as const;
const SESSION_KEY = ["session"] as const;

export interface ThemeCoordinatorDeps {
  persist?: (theme: ThemePreference) => Promise<{ settings: Settings }>;
  apply?: (theme: ThemePreference) => void;
  getApplied?: () => ThemePreference;
}

export interface SetThemeContext {
  qc: QueryClient;
  toast: PushToast;
  showSavedToast?: boolean;
}

/**
 * Shared single-flight coordinator for theme persistence across Settings and Command Palette.
 *
 * Guarantees at most one PATCH /settings theme write is in flight at any time so older
 * delayed requests can never reach the server after newer clicks and overwrite them.
 * Keeps optimistic UI responsive, coalesces intermediate clicks while a write is active,
 * protects pending optimistic state from stale background refetches, and rolls back to
 * the exact last confirmed server preference (including "system") on final failure.
 */
export class ThemePersistenceCoordinator {
  private readonly persist: (theme: ThemePreference) => Promise<{ settings: Settings }>;
  private readonly apply: (theme: ThemePreference) => void;
  private readonly getApplied: () => ThemePreference;

  private confirmedTheme: ThemePreference | null = null;
  private desiredTheme: ThemePreference | null = null;
  private inFlightTheme: ThemePreference | null = null;
  private flushPromise: Promise<void> | null = null;
  private showSavedToastForLatest = false;
  private latestQc: QueryClient | null = null;
  private latestToast: PushToast | null = null;
  private listeners = new Set<() => void>();

  constructor(deps: ThemeCoordinatorDeps = {}) {
    this.persist = deps.persist ?? ((theme) => api<{ settings: Settings }>("/settings", { method: "PATCH", body: { theme } }));
    this.apply = deps.apply ?? applyTheme;
    this.getApplied = deps.getApplied ?? getThemePreference;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  isPending(): boolean {
    return this.flushPromise !== null;
  }

  getPendingTheme(): ThemePreference | null {
    return this.flushPromise !== null ? this.desiredTheme : null;
  }

  getConfirmedTheme(): ThemePreference | null {
    return this.confirmedTheme;
  }

  getInFlightTheme(): ThemePreference | null {
    return this.inFlightTheme;
  }

  /**
   * Reconciles a background GET /settings (or non-theme PATCH /settings) response with any
   * in-flight optimistic theme update so stale responses never override pending theme state.
   */
  reconcileFetchedSettings(settings: Settings): Settings {
    if (this.flushPromise !== null && this.desiredTheme !== null) {
      return { ...settings, theme: this.desiredTheme };
    }
    this.confirmedTheme = settings.theme;
    return settings;
  }

  /**
   * Reconciles a background GET /auth/session response with any in-flight optimistic theme update.
   */
  reconcileFetchedSession<T extends { theme?: ThemePreference }>(session: T): T {
    if (this.flushPromise !== null && this.desiredTheme !== null) {
      return { ...session, theme: this.desiredTheme };
    }
    if (session.theme) {
      this.confirmedTheme = session.theme;
    }
    return session;
  }

  private patchThemeCaches(qc: QueryClient, theme: ThemePreference): void {
    qc.setQueryData<Settings>(SETTINGS_KEY, (prev) => (prev ? { ...prev, theme } : prev));
    qc.setQueryData<{ theme?: ThemePreference }>(SESSION_KEY, (prev) => (prev ? { ...prev, theme } : prev));
  }

  setTheme(next: ThemePreference, ctx: SetThemeContext): Promise<void> {
    this.latestQc = ctx.qc;
    this.latestToast = ctx.toast;
    this.showSavedToastForLatest = Boolean(ctx.showSavedToast);

    if (!this.flushPromise) {
      const baseline =
        ctx.qc.getQueryData<Settings>(SETTINGS_KEY)?.theme ??
        ctx.qc.getQueryData<{ theme?: ThemePreference }>(SESSION_KEY)?.theme ??
        this.confirmedTheme ??
        this.getApplied();
      this.confirmedTheme = baseline;

      // Coalesce duplicate request when already persisted and applied.
      if (next === this.confirmedTheme && this.getApplied() === next) {
        return Promise.resolve();
      }
    } else if (next === this.desiredTheme) {
      // Already queued/in-flight for this exact preference.
      return this.flushPromise;
    }

    this.desiredTheme = next;
    this.apply(next);
    this.patchThemeCaches(ctx.qc, next);

    // Cancel any in-flight settings/session refetches so stale GETs don't race with optimistic state.
    void ctx.qc.cancelQueries({ queryKey: SETTINGS_KEY });
    void ctx.qc.cancelQueries({ queryKey: SESSION_KEY });

    if (!this.flushPromise) {
      this.flushPromise = this.runFlushLoop();
      this.notify();
    }
    return this.flushPromise;
  }

  private async runFlushLoop(): Promise<void> {
    try {
      while (this.desiredTheme !== null && this.desiredTheme !== this.confirmedTheme) {
        const target = this.desiredTheme;
        this.inFlightTheme = target;
        try {
          const { settings } = await this.persist(target);
          this.confirmedTheme = settings.theme;
          this.inFlightTheme = null;

          if (this.desiredTheme === target) {
            this.apply(settings.theme);
            if (this.latestQc) {
              // Update only `theme` when cached settings already exist so concurrent edits to
              // unrelated settings fields are never overwritten by a stale response snapshot.
              this.latestQc.setQueryData<Settings>(SETTINGS_KEY, (prev) => (prev ? { ...prev, theme: settings.theme } : settings));
              this.latestQc.setQueryData<{ theme?: ThemePreference }>(SESSION_KEY, (prev) =>
                prev ? { ...prev, theme: settings.theme } : prev,
              );
            }
            if (this.showSavedToastForLatest && this.latestToast) {
              this.latestToast(i18nNow().t("settings.saved"));
            }
            break;
          }
          // Otherwise a newer preference was requested while `target` was in flight; continue loop.
        } catch (error) {
          this.inFlightTheme = null;
          if (this.desiredTheme !== target) {
            // Superseded by a newer preference while in flight; continue to attempt the newer value.
            continue;
          }
          const rollback: ThemePreference = this.confirmedTheme ?? "system";
          this.apply(rollback);
          if (this.latestQc) {
            this.patchThemeCaches(this.latestQc, rollback);
          }
          if (this.latestToast) {
            this.latestToast(errorMessage(error, i18nNow().t("common.somethingWentWrong")), "error");
          }
          break;
        }
      }
    } finally {
      this.inFlightTheme = null;
      this.desiredTheme = null;
      this.flushPromise = null;
      this.notify();
    }
  }

  /** Resets coordinator state (for unit tests and logout cleanup). */
  reset(): void {
    this.confirmedTheme = null;
    this.desiredTheme = null;
    this.inFlightTheme = null;
    this.flushPromise = null;
    this.showSavedToastForLatest = false;
    this.latestQc = null;
    this.latestToast = null;
    this.notify();
  }
}

export const themeCoordinator = new ThemePersistenceCoordinator();
