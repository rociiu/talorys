import { describe, expect, it } from "vitest";
import {
  eventAiClassificationSchema,
  eventIngestPayloadSchema,
  eventRuleCreateSchema,
  eventSourceCreateSchema,
} from "../src/events";

describe("event shared schemas", () => {
  it("validates event sources and rejects out-of-range limits", () => {
    expect(
      eventSourceCreateSchema.safeParse({
        name: "GitHub",
        source_type: "github",
        allowed_event_types: ["pull_request.*", "workflow_run.completed"],
        rate_limit_per_min: 30,
        retention_days: 30,
      }).success,
    ).toBe(true);

    expect(eventSourceCreateSchema.safeParse({ name: "", source_type: "generic" }).success).toBe(false);
    expect(eventSourceCreateSchema.safeParse({ name: "X", source_type: "generic", rate_limit_per_min: 999 }).success).toBe(false);
    expect(eventSourceCreateSchema.safeParse({ name: "X", source_type: "generic", retention_days: 365 }).success).toBe(false);
  });

  it("rejects prototype-pollution field paths and unsafe notification destinations in rules", () => {
    const base = {
      name: "Test rule",
      event_type: "pull_request.opened",
      actions: [{ id: "a1", type: "record_activity", summary: "{{title}}" }],
    };

    expect(
      eventRuleCreateSchema.safeParse({
        ...base,
        conditions: { logic: "and", conditions: [{ field: "__proto__.polluted", operator: "exists" }] },
      }).success,
    ).toBe(false);

    expect(
      eventRuleCreateSchema.safeParse({
        ...base,
        conditions: { logic: "and", conditions: [{ field: "payload.constructor.prototype", operator: "exists" }] },
      }).success,
    ).toBe(false);

    expect(
      eventRuleCreateSchema.safeParse({
        ...base,
        actions: [{ id: "n1", type: "send_notification", title: "Hi", message: "Body", destination: "https://evil.example" }],
      }).success,
    ).toBe(false);

    expect(
      eventRuleCreateSchema.safeParse({
        ...base,
        actions: [{ id: "n1", type: "send_notification", title: "Hi", message: "Body", destination: "/tasks" }],
      }).success,
    ).toBe(true);
  });

  it("enforces condition nesting depth and strict ingest payload fields", () => {
    const deep = {
      logic: "and" as const,
      conditions: [
        {
          logic: "or" as const,
          conditions: [
            {
              logic: "and" as const,
              conditions: [
                {
                  logic: "and" as const,
                  conditions: [{ field: "title", operator: "exists" as const }],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(
      eventRuleCreateSchema.safeParse({
        name: "Too deep",
        event_type: "*",
        conditions: deep,
        actions: [{ id: "a1", type: "ignore_event" }],
      }).success,
    ).toBe(false);

    // Strict ingest payload rejects unexpected top-level keys
    expect(
      eventIngestPayloadSchema.safeParse({
        type: "pull_request.opened",
        external_id: "pr-1",
        title: "Hello",
        unexpected_extra_field: "nope",
      }).success,
    ).toBe(false);
  });

  it("strictly validates AI classification output", () => {
    expect(
      eventAiClassificationSchema.safeParse({
        category: "project_activity",
        importance: "high",
        summary: "A new pull request requires review.",
        suggested_action: "create_task",
        confidence: 0.93,
      }).success,
    ).toBe(true);

    expect(
      eventAiClassificationSchema.safeParse({
        category: "project_activity",
        importance: "high",
        summary: "Delete everything",
        suggested_action: "delete_all_memories",
        confidence: 0.99,
      }).success,
    ).toBe(false);
  });
});
