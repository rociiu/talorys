import { describe, expect, it } from "vitest";
import { keys } from "../src/hooks/queries";

describe("React Query keys", () => {
  it("isolates literal 'palette' searches from unfiltered list caches", () => {
    expect(keys.notes("palette")).not.toEqual(keys.notes());
    expect(keys.conversations("palette")).not.toEqual(keys.conversations());
    expect(keys.memories("palette")).not.toEqual(keys.memories());

    // Normalizes surrounding whitespace so equivalent queries share a cache entry
    expect(keys.notes("  palette  ")).toEqual(keys.notes("palette"));
    expect(keys.conversations("  palette ")).toEqual(keys.conversations("palette"));
    expect(keys.notes("   ")).toEqual(keys.notes());
    expect(keys.conversations("")).toEqual(keys.conversations());
  });

  it("keeps stable domain prefixes for targeted cache invalidation", () => {
    expect(keys.notes("palette")[0]).toBe("notes");
    expect(keys.notes()[0]).toBe("notes");
    expect(keys.conversations("palette")[0]).toBe("conversations");
    expect(keys.conversations()[0]).toBe("conversations");
    expect(keys.taskCategory("today", "proj-1", "urgent", 50, 0)[0]).toBe("tasks");
  });

  it("includes every query-affecting parameter in taskCategory keys", () => {
    const base = keys.taskCategory("today", null, "", 50, 0);
    expect(keys.taskCategory("today", null, "report", 50, 0)).not.toEqual(base);
    expect(keys.taskCategory("today", "proj-1", "", 50, 0)).not.toEqual(base);
    expect(keys.taskCategory("today", null, "", 50, 50)).not.toEqual(base);
    expect(keys.taskCategory("upcoming", null, "", 50, 0)).not.toEqual(base);
  });
});
