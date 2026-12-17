import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyTheme, getThemePreference, initTheme, resetThemeState, resolveTheme } from "../src/lib/theme";

function createThemeEnv(initialDark = false) {
  let darkMatches = initialDark;
  const listeners = new Set<() => void>();
  const store = new Map<string, string>();
  const classes = new Set<string>();

  const mql = {
    get matches() {
      return darkMatches;
    },
    addEventListener(_event: string, fn: () => void) {
      listeners.add(fn);
    },
    removeEventListener(_event: string, fn: () => void) {
      listeners.delete(fn);
    },
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { matchMedia: () => mql },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      documentElement: {
        classList: {
          toggle(cls: string, force?: boolean) {
            if (force) classes.add(cls);
            else classes.delete(cls);
          },
          contains(cls: string) {
            return classes.has(cls);
          },
        },
      },
    },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
  });

  return {
    listeners,
    store,
    isDark: () => classes.has("dark"),
    setSystemDark(next: boolean) {
      darkMatches = next;
      for (const fn of [...listeners]) fn();
    },
  };
}

describe("theme management and media-query lifecycle", () => {
  beforeEach(() => {
    resetThemeState();
  });

  afterEach(() => {
    resetThemeState();
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
    delete (globalThis as Record<string, unknown>).localStorage;
  });

  it("tracks system changes in system mode and detaches listeners cleanly on light/dark", () => {
    const env = createThemeEnv(false);
    applyTheme("system");
    expect(env.isDark()).toBe(false);
    expect(env.listeners.size).toBe(1);

    env.setSystemDark(true);
    expect(env.isDark()).toBe(true);

    // Switching to explicit light detaches the listener and ignores subsequent system events
    applyTheme("light");
    expect(env.isDark()).toBe(false);
    expect(env.listeners.size).toBe(0);
    expect(getThemePreference()).toBe("light");

    env.setSystemDark(false);
    env.setSystemDark(true);
    expect(env.isDark()).toBe(false);
  });

  it("does not leak listeners across rapid consecutive theme switches", () => {
    const env = createThemeEnv(true);
    for (let i = 0; i < 10; i++) {
      applyTheme("system");
      applyTheme("light");
      applyTheme("dark");
      applyTheme("system");
    }
    expect(env.listeners.size).toBe(1);
    expect(env.isDark()).toBe(true);
    expect(resolveTheme("system")).toBe("dark");
  });

  it("restores saved preference on initTheme and falls back safely when storage throws", () => {
    const env = createThemeEnv(false);
    env.store.set("talorys.theme", "dark");
    initTheme();
    expect(getThemePreference()).toBe("dark");
    expect(env.isDark()).toBe(true);

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem() {
          throw new Error("blocked");
        },
        setItem() {
          throw new Error("blocked");
        },
      },
    });
    expect(() => initTheme()).not.toThrow();
    expect(getThemePreference()).toBe("system");
  });
});
