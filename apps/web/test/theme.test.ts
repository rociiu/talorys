import type { QueryClient } from "@tanstack/react-query";
import { DEFAULT_FILE_SETTINGS, DEFAULT_WEB_SEARCH, type Settings } from "@talorys/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyTheme, getThemePreference, initTheme, resetThemeState, resolveTheme, type ThemePreference } from "../src/lib/theme";
import { ThemePersistenceCoordinator, themeCoordinator } from "../src/lib/themePersistence";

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
    value: Object.assign(new EventTarget(), { matchMedia: () => mql }),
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

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    agentName: "Talorys",
    timezone: "UTC",
    theme: "system",
    language: "system",
    model: "@cf/zai-org/glm-4.7-flash",
    temperature: 0.7,
    limits: {
      maxOutputTokens: 2048,
      maxToolCalls: 8,
      maxAgentIterations: 6,
      maxContextTokens: 8000,
      maxScheduledAiRunsPerDay: 20,
      maxAiRequestsPerDay: 100,
    },
    autoMemory: true,
    demoMode: false,
    memoryHistory: { conflictReview: true, aiConflictCheck: false },
    updateCheck: true,
    webSearch: { ...DEFAULT_WEB_SEARCH },
    files: { ...DEFAULT_FILE_SETTINGS },
    ...overrides,
  };
}

