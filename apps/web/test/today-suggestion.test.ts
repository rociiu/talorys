import { describe, expect, it } from "vitest";
import { readDismissedSuggestions, recordDismissedSuggestion, suggestionIdentity } from "../src/lib/todaySuggestion";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("today suggestion dismissal", () => {
  it("produces deterministic identities scoped to suggestion attributes", () => {
    expect(suggestionIdentity({ kind: "review_overdue", count: 2 })).toBe("review_overdue:2");
    expect(suggestionIdentity({ kind: "review_overdue", count: 3 })).toBe("review_overdue:3");
    expect(suggestionIdentity({ kind: "plan_project", project_id: "p1", project_name: "Alpha", count: 0 })).toBe("plan_project:p1:0");
    expect(suggestionIdentity({ kind: "review_project", project_id: "p1", project_name: "Alpha", count: 4 })).toBe("review_project:p1:4");
    expect(suggestionIdentity({ kind: "create_first_task" })).toBe("create_first_task");
  });

  it("allows subsequent unrelated or updated suggestions to appear after dismissing one", () => {
    const storage = memoryStorage();
    const first = suggestionIdentity({ kind: "review_overdue", count: 2 });
    const updated = suggestionIdentity({ kind: "review_overdue", count: 3 });
    const other = suggestionIdentity({ kind: "plan_project", project_id: "p2", project_name: "Launch", count: 0 });

    const dismissed = recordDismissedSuggestion(first, storage);
    expect(dismissed).toContain(first);
    expect(dismissed).not.toContain(updated);
    expect(dismissed).not.toContain(other);
    expect(readDismissedSuggestions(storage)).toEqual([first]);
  });

  it("bounds stored dismissal history to avoid unbounded storage growth", () => {
    const storage = memoryStorage();
    for (let i = 1; i <= 40; i++) {
      recordDismissedSuggestion(`review_overdue:${i}`, storage);
    }
    const stored = readDismissedSuggestions(storage);
    expect(stored).toHaveLength(25);
    expect(stored[0]).toBe("review_overdue:16");
    expect(stored[24]).toBe("review_overdue:40");
  });

  it("handles unavailable or throwing storage gracefully", () => {
    const broken = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
    } as unknown as Storage;

    expect(readDismissedSuggestions(null)).toEqual([]);
    expect(readDismissedSuggestions(broken)).toEqual([]);
    expect(recordDismissedSuggestion("create_first_task", broken)).toEqual(["create_first_task"]);
  });
});
