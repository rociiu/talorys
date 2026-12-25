import type { Env } from "../env";
import { Database } from "../db/database";
import { TaskRepository } from "../db/repositories/tasks";
import { MemoryRepository } from "../db/repositories/memories";
import { NoteRepository, ProjectRepository } from "../db/repositories/notes";
import { ConversationRepository } from "../db/repositories/conversations";
import { AutomationRepository, NotificationRepository } from "../db/repositories/automations";
import { PendingActionRepository } from "../db/repositories/pending-actions";
import { EventSourceRepository } from "../db/repositories/event-sources";
import { EventRepository } from "../db/repositories/events";
import { EventRuleRepository } from "../db/repositories/event-rules";
import { EventActionRunRepository } from "../db/repositories/event-action-runs";
import { SettingsService } from "./settings";
import { ActivityLog, UsageService } from "./usage";
import { AuthService } from "../auth/auth-service";
import { AutomationService, type Scheduler } from "../agent/scheduling";
import { MemoryHistoryService, type MemoryHistoryHooks } from "../memory";
import { PushSubscriptionRepository } from "../push/repository";
import { PushService } from "../push/service";
import { RemoteTokenService } from "../remote/tokens";
import { TaskPlanService } from "./task-plans";
import { McpService } from "../mcp/service";
import { WebSearchService } from "./web-search";
import { EventCredentials } from "../events/credentials";
import { EventActionExecutor } from "../events/actions";
import { EventClassifier, type EventAiProviderGetter } from "../events/classifier";
import { EventRetentionService } from "../events/retention";
import { EventDispatcher, type EventScheduler } from "../events/dispatcher";
import { EventIngestionService } from "../events/ingestion";
import { FileService } from "../files/service";
import type { FileJobScheduler } from "../files/jobs";
import type { DocumentConverter } from "../files/processing";
import type { FileStorage } from "../files/storage";

/** All data services for the single owner, bound to one Durable Object's storage. */
export interface Services {
  db: Database;
  tasks: TaskRepository;
  memories: MemoryRepository;
  notes: NoteRepository;
  projects: ProjectRepository;
  conversations: ConversationRepository;
  automationsRepo: AutomationRepository;
  notifications: NotificationRepository;
  pendingActions: PendingActionRepository;
  settings: SettingsService;
  usage: UsageService;
  activity: ActivityLog;
  auth: AuthService;
  automations: AutomationService;
  memoryHistory: MemoryHistoryService;
  push: PushService;
  remote: RemoteTokenService;
  taskPlans: TaskPlanService;
  mcp: McpService;
  webSearch: WebSearchService;
  eventSourcesRepo: EventSourceRepository;
  eventsRepo: EventRepository;
  eventRulesRepo: EventRuleRepository;
  eventActionRunsRepo: EventActionRunRepository;
  eventCredentials: EventCredentials;
  eventExecutor: EventActionExecutor;
  eventClassifier: EventClassifier;
  eventRetention: EventRetentionService;
  eventDispatcher: EventDispatcher;
  eventIngestion: EventIngestionService;
  files: FileService;
}

export interface EventServiceHooks {
  scheduler?: EventScheduler;
  aiProvider?: EventAiProviderGetter;
  onNotificationsChanged?: () => void;
}

export interface FileServiceHooks {
  scheduler?: FileJobScheduler;
  getConverter?: () => DocumentConverter | null;
  storageOverride?: FileStorage;
}

const noopFileScheduler: FileJobScheduler = {
  schedule: async () => "noop",
  cancel: async () => undefined,
  exists: async () => false,
};

const noopEventScheduler: EventScheduler = {
  schedule: async () => "noop",
  cancel: async () => undefined,
  exists: async () => false,
};

