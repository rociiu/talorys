import { lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router";
import { useSession } from "./hooks/session";
import { ApiError } from "./lib/api";
import { FileUploadProvider } from "./hooks/files";
import { AppShell } from "./components/AppShell";
import { LoginPage } from "./pages/LoginPage";

import { Spinner, ErrorNotice } from "./components/ui";
import { Logo } from "./components/Logo";
import { useI18n } from "./lib/i18n";

const ChatPage = lazy(() => import("./pages/ChatPage").then((m) => ({ default: m.ChatPage })));
const TodayPage = lazy(() => import("./pages/TodayPage"));
const MemoryPage = lazy(() => import("./pages/MemoryPage"));
const TasksPage = lazy(() => import("./pages/TasksPage"));
const ProjectsPage = lazy(() => import("./pages/ProjectsPage"));
const NotesPage = lazy(() => import("./pages/NotesPage"));
const FilesPage = lazy(() => import("./pages/FilesPage"));
const AutomationsPage = lazy(() => import("./pages/AutomationsPage"));
const EventsPage = lazy(() => import("./pages/EventsPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const CloudflareCallback = lazy(() => import("./components/files/CloudflareSetup").then((m) => ({ default: m.CloudflareCallback })));
const McpOAuthCallback = lazy(() => import("./components/McpServersCard").then((m) => ({ default: m.McpOAuthCallback })));

function FullScreen({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-full flex-col items-center justify-center gap-6 p-6">{children}</div>;
}

export function App() {
  const { t } = useI18n();
  const { session, loading, error, refresh } = useSession();

  if (loading) {
    return <FullScreen><Logo className="h-10 w-10" /><Spinner /></FullScreen>;
  }
  if (error instanceof ApiError && error.code === "NOT_CONFIGURED") {
    return <LoginPage configured={false} />;
  }
  if (error || !session) {
    return (
      <FullScreen>
        <Logo className="h-10 w-10" />
        <div className="w-full max-w-sm"><ErrorNotice error={error ?? new Error(t("common.unreachable"))} onRetry={() => void refresh()} /></div>
      </FullScreen>
    );
  }
  if (!session.authenticated) return <LoginPage configured={session.configured} />;

  return (
    <FileUploadProvider>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<Navigate to="/today" replace />} />
          <Route path="today" element={<Lazy><TodayPage /></Lazy>} />
          <Route path="chat/:conversationId?" element={<Lazy><ChatPage /></Lazy>} />
          <Route path="memory" element={<Lazy><MemoryPage /></Lazy>} />
          <Route path="tasks" element={<Lazy><TasksPage /></Lazy>} />
          <Route path="projects/:projectId?" element={<Lazy><ProjectsPage /></Lazy>} />
          <Route path="notes/:noteId?" element={<Lazy><NotesPage /></Lazy>} />
          <Route path="files/:fileId?" element={<Lazy><FilesPage /></Lazy>} />
          <Route path="automations" element={<Lazy><AutomationsPage /></Lazy>} />
          <Route path="events" element={<Lazy><EventsPage /></Lazy>} />
          <Route path="settings" element={<Lazy><SettingsPage /></Lazy>} />
          <Route path="settings/cloudflare" element={<Lazy><CloudflareCallback /></Lazy>} />
          <Route path="settings/mcp-oauth" element={<Lazy><McpOAuthCallback /></Lazy>} />
          <Route path="*" element={<Navigate to="/today" replace />} />
        </Route>
      </Routes>
    </FileUploadProvider>
  );
}

function Lazy({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={<div className="flex justify-center p-16"><Spinner /></div>}>{children}</Suspense>;
}
