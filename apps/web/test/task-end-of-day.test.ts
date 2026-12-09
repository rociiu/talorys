import { describe, expect, it } from "vitest";
import { endOfLocalDay } from "../src/pages/TasksPage";
import { formatDue } from "../src/lib/utils";

describe("endOfLocalDay", () => {
  it("stays at or after now during the 23:59 minute so tasks remain in Today", () => {
    const now = new Date("2026-12-08T23:59:15.000Z");
    const due = endOfLocalDay("UTC", now);
    expect(due).toBe("2026-12-08T23:59:59.999Z");
    expect(Date.parse(due)).toBeGreaterThanOrEqual(now.getTime());
    expect(Date.parse(due)).toBeLessThan(Date.parse("2026-12-09T00:00:00.000Z"));
  });

  it("computes the last millisecond of the local day in non-UTC timezones", () => {
    // 2026-12-09T04:59:30Z is 2026-12-08 23:59:30 in America/New_York (EST, UTC-5).
    const now = new Date("2026-12-09T04:59:30.000Z");
    const due = endOfLocalDay("America/New_York", now);
    expect(due).toBe("2026-12-09T04:59:59.999Z");
    expect(Date.parse(due)).toBeGreaterThanOrEqual(now.getTime());
  });

  it("still formats as a date-only due label via formatDue", () => {
    const due = endOfLocalDay("UTC", new Date("2026-12-08T23:59:15.000Z"));
    expect(formatDue(due, "UTC", "en-US")).not.toContain("23:59");
    expect(formatDue(due, "UTC", "en-US")).not.toContain("11:59");
  });
});
