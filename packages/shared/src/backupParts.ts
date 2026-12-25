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
  const whole = JSON.stringify(backup);
  if (size(whole) <= limit) return [whole];
  const { data, ...header } = backup;
  const { settings, memories, projects, conversations, event_sources, events, ...rest } = data;
  const collections = { projects, conversations, event_sources, events, memories: successorsFirst(memories), ...rest };
  const lines = [...backupFragments(header, settings, collections, limit)].join("").trimEnd().split("\n");
  return lines.pop() === "true" ? lines : null;
}

const encoder = new TextEncoder();
const size = (value: string) => encoder.encode(value).byteLength;

// Stream fragments, reserving space for the closing array and object delimiters.
// In multipart mode each line is independently importable. A final marker lets
// the client discard all provisional files if the connection ends prematurely.
export function* backupFragments(
  header: Omit<Backup, "data">,
  settings: unknown,
  collections: Partial<Record<Exclude<keyof Backup["data"], "settings">, Iterable<unknown>>>,
  limit?: number,
) {
  const parts = limit !== undefined;
  const start = JSON.stringify(header).slice(0, -1) + ',"data":{';
  const first = start + '"settings":' + JSON.stringify(settings);
  let bytes = size(first);
  if (parts && bytes + 2 > limit) { yield "null\n"; return; }
  yield first;
  for (const [name, records] of Object.entries(collections)) {
    if (!records) continue;
    const field = JSON.stringify(name) + ":[";
    let open = false;
    for (const record of records) {
      const json = JSON.stringify(record);
      const length = parts ? size(json) : 0;
      let prefix = open ? "," : "," + field;
      if (parts && bytes + prefix.length + length + 3 > limit) {
        yield (open ? "]" : "") + "}}\n";
        prefix = field;
        bytes = size(start);
        if (bytes + prefix.length + length + 3 > limit) { yield "null\n"; return; }
        yield start;
      }
      yield prefix + json;
      bytes += prefix.length + length;
      open = true;
    }
    if (open) {
      yield "]";
      bytes++;
    } else if (!parts) yield "," + field + "]";
  }
  yield parts ? "}}\ntrue\n" : "}}";
}
