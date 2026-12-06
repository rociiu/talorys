import type { Automation, Project, Task } from "./schemas";
import type { EventActionType, EventSourceType, EventStatus } from "./events";

export interface TodayTaskGroups {
  today: Task[];
  overdue: Task[];
  upcoming: Task[];
}

export interface TodayCounts {
  open: number;
  today: number;
  overdue: number;
  upcoming: number;
}

export interface TodayProject extends Project {
  open_tasks: number;
  overdue_tasks: number;
  due_soon_tasks: number;
  next_due_at: string | null;
  last_activity_at: string;
}

export interface TodayEventItem {
  id: string;
  source_name: string;
  source_type: EventSourceType;
  event_type: string;
  title: string;
  status: EventStatus;
  received_at: string;
  action_types: EventActionType[];
  created_task_id: string | null;
  created_note_id: string | null;
}

export interface TodayEventsSummary {
  active_sources: number;
  failed_count: number;
  pending_approvals: number;
  pending_events: number;
  recent: TodayEventItem[];
}

export type TodaySuggestion =
  | { kind: "review_overdue"; count: number }
  | { kind: "plan_project" | "review_project"; project_id: string; project_name: string; count: number }
  | { kind: "create_first_task" };

export interface TodayOverview {
  generated_at: string;
  timezone: string;
  local_date: string;
  counts: TodayCounts;
  focus: Task[];
  tasks: TodayTaskGroups;
  projects: TodayProject[];
  automations: Automation[];
  suggestion: TodaySuggestion | null;
  events?: TodayEventsSummary;
}
