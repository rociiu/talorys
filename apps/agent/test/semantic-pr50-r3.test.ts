import { describe, expect, it } from "vitest";

const cardSources = import.meta.glob("../../web/src/components/SemanticRecallCard.tsx", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const enSources = import.meta.glob("../../web/src/lib/i18n/en.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const card = Object.values(cardSources)[0] ?? "";
const en = Object.values(enSources)[0] ?? "";

describe("semantic recall Settings hint", () => {
  it("R3: the hint names the item cap apart from the memory cap and the leftover comment is gone", () => {
    expect(card).not.toBe("");
    expect(en).not.toBe("");
    expect(card).toContain("s?.items?.items_cap ?? DEFAULT_ITEM_CAP");
    expect(card).toContain('t("semantic.description", { cap: savedCap, itemCap })');
    expect(en).toContain("Memories use up to {cap} embeddings per day; tasks, notes and reminders have their own {itemCap} per day.");
    expect(card).not.toContain("{/* At the default cap");
  });
});