function createMockQueryClient(initialTheme: ThemePreference = "system") {
  const data = new Map<string, unknown>([
    ["settings", makeSettings({ theme: initialTheme })],
    ["session", { authenticated: true, configured: true, theme: initialTheme }],
  ]);
  const cancelQueries = vi.fn(async () => undefined);
  const qc = {
    getQueryData: <T,>(key: readonly unknown[]) => data.get(String(key[0])) as T | undefined,
    setQueryData: <T,>(key: readonly unknown[], updater: T | ((prev: T | undefined) => T | undefined)) => {
      const k = String(key[0]);
      const prev = data.get(k) as T | undefined;
      const next = typeof updater === "function" ? (updater as (p: T | undefined) => T | undefined)(prev) : updater;
      data.set(k, next);
      return next;
    },
    cancelQueries,
  } as unknown as QueryClient;
  return {
    qc,
    cancelQueries,
    getSettings: () => data.get("settings") as Settings,
    getSession: () => data.get("session") as { authenticated: boolean; configured: boolean; theme?: ThemePreference },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControlledServer(initialTheme: ThemePreference = "system") {
  let persistedTheme: ThemePreference = initialTheme;
  let inFlight = 0;
  let maxConcurrent = 0;
  const requests: Array<{ theme: ThemePreference; deferred: Deferred<{ settings: Settings }> }> = [];

  const persist = vi.fn((theme: ThemePreference) => {
    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    const deferred = defer<{ settings: Settings }>();
    requests.push({ theme, deferred });
    return deferred.promise.finally(() => {
      inFlight--;
    });
  });

  return {
    persist,
    requests,
    getPersistedTheme: () => persistedTheme,
    getMaxConcurrent: () => maxConcurrent,
    succeedNext(index: number, overrides: Partial<Settings> = {}) {
      const req = requests[index]!;
      persistedTheme = req.theme;
      req.deferred.resolve({ settings: makeSettings({ ...overrides, theme: req.theme }) });
    },
    failNext(index: number, message = "Network failed") {
      requests[index]!.deferred.reject(new Error(message));
    },
  };
}

describe("theme management and media-query lifecycle", () => {
  beforeEach(() => {
    resetThemeState();
    themeCoordinator.reset();
  });

  afterEach(() => {
    resetThemeState();
    themeCoordinator.reset();
    vi.restoreAllMocks();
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

describe("ThemePersistenceCoordinator serialized concurrency control", () => {
  beforeEach(() => {
    resetThemeState();
    themeCoordinator.reset();
  });

  afterEach(() => {
    resetThemeState();
    themeCoordinator.reset();
    vi.restoreAllMocks();
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
    delete (globalThis as Record<string, unknown>).localStorage;
  });

  it("serializes Dark -> Light while Dark is pending so server and client both end on Light with zero overlap", async () => {
    const env = createThemeEnv(false);
    applyTheme("system");
    const { qc, getSettings, getSession } = createMockQueryClient("system");
    const server = createControlledServer("system");
    const coordinator = new ThemePersistenceCoordinator({ persist: server.persist });
    const toast = vi.fn();

    const p1 = coordinator.setTheme("dark", { qc, toast, showSavedToast: true });
    expect(getThemePreference()).toBe("dark");
    expect(env.isDark()).toBe(true);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.theme).toBe("dark");

    // User clicks Light while Dark is still in flight — must NOT overlap a second request yet
    const p2 = coordinator.setTheme("light", { qc, toast, showSavedToast: true });
    expect(getThemePreference()).toBe("light");
    expect(env.isDark()).toBe(false);
    expect(server.requests).toHaveLength(1);

    // Dark finishes on server -> coordinator keeps optimistic Light and dispatches Light next
    server.succeedNext(0);
    await vi.waitFor(() => expect(server.requests).toHaveLength(2));
    expect(server.requests[1]?.theme).toBe("light");
    expect(getThemePreference()).toBe("light");

    server.succeedNext(1);
    await Promise.all([p1, p2]);

    expect(server.getMaxConcurrent()).toBe(1);
    expect(server.getPersistedTheme()).toBe("light");
    expect(getThemePreference()).toBe("light");
    expect(env.store.get("talorys.theme")).toBe("light");
    expect(getSettings().theme).toBe("light");
    expect(getSession().theme).toBe("light");
    expect(env.listeners.size).toBe(0);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("coalesces Dark -> Light -> System during an active request into two writes (Dark then System)", async () => {
    const env = createThemeEnv(true);
    applyTheme("light");
    const { qc, getSettings, getSession } = createMockQueryClient("light");
    const server = createControlledServer("light");
    const coordinator = new ThemePersistenceCoordinator({ persist: server.persist });
    const toast = vi.fn();

    const p = coordinator.setTheme("dark", { qc, toast });
    void coordinator.setTheme("light", { qc, toast });
    void coordinator.setTheme("system", { qc, toast });

    expect(server.requests).toHaveLength(1);
    expect(getThemePreference()).toBe("system");

    server.succeedNext(0);
    await vi.waitFor(() => expect(server.requests).toHaveLength(2));
    expect(server.requests.map((r) => r.theme)).toEqual(["dark", "system"]);

    server.succeedNext(1);
    await p;

    expect(server.getMaxConcurrent()).toBe(1);
    expect(server.getPersistedTheme()).toBe("system");
    expect(getThemePreference()).toBe("system");
    expect(env.store.get("talorys.theme")).toBe("system");
    expect(env.listeners.size).toBe(1);
    expect(getSettings().theme).toBe("system");
    expect(getSession().theme).toBe("system");
  });

  it("rolls back to the confirmed Dark preference when Dark succeeds and subsequent Light fails", async () => {
    const env = createThemeEnv(false);
    applyTheme("system");
    const { qc, getSettings, getSession } = createMockQueryClient("system");
    const server = createControlledServer("system");
    const coordinator = new ThemePersistenceCoordinator({ persist: server.persist });
    const toast = vi.fn();

    const p = coordinator.setTheme("dark", { qc, toast });
    void coordinator.setTheme("light", { qc, toast });

    server.succeedNext(0);
    await vi.waitFor(() => expect(server.requests).toHaveLength(2));

    server.failNext(1, "Write failed");
    await p;

    expect(server.getPersistedTheme()).toBe("dark");
    expect(getThemePreference()).toBe("dark");
    expect(env.isDark()).toBe(true);
    expect(env.store.get("talorys.theme")).toBe("dark");
    expect(getSettings().theme).toBe("dark");
    expect(getSession().theme).toBe("dark");
    expect(toast).toHaveBeenCalledWith("Write failed", "error");
  });

  it("proceeds to latest Light write when older Dark write fails and finishes on Light", async () => {
    const env = createThemeEnv(false);
    applyTheme("system");
    const { qc, getSettings, getSession } = createMockQueryClient("system");
    const server = createControlledServer("system");
    const coordinator = new ThemePersistenceCoordinator({ persist: server.persist });
    const toast = vi.fn();

    const p = coordinator.setTheme("dark", { qc, toast });
    void coordinator.setTheme("light", { qc, toast });

    server.failNext(0, "Temporary blip");
    await vi.waitFor(() => expect(server.requests).toHaveLength(2));
    expect(server.requests[1]?.theme).toBe("light");

    server.succeedNext(1);
    await p;

    expect(server.getPersistedTheme()).toBe("light");
    expect(getThemePreference()).toBe("light");
    expect(env.store.get("talorys.theme")).toBe("light");
    expect(getSettings().theme).toBe("light");
    expect(getSession().theme).toBe("light");
    expect(toast).not.toHaveBeenCalled();
  });

  it("restores actual 'system' preference (not resolved dark appearance) after consecutive failures", async () => {
    // OS is dark, user starts in "system"
    const env = createThemeEnv(true);
    applyTheme("system");
    expect(env.isDark()).toBe(true);
    expect(env.listeners.size).toBe(1);

    const { qc, getSettings, getSession } = createMockQueryClient("system");
    const server = createControlledServer("system");
    const coordinator = new ThemePersistenceCoordinator({ persist: server.persist });
    const toast = vi.fn();

    const p = coordinator.setTheme("light", { qc, toast });
    void coordinator.setTheme("dark", { qc, toast });

    server.failNext(0, "Failure 1");
    await vi.waitFor(() => expect(server.requests).toHaveLength(2));
    server.failNext(1, "Failure 2");
    await p;

    // Must restore literal "system" preference with media listener re-attached
    expect(server.getPersistedTheme()).toBe("system");
    expect(getThemePreference()).toBe("system");
    expect(env.store.get("talorys.theme")).toBe("system");
    expect(getSettings().theme).toBe("system");
    expect(getSession().theme).toBe("system");
    expect(env.isDark()).toBe(true);
    expect(env.listeners.size).toBe(1);

    // Subsequent OS change still takes effect because literal "system" was restored
    env.setSystemDark(false);
    expect(env.isDark()).toBe(false);
    expect(toast).toHaveBeenCalledWith("Failure 2", "error");
  });

  it("coalesces duplicate requests when idle or already queued", async () => {
    createThemeEnv(false);
    applyTheme("dark");
    const { qc } = createMockQueryClient("dark");
    const server = createControlledServer("dark");
    const coordinator = new ThemePersistenceCoordinator({ persist: server.persist });
    const toast = vi.fn();

    // Already dark and confirmed -> zero requests
    await coordinator.setTheme("dark", { qc, toast });
    expect(server.requests).toHaveLength(0);

    // Duplicate while in flight -> single request
    const p1 = coordinator.setTheme("light", { qc, toast });
    const p2 = coordinator.setTheme("light", { qc, toast });
    expect(server.requests).toHaveLength(1);
    server.succeedNext(0);
    await Promise.all([p1, p2]);
    expect(server.requests).toHaveLength(1);
  });

  it("shares serialization across Settings and Command Palette callers and survives caller unmount", async () => {
    const env = createThemeEnv(false);
    applyTheme("system");
    const { qc, getSettings, getSession } = createMockQueryClient("system");

    let serverTheme: ThemePreference = "system";
    let inFlight = 0;
    let maxConcurrent = 0;
    const pending: Array<{ theme: ThemePreference; deferred: Deferred<Response> }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        const body = JSON.parse(String(init?.body)) as { theme: ThemePreference };
        const deferred = defer<Response>();
        pending.push({ theme: body.theme, deferred });
        return deferred.promise.finally(() => {
          inFlight--;
        });
      }),
    );

    const toast = vi.fn();
    // Caller 1: Settings chooses dark (with saved toast), then "unmounts" by discarding its subscription
    const unsubscribeSettings = themeCoordinator.subscribe(() => {});
    const pSettings = themeCoordinator.setTheme("dark", { qc, toast, showSavedToast: true });
    unsubscribeSettings();

    // Caller 2: Command Palette toggles to light and closes immediately
    const unsubscribePalette = themeCoordinator.subscribe(() => {});
    const pPalette = themeCoordinator.setTheme("light", { qc, toast, showSavedToast: false });
    unsubscribePalette();

    expect(pending).toHaveLength(1);
    expect(pending[0]?.theme).toBe("dark");

    // Resolve Settings request -> Command Palette request runs next on the same coordinator
    serverTheme = "dark";
    pending[0]!.deferred.resolve(
      new Response(JSON.stringify({ settings: makeSettings({ theme: "dark" }) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]?.theme).toBe("light");

    serverTheme = "light";
    pending[1]!.deferred.resolve(
      new Response(JSON.stringify({ settings: makeSettings({ theme: "light" }) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await Promise.all([pSettings, pPalette]);

    expect(maxConcurrent).toBe(1);
    expect(serverTheme).toBe("light");
    expect(getThemePreference()).toBe("light");
    expect(getSettings().theme).toBe("light");
    expect(getSession().theme).toBe("light");

    // Simulate application reload: localStorage + server both agree on "light"
    resetThemeState();
    themeCoordinator.reset();
    initTheme();
    expect(getThemePreference()).toBe("light");
    expect(env.isDark()).toBe(false);
    const reloaded = themeCoordinator.reconcileFetchedSettings(makeSettings({ theme: serverTheme }));
    expect(reloaded.theme).toBe("light");
    expect(themeCoordinator.getConfirmedTheme()).toBe("light");
  });

  it("protects pending optimistic theme from background settings/session refetches and preserves unrelated settings", async () => {
    createThemeEnv(false);
    applyTheme("system");
    const { qc, getSettings } = createMockQueryClient("system");
    const server = createControlledServer("system");
    const coordinator = new ThemePersistenceCoordinator({ persist: server.persist });
    const toast = vi.fn();

    const p = coordinator.setTheme("dark", { qc, toast });
    expect(coordinator.isPending()).toBe(true);

    // Background GET /settings returns stale theme "system" but a newer agentName "Nova"
    const reconciledSettings = coordinator.reconcileFetchedSettings(makeSettings({ theme: "system", agentName: "Nova" }));
    expect(reconciledSettings.theme).toBe("dark");
    expect(reconciledSettings.agentName).toBe("Nova");
    qc.setQueryData(["settings"], reconciledSettings);

    // Background GET /auth/session returns stale theme "system"
    const reconciledSession = coordinator.reconcileFetchedSession({ authenticated: true, configured: true, theme: "system" as const });
    expect(reconciledSession.theme).toBe("dark");

    // PATCH response returns stale agentName "Talorys" — must NOT overwrite newer "Nova" in cache
    server.succeedNext(0, { agentName: "Talorys" });
    await p;

    expect(getSettings().theme).toBe("dark");
    expect(getSettings().agentName).toBe("Nova");
  });
});
