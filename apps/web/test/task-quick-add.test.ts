import type { TaskCategory } from "@talorys/shared";
import { describe, expect, it } from "vitest";
import {
  defaultDueForTab,
  endOfLocalDayOffset,
  type QuickDue,
  resolveQuickDueAt,
  resolveTargetCategoryAfterQuickAdd,
} from "../src/lib/taskQuickAdd";

describe("resolveTargetCategoryAfterQuickAdd", () => {
  const cases: Array<[TaskCategory, QuickDue, TaskCategory]> = [
    ["today", "today", "today"],
    ["today", "tomorrow", "upcoming"],
    ["today", "none", "unscheduled"],
    ["overdue", "today", "today"],
    ["overdue", "tomorrow", "upcoming"],
    ["overdue", "none", "unscheduled"],
    ["upcoming", "today", "today"],
    ["upcoming", "tomorrow", "upcoming"],
    ["upcoming", "none", "unscheduled"],
    ["unscheduled", "today", "today"],
    ["unscheduled", "tomorrow", "upcoming"],
    ["unscheduled", "none", "unscheduled"],
    ["open", "today", "open"],
    ["open", "tomorrow", "open"],
    ["open", "none", "open"],
    ["completed", "today", "today"],
    ["completed", "tomorrow", "upcoming"],
    ["completed", "none", "unscheduled"],
  ];

  for (const [tab, due, expected] of cases) {
    it(`maps (${tab}, ${due}) -> ${expected}`, () => {
      expect(resolveTargetCategoryAfterQuickAdd(tab, due)).toBe(expected);
    });
  }
});

describe("defaultDueForTab", () => {
  it("picks sensible defaults for every category", () => {
    expect(defaultDueForTab("today")).toBe("today");
    expect(defaultDueForTab("overdue")).toBe("today");
    expect(defaultDueForTab("upcoming")).toBe("tomorrow");
    expect(defaultDueForTab("unscheduled")).toBe("none");
    expect(defaultDueForTab("open")).toBe("none");
    expect(defaultDueForTab("completed")).toBe("none");
  });
});

describe("endOfLocalDayOffset timezone & boundary handling", () => {
  it("handles month boundary (Jan 31 -> Feb 1) and leap year (Feb 28 -> Feb 29)", () => {
    const jan31 = new Date("2026-01-31T10:00:00.000Z");
    expect(endOfLocalDayOffset("UTC", 0, jan31)).toBe("2026-01-31T23:59:59.999Z");
    expect(endOfLocalDayOffset("UTC", 1, jan31)).toBe("2026-02-01T23:59:59.999Z");

    const feb28Leap = new Date("2028-02-28T10:00:00.000Z");
    expect(endOfLocalDayOffset("UTC", 1, feb28Leap)).toBe("2028-02-29T23:59:59.999Z");
  });

  it("handles year boundary (Dec 31 -> Jan 1)", () => {
    // 2026-12-31 23:30 in America/New_York (EST, UTC-5) is 2027-01-01T04:30:00Z
    const nyEve = new Date("2027-01-01T04:30:00.000Z");
    expect(endOfLocalDayOffset("America/New_York", 0, nyEve)).toBe("2027-01-01T04:59:59.999Z");
    expect(endOfLocalDayOffset("America/New_York", 1, nyEve)).toBe("2027-01-02T04:59:59.999Z");
  });

  it("handles DST spring-forward and fall-back transitions accurately", () => {
    // 2026-03-08 is US DST spring-forward (EST UTC-5 -> EDT UTC-4)
    const springForward = new Date("2026-03-08T15:00:00.000Z");
    expect(endOfLocalDayOffset("America/New_York", 0, springForward)).toBe("2026-03-09T03:59:59.999Z");
    expect(endOfLocalDayOffset("America/New_York", 1, springForward)).toBe("2026-03-10T03:59:59.999Z");

    // 2026-11-01 is US DST fall-back (EDT UTC-4 -> EST UTC-5)
    const fallBack = new Date("2026-11-01T15:00:00.000Z");
    expect(endOfLocalDayOffset("America/New_York", 0, fallBack)).toBe("2026-11-02T04:59:59.999Z");
    expect(resolveQuickDueAt("none", "America/New_York", fallBack)).toBeNull();
  });
});
