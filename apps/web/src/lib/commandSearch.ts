/**
 * Ranking and balanced per-group limiting for the global Command Palette.
 *
 * Rank precedence (higher is better):
 * 4 = exact title match
 * 3 = title prefix match
 * 2 = partial title match
 * 1 = secondary (description / content / keywords / server-matched body) match
 * 0 = no match
 */
export function rankSearchMatch(query: string, title: string, secondary?: string, serverMatched = false): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const lowerTitle = title.trim().toLowerCase();
  if (lowerTitle === q) return 4;
  if (lowerTitle.startsWith(q)) return 3;
  if (lowerTitle.includes(q)) return 2;
  if (secondary?.toLowerCase().includes(q)) return 1;
  if (serverMatched) return 1;
  return 0;
}

export interface RankableItem {
  id: string;
  label: string;
  secondary?: string;
  serverMatched?: boolean;
}

export interface SearchGroupInput<T extends RankableItem> {
  id: string;
  title: string;
  items: T[];
  defaultLimit: number;
  searchLimit: number;
}

export interface RankedGroup<T extends RankableItem> {
  id: string;
  title: string;
  items: T[];
}

/**
 * Filters and ranks every group independently before applying per-group limits,
 * so one large category cannot crowd out matches from other categories.
 */
export function filterAndRankGroups<T extends RankableItem>(groups: SearchGroupInput<T>[], query: string): RankedGroup<T>[] {
  const q = query.trim();
  const out: RankedGroup<T>[] = [];
  for (const group of groups) {
    if (!q) {
      const sliced = group.items.slice(0, group.defaultLimit);
      if (sliced.length) out.push({ id: group.id, title: group.title, items: sliced });
      continue;
    }
    const scored = group.items
      .map((item, idx) => ({ item, idx, score: rankSearchMatch(q, item.label, item.secondary, item.serverMatched) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .slice(0, group.searchLimit)
      .map((entry) => entry.item);
    if (scored.length) out.push({ id: group.id, title: group.title, items: scored });
  }
  return out;
}
