import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { Project } from "@talorys/shared";
import { ArrowLeft, ArrowUpRight, CheckCircle2, Circle, CircleDot, FolderKanban, MessageSquare, Paperclip, Pencil, Plus, Trash2 } from "lucide-react";
import { Badge, Button, ConfirmDialog, Dialog, EmptyState, ErrorNotice, Input, Label, PageHeader, Select, Spinner, Textarea } from "../components/ui";
import { keys, taskDataKeys, useApiMutation, useProject, useProjects, useProjectTasks, useTimezone } from "../hooks/queries";
import { fileKeys, useEntityFiles, useFileCapability } from "../hooks/files";
import { FileAttachmentList } from "../components/files/FileAttachmentList";
import { FilePicker, type PickedFileRef } from "../components/files/FilePicker";
import { api, ApiError } from "../lib/api";
import { formatDue } from "../lib/utils";
import { useI18n } from "../lib/i18n";

const STATUS_KEYS = {
  active: "projects.statusActive",
  paused: "projects.statusPaused",
  completed: "projects.statusCompleted",
  archived: "projects.statusArchived",
} as const;

export default function ProjectsPage() {
  const { projectId } = useParams();
  if (projectId) return <ProjectDetail id={projectId} />;
  return <ProjectList />;
}

function ProjectList() {
  const { data: projects = [], isLoading, error, refetch } = useProjects();
  const { t } = useI18n();
  const [name, setName] = useState("");
  const create = useApiMutation((title: string) => api("/projects", { method: "POST", body: { name: title } }), {
    invalidate: [keys.projects, keys.today],
    success: t("projects.created"),
    onSuccess: () => setName(""),
  });
  function submit(e: FormEvent) {
    e.preventDefault();
    if (create.isPending) return;
    if (name.trim()) create.mutate(name.trim());
  }
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-8 md:px-8">
      <PageHeader title={t("projects.title")} description={t("projects.description")} />
      <form onSubmit={submit} className="mb-6 flex gap-2">
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder={t("projects.newName")} aria-label={t("projects.newName")} />
        <Button type="submit" disabled={!name.trim()} loading={create.isPending}><Plus className="h-4 w-4" />{t("projects.add")}</Button>
      </form>
      {error ? <ErrorNotice error={error} onRetry={() => void refetch()} /> : isLoading ? <div className="flex justify-center py-16"><Spinner /></div> : !projects.length ? (
        <EmptyState icon={<FolderKanban className="h-9 w-9" />} title={t("projects.emptyTitle")}>{t("projects.emptyBody")}</EmptyState>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {projects.map((project) => (
            <li key={project.id}>
              <Link to={`/projects/${project.id}`} className="block h-full rounded-xl border border-border bg-surface p-4 transition-colors hover:border-border-strong hover:bg-subtle">
                <div className="flex items-start justify-between gap-3">
                  <h2 className="font-medium [overflow-wrap:anywhere]">{project.name}</h2>
                  <Badge tone={project.status === "active" ? "accent" : "neutral"}>{t(STATUS_KEYS[project.status])}</Badge>
                </div>
                <p className="mt-2 line-clamp-2 text-sm text-fg-muted">{project.description || t("projects.noDescription")}</p>
                <span className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-accent">{t("projects.open")}<ArrowUpRight className="h-3.5 w-3.5" /></span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ProjectDetail({ id }: { id: string }) {
  const i18n = useI18n();
  const { t } = i18n;
  const tz = useTimezone();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const detail = useProject(id);
  const tasks = useProjectTasks(id);
  const fileCap = useFileCapability();
  const projectFiles = useEntityFiles("project", id, !!fileCap.data?.configured);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const update = useApiMutation((patch: Partial<Pick<Project, "name" | "description" | "status">>) => api(`/projects/${id}`, { method: "PATCH", body: patch }), {
    invalidate: [keys.projects, keys.projectDetails, keys.today, ["notes"]],
    success: t("projects.saved"),
    onSuccess: () => setEditing(false),
  });
  const remove = useApiMutation(() => api(`/projects/${id}`, { method: "DELETE" }), {
    invalidate: [keys.projects, ...taskDataKeys, ["notes"]],
    success: t("projects.deleted"),
    onSuccess: () => {
      setConfirmDelete(false);
      qc.removeQueries({ queryKey: [...keys.projectDetails, id] });
      navigate("/projects", { replace: true });
    },
  });
  const attachFiles = useApiMutation(
    async (picked: PickedFileRef[]) => {
      for (const f of picked) {
        await api(`/projects/${encodeURIComponent(id)}/files`, {
          method: "POST",
          body: { file_id: f.file_id, version_id: null },
        });
      }
    },
    {
      invalidate: [fileKeys.entityFiles("project", id), fileKeys.all, keys.projectDetails],
      success: t("files.attached"),
    },
  );
  const unlinkFile = useApiMutation(
    (linkId: string) => api(`/projects/${encodeURIComponent(id)}/files/${encodeURIComponent(linkId)}`, { method: "DELETE" }),
    {
      invalidate: [fileKeys.entityFiles("project", id), fileKeys.all, keys.projectDetails],
      success: t("files.unlinked"),
    },
  );

  if (detail.isLoading || tasks.isLoading) return <div className="flex justify-center py-24"><Spinner /></div>;
  if (detail.error instanceof ApiError && detail.error.status === 404) return <EmptyState title={t("projects.notFound")} action={<Link to="/projects" className="text-accent hover:underline">{t("projects.viewAll")}</Link>} />;
  if (detail.error) return <div className="mx-auto max-w-3xl p-8"><ErrorNotice error={detail.error} onRetry={() => void detail.refetch()} /></div>;
  if (tasks.error) return <div className="mx-auto max-w-3xl p-8"><ErrorNotice error={tasks.error} onRetry={() => void tasks.refetch()} /></div>;
  if (!detail.data) return null;

  const { project, task_counts } = detail.data;
  const open = tasks.data ?? [];
  const planningPrompt = t("projects.planPrompt", { project: project.name });

  function openEdit() {
    setEditName(project.name);
    setEditDesc(project.description);
    setEditing(true);
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-8 md:px-8">
      <Link to="/projects" className="mb-5 inline-flex items-center gap-1.5 text-sm font-medium text-fg-muted hover:text-fg"><ArrowLeft className="h-4 w-4" />{t("projects.viewAll")}</Link>
      <PageHeader
        title={project.name}
        description={project.description || t("projects.noDescription")}
        actions={
          <>
            <Select value={project.status} onChange={(e) => update.mutate({ status: e.target.value as Project["status"] })} disabled={update.isPending} aria-label={t("projects.status")} className="w-auto">
              {(Object.keys(STATUS_KEYS) as Project["status"][]).map((status) => <option key={status} value={status}>{t(STATUS_KEYS[status])}</option>)}
            </Select>
            <Button variant="ghost" size="icon" onClick={openEdit} aria-label={t("projects.edit")} title={t("projects.edit")}>
              <Pencil className="h-4 w-4" />
            </Button>
            <Button variant="ghost" size="icon" className="hover:text-danger" onClick={() => setConfirmDelete(true)} aria-label={t("projects.deleteName", { name: project.name })} title={t("common.delete")}>
              <Trash2 className="h-4 w-4" />
            </Button>
          </>
        }
      />
      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-border bg-surface p-4"><p className="text-2xl font-semibold tabular-nums">{task_counts.open}</p><p className="mt-1 text-xs text-fg-muted">{t("projects.openTasks")}</p></div>
        <div className="rounded-xl border border-border bg-surface p-4"><p className="text-2xl font-semibold tabular-nums">{task_counts.completed}</p><p className="mt-1 text-xs text-fg-muted">{t("projects.completedTasks")}</p></div>
        <div className="col-span-2 flex items-center gap-2 rounded-xl border border-border bg-surface p-3 sm:col-span-1">
          <Link to={`/chat?prompt=${encodeURIComponent(planningPrompt)}`} className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-accent px-3 text-sm font-medium text-accent-fg hover:opacity-90"><MessageSquare className="h-4 w-4" />{t("projects.plan")}</Link>
        </div>
      </div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">{t("projects.nextTasks")}</h2>
        <Link to={`/tasks?project=${id}&new=1`} className="inline-flex items-center gap-1 text-sm font-medium text-accent hover:underline"><Plus className="h-4 w-4" />{t("projects.addTask")}</Link>
      </div>
      {!open.length ? (
        <EmptyState icon={<CheckCircle2 className="h-9 w-9" />} title={t("projects.noOpenTasks")} action={<Link to={`/tasks?project=${id}&new=1`} className="text-sm font-medium text-accent hover:underline">{t("projects.addFirstTask")}</Link>}>{t("projects.noOpenBody")}</EmptyState>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
          {open.map((task) => (
            <li key={task.id}>
              <Link to={`/tasks?project=${id}&task=${task.id}`} className="flex items-start gap-3 px-4 py-3 hover:bg-subtle">
                {task.status === "in_progress" ? <CircleDot className="mt-0.5 h-5 w-5 shrink-0 text-accent" /> : <Circle className="mt-0.5 h-5 w-5 shrink-0 text-fg-subtle" />}
                <span className="min-w-0 flex-1"><span className="block text-[15px]">{task.title}</span>{task.due_at && <span className="mt-0.5 block text-xs text-fg-subtle">{formatDue(task.due_at, tz, i18n.locale)}</span>}</span>
                <ArrowUpRight className="mt-1 h-4 w-4 shrink-0 text-fg-subtle" />
              </Link>
            </li>
          ))}
        </ul>
      )}
      <Link to={`/tasks?project=${id}&view=open`} className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-accent hover:underline">{t("projects.allTasks")}<ArrowUpRight className="h-4 w-4" /></Link>

      {fileCap.data?.configured && (
        <section className="mt-8 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">
              {t("files.projectFilesHeading", { count: (projectFiles.data ?? []).filter((f) => !f.unavailable).length })}
            </h2>
            <div className="flex items-center gap-2">
              {(projectFiles.data ?? []).some((f) => !f.unavailable) && (fileCap.data.enabled ? (
                <Link
                  to={`/chat?project=${encodeURIComponent(id)}`}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-medium text-fg hover:bg-subtle"
                >
                  <MessageSquare className="h-3.5 w-3.5 text-accent" />
                  {t("files.askAboutProjectFiles")}
                </Link>
              ) : (
                <Link to="/settings?tab=Integrations" className="text-xs font-medium text-accent hover:underline">
                  {t("files.chatDisabled")}
                </Link>
              ))}
              <Button size="sm" variant="outline" onClick={() => setPickerOpen(true)}>
                <Paperclip className="h-3.5 w-3.5" />
                {t("files.attachFile")}
              </Button>
            </div>
          </div>
          {!(projectFiles.data?.length) ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-fg-subtle">
              {t("files.projectFilesEmpty")}
            </p>
          ) : (
            <FileAttachmentList
              links={projectFiles.data}
              onUnlink={(linkId) => unlinkFile.mutate(linkId)}
              unlinkingId={unlinkFile.isPending ? (unlinkFile.variables ?? null) : null}
            />
          )}
        </section>
      )}

      <FilePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        alreadySelectedIds={(projectFiles.data ?? []).map((l) => l.file_id).filter((x): x is string => Boolean(x))}
        onConfirm={(picked) => attachFiles.mutate(picked)}
      />

      <Dialog
        open={editing}
        onClose={() => !update.isPending && setEditing(false)}
        title={t("projects.edit")}
        footer={
          <>
            <Button variant="ghost" disabled={update.isPending} onClick={() => setEditing(false)}>{t("common.cancel")}</Button>
            <Button
              type="submit"
              form="project-edit-form"
              loading={update.isPending}
              disabled={!editName.trim() || update.isPending || (editName.trim() === project.name && editDesc.trim() === project.description)}
            >
              {t("common.save")}
            </Button>
          </>
        }
      >
        <form
          id="project-edit-form"
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (update.isPending) return;
            const trimmedName = editName.trim();
            const trimmedDesc = editDesc.trim();
            if (trimmedName && (trimmedName !== project.name || trimmedDesc !== project.description)) {
              update.mutate({ name: trimmedName, description: trimmedDesc });
            }
          }}
        >
          <div>
            <Label htmlFor="project-edit-name">{t("projects.nameLabel")}</Label>
            <Input id="project-edit-name" value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={200} autoFocus />
          </div>
          <div>
            <Label htmlFor="project-edit-desc">{t("projects.fieldDescription")}</Label>
            <Textarea id="project-edit-desc" rows={3} value={editDesc} onChange={(e) => setEditDesc(e.target.value)} maxLength={5000} placeholder={t("projects.descriptionPlaceholder")} />
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete}
        title={t("projects.deleteTitle")}
        message={t("projects.deleteMessage", { name: project.name })}
        onCancel={() => !remove.isPending && setConfirmDelete(false)}
        onConfirm={() => {
          if (!remove.isPending) remove.mutate(undefined);
        }}
        loading={remove.isPending}
      />
    </div>
  );
}
