import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { NoteDrafts } from "../lib/noteTitle";
import { api, ApiError, onUnauthorized } from "../lib/api";
import { applyTheme } from "../lib/theme";
import { themeCoordinator } from "../lib/themePersistence";
import { applyLanguage, type LanguagePreference } from "../lib/i18n";

interface SessionState {
  authenticated: boolean;
  configured: boolean;
  agent_name?: string;
  theme?: "system" | "light" | "dark";
  language?: LanguagePreference;
}

interface SessionContextValue {
  noteDrafts: NoteDrafts;
  session: SessionState | undefined;
  loading: boolean;
  error: unknown;
  refresh: () => Promise<unknown>;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => api<SessionState>("/auth/session", { signal }).then((s) => themeCoordinator.reconcileFetchedSession(s)),
    staleTime: 60_000,
    retry: (count, error) => count < 1 && !(error instanceof ApiError && error.code === "NOT_CONFIGURED"),
    refetchInterval: ({ state }) => state.error instanceof ApiError && state.error.code === "NOT_CONFIGURED" ? 10_000 : false,
  });

  // A failed session refresh unmounts AppShell, but does not end the session.
  const [noteDrafts] = useState<NoteDrafts>(() => new Map());
  const signedOut = query.data?.authenticated === false || (query.error instanceof ApiError && query.error.status === 401);
  useEffect(() => {
    if (signedOut) {
      noteDrafts.clear();
      return;
    }
    const warn = (e: BeforeUnloadEvent) => {
      if (noteDrafts.size) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [noteDrafts, signedOut]);

  useEffect(() => {
    if (query.data?.theme && !themeCoordinator.isPending()) applyTheme(query.data.theme);
  }, [query.data?.theme]);

  useEffect(() => {
    if (query.data?.language) applyLanguage(query.data.language);
  }, [query.data?.language]);

  useEffect(
    () =>
      onUnauthorized(() => {
        qc.setQueryData<SessionState>(["session"], (s) => (s ? { ...s, authenticated: false } : s));
      }),
    [qc],
  );

  const logout = useCallback(async () => {
    try {
      await api("/auth/logout", { method: "POST", body: {} });
    } finally {
      themeCoordinator.reset();
      // Drop all private data from memory, then show the lock screen immediately.
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "session" });
      qc.setQueryData<SessionState>(["session"], (s) => ({ configured: true, ...s, authenticated: false }));
    }
  }, [qc]);

  return (
    <SessionContext.Provider value={{ noteDrafts, session: query.data, loading: query.isLoading, error: query.error, refresh: query.refetch, logout }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession outside SessionProvider");
  return ctx;
}
