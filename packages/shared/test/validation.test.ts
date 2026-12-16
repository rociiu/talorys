import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  eventRuleCreateSchema,
  mcpServerCreateSchema,
  pushSubscribeSchema,
  scheduleSpecSchema,
  serializeZodIssues,
  settingsSchema,
  taskCreateSchema,
  taskPlanContentSchema,
} from "../src";

describe("serializeZodIssues", () => {
  it("serializes generic Zod v4 constraints safely", () => {
    const requiredRes = taskCreateSchema.safeParse({});
    expect(requiredRes.success).toBe(false);
    if (!requiredRes.success) {
      expect(serializeZodIssues(requiredRes.error)[0]).toMatchObject({
        path: "title",
        code: "invalid_type",
        expected: "string",
        required: true,
      });
    }

    const enumRes = taskCreateSchema.safeParse({ title: "ok", priority: "extreme" });
    expect(enumRes.success).toBe(false);
    if (!enumRes.success) {
      expect(serializeZodIssues(enumRes.error)[0]).toMatchObject({
        path: "priority",
        code: "invalid_value",
        options: ["low", "medium", "high", "urgent"],
      });
    }

    const datetimeRes = taskCreateSchema.safeParse({ title: "ok", due_at: "not-a-date" });
    expect(datetimeRes.success).toBe(false);
    if (!datetimeRes.success) {
      expect(serializeZodIssues(datetimeRes.error)[0]).toMatchObject({
        path: "due_at",
        code: "invalid_format",
        format: "datetime",
      });
    }

    const urlRes = pushSubscribeSchema.safeParse({ endpoint: "not-a-url", keys: { p256dh: "a".repeat(87), auth: "a".repeat(22) } });
    expect(urlRes.success).toBe(false);
    if (!urlRes.success) {
      expect(serializeZodIssues(urlRes.error)[0]).toMatchObject({
        path: "endpoint",
        code: "invalid_format",
        format: "url",
      });
    }

    const rangeSchema = z.object({ n: z.number().int().min(10).max(20), items: z.array(z.string()).min(2).max(4) });
    const rangeRes = rangeSchema.safeParse({ n: 5, items: ["a"] });
    expect(rangeRes.success).toBe(false);
    if (!rangeRes.success) {
      const issues = serializeZodIssues(rangeRes.error);
      expect(issues[0]).toMatchObject({ path: "n", code: "too_small", origin: "number", minimum: 10 });
      expect(issues[1]).toMatchObject({ path: "items", code: "too_small", origin: "array", minimum: 2 });
    }
  });

  it("attaches stable reasons for custom Talorys validation rules", () => {
    const tz = settingsSchema.shape.timezone.safeParse("Mars/Base");
    expect(tz.success).toBe(false);
    if (!tz.success) expect(serializeZodIssues(tz.error)[0]).toMatchObject({ reason: "INVALID_TIMEZONE" });

    const model = settingsSchema.shape.model.safeParse("bad-model");
    expect(model.success).toBe(false);
    if (!model.success) expect(serializeZodIssues(model.error)[0]).toMatchObject({ reason: "INVALID_MODEL_ID" });

    const noDays = scheduleSpecSchema.safeParse({ type: "weekly", days: [], time: "09:00" });
    expect(noDays.success).toBe(false);
    if (!noDays.success) expect(serializeZodIssues(noDays.error)[0]).toMatchObject({ path: "days", reason: "SCHEDULE_NO_DAYS" });

    const badTime = scheduleSpecSchema.safeParse({ type: "daily", time: "25:00" });
    expect(badTime.success).toBe(false);
    if (!badTime.success) expect(serializeZodIssues(badTime.error)[0]).toMatchObject({ path: "time", reason: "SCHEDULE_INVALID_TIME" });

    const badDate = scheduleSpecSchema.safeParse({ type: "once", at: "2026-02-31T09:00" });
    expect(badDate.success).toBe(false);
    if (!badDate.success) expect(serializeZodIssues(badDate.error)[0]).toMatchObject({ path: "at", reason: "SCHEDULE_INVALID_DATE" });

    const badDue = taskPlanContentSchema.safeParse({
      title: "Plan",
      tasks: [{ client_id: "t1", title: "Step", priority: "low", due: "2026-02-30" }],
    });
    expect(badDue.success).toBe(false);
    if (!badDue.success) expect(serializeZodIssues(badDue.error)[0]).toMatchObject({ reason: "PLAN_INVALID_DUE" });

    const missingBearer = mcpServerCreateSchema.safeParse({ name: "Docs", url: "https://example.com/mcp", auth_type: "bearer" });
    expect(missingBearer.success).toBe(false);
    if (!missingBearer.success) expect(serializeZodIssues(missingBearer.error)[0]).toMatchObject({ path: "token", reason: "MCP_BEARER_TOKEN_REQUIRED" });

    const badEvent = eventRuleCreateSchema.safeParse({
      name: "Rule",
      event_type: "bad type!",
      actions: [{ id: "a1", type: "ignore_event" }],
    });
    expect(badEvent.success).toBe(false);
    if (!badEvent.success) expect(serializeZodIssues(badEvent.error)[0]).toMatchObject({ reason: "EVENT_INVALID_TYPE_PATTERN" });
  });

  it("never leaks raw user input or credentials in serialized validation issues", () => {
    const secret = "sk-live-super-secret-credential-987654321";
    const res = mcpServerCreateSchema.safeParse({
      name: "Docs",
      url: "https://example.com/mcp",
      auth_type: "bearer",
      token: `${secret}${"x".repeat(5000)}`,
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      const serialized = JSON.stringify(serializeZodIssues(res.error));
      expect(serialized).not.toContain(secret);
    }

    const pwRes = z.object({ password: z.string().min(100) }).safeParse({ password: secret });
    expect(pwRes.success).toBe(false);
    if (!pwRes.success) {
      const serialized = JSON.stringify(serializeZodIssues(pwRes.error));
      expect(serialized).not.toContain(secret);
    }
  });
});
