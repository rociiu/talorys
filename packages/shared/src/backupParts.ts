import { BACKUP_MAX_BYTES } from "./constants";
import type { Backup } from "./schemas";

type Memories = Backup["data"]["memories"];

// A link can only be restored if its target is present in this or an earlier file.
// Follow each chain once, emitting successors before the memories they replaced.
function* successorsFirst(memories: Memories) {
  const remaining = new Map(memories.map((m) => [m.id, m]));
  for (const { id } of memories) {
    const chain: Memories = [];
    let row = remaining.get(id);
    while (row) {
      remaining.delete(row.id);
      chain.push(row);
      row = typeof row.superseded_by === "string" ? remaining.get(row.superseded_by) : undefined;
    }
    yield* chain.reverse();
  }
}

/**
 * Split a trusted export into ordinary v1 files. Omitted collections default to
 * empty on import. Return null rather than a partial set if a row cannot fit.
 */
export function backupParts(backup: Backup, limit = BACKUP_MAX_BYTES): string[] | null {
  const encoder = new TextEncoder();
  const size = (json: string) => encoder.encode(json).length;
  const whole = JSON.stringify(backup);
  if (size(whole) <= limit) return [whole];

  const { data, ...header } = backup;
  const parts: string[] = [];
  let current: Record<string, unknown> = { settings: data.settings };
  const serialize = () => JSON.stringify({ ...header, data: current });
  let bytes = size(serialize());
  if (bytes > limit) return null;

  // Put projects before tasks and notes, conversations before messages, and
  // sources and events before their rules and action runs.
  const { settings: _, memories, projects, conversations, event_sources, events, ...rest } = data;
  const collections = { projects, conversations, event_sources, events, memories: successorsFirst(memories), ...rest };
  for (const [key, rows] of Object.entries(collections)) {
    // A new field adds its JSON key, colon and brackets. Subsequent rows add a comma.
    const fieldBytes = size(JSON.stringify(key)) + 3;
    const overhead = () => key in current ? 1 : fieldBytes + Number(Object.keys(current).length > 0);
    for (const row of rows) {
      const rowBytes = size(JSON.stringify(row));
      if (bytes + overhead() + rowBytes > limit) {
        parts.push(serialize());
        current = {};
        bytes = size(serialize());
      }
      bytes += overhead() + rowBytes;
      if (bytes > limit) return null;
      const list = (current[key] ??= []) as unknown[];
      list.push(row);
    }
  }
  parts.push(serialize());
  return parts;
}