/** `background` keeps work alive after the request or alarm that started it (the Durable Object's waitUntil). */
export function createServices(
  storage: DurableObjectStorage,
  env: Env,
  scheduler: Scheduler,
  memoryHooks: MemoryHistoryHooks = {},
  background: (work: Promise<unknown>) => void = () => {},
  eventHooks: EventServiceHooks = {},
  fileHooks: FileServiceHooks = {},
): Services {
  const db = new Database(storage);
  const settings = new SettingsService(db, {
    ...(env.TALORYS_DEFAULT_TIMEZONE ? { timezone: env.TALORYS_DEFAULT_TIMEZONE } : {}),
    ...(env.TALORYS_AGENT_NAME ? { agentName: env.TALORYS_AGENT_NAME } : {}),
  });
  const automationsRepo = new AutomationRepository(db);
  const push = new PushService(new PushSubscriptionRepository(db), env, background);
  const notifications = new NotificationRepository(db, (n) => push.notify(n));
  const activity = new ActivityLog(db);
  const memories = new MemoryRepository(db);
  const usage = new UsageService(db);
  const tasks = new TaskRepository(db);
  const notes = new NoteRepository(db);
  const projects = new ProjectRepository(db);
  const memoryHistory = new MemoryHistoryService(db, memories, settings, usage, activity, memoryHooks);

  const eventSourcesRepo = new EventSourceRepository(db);
  const eventsRepo = new EventRepository(db);
  const eventRulesRepo = new EventRuleRepository(db);
  const eventActionRunsRepo = new EventActionRunRepository(db);
  const eventCredentials = new EventCredentials(env.EVENT_CREDENTIAL_KEY);
  const eventRetention = new EventRetentionService(db, eventSourcesRepo, eventActionRunsRepo);
  const eventClassifier = new EventClassifier(db, settings, usage, eventHooks.aiProvider ?? (() => null));
  const eventExecutor = new EventActionExecutor({
    db,
    sources: eventSourcesRepo,
    events: eventsRepo,
    rules: eventRulesRepo,
    actionRuns: eventActionRunsRepo,
    tasks,
    notes,
    projects,
    notifications,
    memoryHistory,
    settings,
    activity,
  });
  const eventDispatcher = new EventDispatcher({
    db,
    sources: eventSourcesRepo,
    events: eventsRepo,
    rules: eventRulesRepo,
    actionRuns: eventActionRunsRepo,
    notifications,
    settings,
    activity,
    executor: eventExecutor,
    classifier: eventClassifier,
    retention: eventRetention,
    scheduler: eventHooks.scheduler ?? noopEventScheduler,
    onNotificationsChanged: eventHooks.onNotificationsChanged,
  });
  const eventIngestion = new EventIngestionService({
    db,
    sources: eventSourcesRepo,
    events: eventsRepo,
    rules: eventRulesRepo,
    actionRuns: eventActionRunsRepo,
    credentials: eventCredentials,
    dispatcher: eventDispatcher,
    executor: eventExecutor,
    classifier: eventClassifier,
    activity,
    sessionSecret: env.SESSION_SECRET,
  });

  const files = new FileService({
    db,
    settings,
    usage,
    activity,
    installationId: env.TALORYS_INSTALLATION_ID ?? "local",
    r2Bucket: env.FILES,
    storageOverride: fileHooks.storageOverride,
    getConverter: fileHooks.getConverter ?? (() => null),
    scheduler: fileHooks.scheduler ?? noopFileScheduler,
    background,
  });

  return {
    db,
    tasks,
    memories,
    notes,
    projects,
    conversations: new ConversationRepository(db),
    automationsRepo,
    notifications,
    pendingActions: new PendingActionRepository(db),
    settings,
    usage,
    activity,
    auth: new AuthService(db, settings, {
      passwordHash: env.OWNER_PASSWORD_HASH,
      password: env.OWNER_PASSWORD,
      sessionSecret: env.SESSION_SECRET,
    }),
    automations: new AutomationService(automationsRepo, settings, activity, scheduler),
    memoryHistory,
    push,
    remote: new RemoteTokenService(db, settings, env.SESSION_SECRET),
    taskPlans: new TaskPlanService(db, tasks, projects, activity, files.links),
    mcp: new McpService(db, env, activity),
    webSearch: new WebSearchService(env, settings, activity),
    eventSourcesRepo,
    eventsRepo,
    eventRulesRepo,
    eventActionRunsRepo,
    eventCredentials,
    eventExecutor,
    eventClassifier,
    eventRetention,
    eventDispatcher,
    eventIngestion,
    files,
  };
}
