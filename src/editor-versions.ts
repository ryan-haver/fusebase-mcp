import * as Y from "yjs";

interface Snapshot {
  clocks: Map<number, number>;
  deleted: ReturnType<typeof Y.createDeleteSetFromStructStore>["clients"];
  expires: number;
  size: number;
}

// A delete-only operation changes no state vector. A replica has to cover every
// deleted interval as well as the highest observed clock for each client.
function includes(current: Snapshot, seen: Snapshot): boolean {
  for (const [client, clock] of seen.clocks) {
    if ((current.clocks.get(client) ?? 0) < clock) return false;
  }
  for (const [client, intervals] of seen.deleted) {
    const now = current.deleted.get(client);
    if (!now) return false;
    // Yjs produces sorted, merged ranges, so comparison is linear.
    let index = 0;
    for (const { clock, len } of intervals) {
      while (index < now.length && now[index].clock + now[index].len <= clock) index++;
      const range = now[index];
      if (!range || range.clock > clock || range.clock + range.len < clock + len) return false;
    }
  }
  return true;
}

/** Keep recent revision metadata alone. Every returned document must come from the editor. */
export class EditorVersions {
  private readonly pages = new Map<string, Snapshot>();
  private size = 0;
  constructor(private readonly maxPages = 200, private readonly maxEntries = 50_000) {}

  private drop(key: string) {
    this.size -= this.pages.get(key)?.size ?? 0;
    this.pages.delete(key);
  }

  accept(key: string, doc: Y.Doc, remember = true): boolean {
    const now = Date.now();
    const previous = this.pages.get(key);
    if (!previous && !remember) return true;
    const clocks = Y.decodeStateVector(Y.encodeStateVector(doc));
    const deleted = Y.createDeleteSetFromStructStore(doc.store).clients;
    let size = clocks.size;
    for (const ranges of deleted.values()) size += ranges.length;
    const next = { clocks, deleted, expires: now + 300_000, size };
    if (previous && previous.expires > now && !includes(next, previous)) return false;
    if (remember) {
      this.drop(key);
      if (size <= this.maxEntries) {
        this.pages.set(key, next);
        this.size += size;
        while (this.pages.size > this.maxPages || this.size > this.maxEntries) {
          this.drop(this.pages.keys().next().value!);
        }
      }
    }
    return true;
  }
}
