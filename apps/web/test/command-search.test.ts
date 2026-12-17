import { describe, expect, it } from "vitest";
import { filterAndRankGroups, rankSearchMatch } from "../src/lib/commandSearch";

describe("rankSearchMatch", () => {
  it("orders exact > prefix > partial > secondary/serverMatched > no match", () => {
    expect(rankSearchMatch("roadmap", "Roadmap")).toBe(4);
    expect(rankSearchMatch("roadmap", "Roadmap Q4")).toBe(3);
    expect(rankSearchMatch("roadmap", "2026 Roadmap Draft")).toBe(2);
    expect(rankSearchMatch("roadmap", "Untitled Note", "Covers the Q4 roadmap milestones")).toBe(1);
    expect(rankSearchMatch("roadmap", "Untitled Note", undefined, true)).toBe(1);
    expect(rankSearchMatch("roadmap", "Groceries", "milk eggs")).toBe(0);
  });

  it("treats blank queries as baseline match", () => {
    expect(rankSearchMatch("   ", "Anything")).toBe(1);
  });
});

describe("filterAndRankGroups", () => {
  it("finds items beyond index 8 without pre-search truncation", () => {
    const projects = Array.from({ length: 15 }, (_, idx) => ({
      id: `proj-${idx + 1}`,
      label: idx === 12 ? "Apollo Launch" : `Project ${idx + 1}`,
    }));

    const result = filterAndRankGroups(
      [{ id: "projects", title: "Projects", items: projects, defaultLimit: 5, searchLimit: 8 }],
      "apollo",
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.items.map((item) => item.id)).toEqual(["proj-13"]);
  });

  it("ranks exact and prefix matches ahead of partial and content matches", () => {
    const notes = [
      { id: "n1", label: "General", secondary: "mentions tax deadline" },
      { id: "n2", label: "Annual Tax Prep" },
      { id: "n3", label: "Tax Checklist" },
      { id: "n4", label: "Tax" },
    ];

    const result = filterAndRankGroups(
      [{ id: "notes", title: "Notes", items: notes, defaultLimit: 5, searchLimit: 8 }],
      "tax",
    );

    expect(result[0]?.items.map((item) => item.id)).toEqual(["n4", "n3", "n2", "n1"]);
  });

  it("applies per-group search limits so one large category cannot crowd out others", () => {
    const manyNotes = Array.from({ length: 20 }, (_, i) => ({ id: `note-${i}`, label: `Alpha note ${i}` }));
    const projects = [{ id: "proj-1", label: "Alpha project" }];
    const chats = [{ id: "chat-1", label: "Alpha chat" }];

    const result = filterAndRankGroups(
      [
        { id: "notes", title: "Notes", items: manyNotes, defaultLimit: 4, searchLimit: 5 },
        { id: "projects", title: "Projects", items: projects, defaultLimit: 4, searchLimit: 5 },
        { id: "chats", title: "Chats", items: chats, defaultLimit: 4, searchLimit: 5 },
      ],
      "alpha",
    );

    expect(result.map((g) => g.id)).toEqual(["notes", "projects", "chats"]);
    expect(result[0]?.items).toHaveLength(5);
    expect(result[1]?.items).toHaveLength(1);
    expect(result[2]?.items).toHaveLength(1);
  });

  it("returns default recent slice when query is empty", () => {
    const notes = Array.from({ length: 12 }, (_, i) => ({ id: `note-${i}`, label: `Note ${i}` }));
    const result = filterAndRankGroups(
      [{ id: "notes", title: "Notes", items: notes, defaultLimit: 5, searchLimit: 8 }],
      "",
    );
    expect(result[0]?.items.map((item) => item.id)).toEqual(["note-0", "note-1", "note-2", "note-3", "note-4"]);
  });
});
