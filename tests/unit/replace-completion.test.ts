/** Replace verification must preserve concurrent writes, including on stale replicas. */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { pageContentHash } from "../../src/content-hash.js";
import { decodeYDocToHtml } from "../../src/yjs-html-decoder.js";
import { htmlToMarkdown } from "../../src/tools/helpers.js";
import { addBlocksToDoc, assertContentUnchanged, composeUpdate, ConfirmedPageCache, verifyReplacement } from "../../src/yjs-ws-writer.js";
import { markdownToSchema } from "../../src/markdown-parser.js";

function clearDoc(doc: Y.Doc): void {
  const roots = doc.getArray("rootChildren");
  roots.delete(0, roots.length);
  doc.getMap("blocks").clear();
}

function textOf(doc: Y.Doc): string {
  const blocks = doc.getMap("blocks");
  return doc.getArray<string>("rootChildren").toArray()
    .map((id) => String((blocks.get(id) as Y.Map<unknown> | undefined)?.get("characters") ?? ""))
    .join("");
}

describe("replace completion (CON-10)", () => {
  it("reports a conflict and preserves blocks the replacing writer never saw", () => {
    // Server copy: original content, then an append from another connection.
    const server = new Y.Doc();
    addBlocksToDoc(server, markdownToSchema("# Original Header\n\nOriginal body."));
    const stale = new Y.Doc();
    Y.applyUpdate(stale, Y.encodeStateAsUpdate(server)); // the replacer's copy: no append yet
    const appender = new Y.Doc();
    Y.applyUpdate(appender, Y.encodeStateAsUpdate(server));
    addBlocksToDoc(appender, markdownToSchema("## Appended\n\nToken 987654."));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(appender));

    // The replace, made against the stale copy: clear what it sees, write the new content.
    const before = Y.encodeStateVector(stale);
    stale.transact(() => {
      const rch = stale.getArray<string>("rootChildren");
      rch.delete(0, rch.length);
      const blocks = stale.getMap("blocks");
      for (const k of Array.from(blocks.keys())) blocks.delete(k);
      addBlocksToDoc(stale, markdownToSchema("# Replaced\n\nNew body."));
    });
    const own = stale.getArray<string>("rootChildren").toArray();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(stale, before));

    // Reproduces the live failure: original gone, appended text survives.
    expect(textOf(server)).not.toContain("Original Header");
    expect(textOf(server)).toContain("987654");

    const state = Y.encodeStateAsUpdate(server);
    expect(verifyReplacement(server, own)).toEqual({ success: false, error: expect.stringContaining("Concurrent edits") });
    expect(Y.encodeStateAsUpdate(server)).toEqual(state);
    expect(textOf(server)).toContain("987654");
    expect(textOf(server)).toContain("Replaced");
    expect(textOf(server)).toContain("New body.");
  });

  it("checks the order, presence and contents of the block map without another write", () => {
    const doc = new Y.Doc();
    addBlocksToDoc(doc, markdownToSchema("# First\n\nSecond"));
    const ids = doc.getArray<string>("rootChildren").toArray();
    expect(verifyReplacement(doc, ids).success).toBe(true);
    expect(verifyReplacement(doc, ids.slice().reverse()).success).toBe(false);
    expect(verifyReplacement(doc, [...ids, "missing"]).success).toBe(false);
    expect(verifyReplacement(doc, []).success).toBe(false);
    doc.getMap("blocks").delete(ids[0]);
    expect(verifyReplacement(doc, ids).success).toBe(false);
    expect(verifyReplacement(new Y.Doc(), []).success).toBe(true);
  });

  it.each(["html", "markdown"] as const)("checks a %s content hash against the merged snapshot", (hashFormat) => {
    const doc = new Y.Doc();
    addBlocksToDoc(doc, markdownToSchema("# Before\n\nParagraph 🐦"));
    const html = decodeYDocToHtml(doc);
    const expectedContentHash = pageContentHash(hashFormat === "html" ? html : htmlToMarkdown(html));
    const guard = () => assertContentUnchanged(doc, { hashFormat, expectedContentHash });
    expect(guard).not.toThrow();
    const changed = new Y.Doc();
    Y.applyUpdate(changed, Y.encodeStateAsUpdate(doc));
    addBlocksToDoc(changed, markdownToSchema("Edited."));
    expect(() => composeUpdate(doc, Y.encodeStateAsUpdate(changed), guard)).toThrow(/No update sent/);
    expect(textOf(doc)).toContain("Edited.");
  });

  it("limits both the number and total size of cached confirmations", () => {
    const cache = new ConfirmedPageCache(2, 4);
    cache.remember("a", new Uint8Array(1));
    cache.remember("b", new Uint8Array(2));
    cache.remember("a", new Uint8Array(1));
    cache.remember("c", new Uint8Array(1));
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toHaveLength(1);
    cache.remember("c", new Uint8Array(4));
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("c")).toHaveLength(4);
    cache.remember("c", new Uint8Array(5));
    expect(cache.get("c")).toBeUndefined();
  });

  it("a delete-only update leaves the clock unchanged but carries a delete set (so it must still be sent)", () => {
    const server = new Y.Doc();
    addBlocksToDoc(server, markdownToSchema("# Leftover"));
    const writer = new Y.Doc();
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(server));
    const before = Y.encodeStateVector(writer);
    writer.transact(() => clearDoc(writer));
    const diff = Y.encodeStateAsUpdate(writer, before);
    expect(Y.decodeStateVector(Y.encodeStateVector(writer)).get(writer.clientID) ?? 0).toBe(0);
    expect(Y.decodeUpdate(diff).ds.clients.size).toBeGreaterThan(0);
    Y.applyUpdate(server, diff);
    expect(server.getArray("rootChildren").length).toBe(0);
  });

  // CON-11, seen live: an append, then a replace that received a copy without the append.
  // The replace reported success and the appended section stayed above the new content.
  describe("replace right after this process appended (CON-11)", () => {
    const setup = () => {
      const fresh = new Y.Doc(); // a server copy that has the append
      addBlocksToDoc(fresh, markdownToSchema("# Original Header\n\nOriginal body."));
      const stale = new Y.Doc(); // a server copy that doesn't yet
      Y.applyUpdate(stale, Y.encodeStateAsUpdate(fresh));
      const appender = new Y.Doc();
      Y.applyUpdate(appender, Y.encodeStateAsUpdate(fresh));
      addBlocksToDoc(appender, markdownToSchema("## Appended\n\nToken 987654."));
      Y.applyUpdate(fresh, Y.encodeStateAsUpdate(appender));
      const known = Y.encodeStateAsUpdate(appender); // what this process last wrote
      return { fresh, stale, known };
    };
    const replace = (doc: Y.Doc) => () => {
      const rch = doc.getArray<string>("rootChildren");
      rch.delete(0, rch.length);
      const blocks = doc.getMap("blocks");
      for (const k of Array.from(blocks.keys())) blocks.delete(k);
      addBlocksToDoc(doc, markdownToSchema("# Replaced\n\nNew body."));
    };

    it("without the known state, the append survives on an up-to-date server (the bug)", () => {
      const { fresh, stale } = setup();
      const writer = new Y.Doc();
      Y.applyUpdate(writer, Y.encodeStateAsUpdate(stale));
      Y.applyUpdate(fresh, composeUpdate(writer, undefined, replace(writer)));
      expect(textOf(fresh)).toContain("987654");
    });

    it("with the known state, both a lagging and an up-to-date server end with only the new content", () => {
      const { fresh, stale, known } = setup();
      const writer = new Y.Doc();
      Y.applyUpdate(writer, Y.encodeStateAsUpdate(stale));
      const update = composeUpdate(writer, known, replace(writer));
      for (const server of [stale, fresh]) {
        Y.applyUpdate(server, update);
        expect(textOf(server)).not.toContain("987654");
        expect(textOf(server)).not.toContain("Original Header");
        expect(textOf(server)).toContain("Replaced");
      }
    });

    it("merging the known state never resurrects content someone else deleted", () => {
      const { fresh, known } = setup();
      // Another client deletes everything after our append.
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(fresh));
      other.transact(() => clearDoc(other));
      Y.applyUpdate(fresh, Y.encodeStateAsUpdate(other));
      const writer = new Y.Doc();
      Y.applyUpdate(writer, Y.encodeStateAsUpdate(fresh));
      Y.applyUpdate(fresh, composeUpdate(writer, known, () => addBlocksToDoc(writer, markdownToSchema("Appended later."))));
      expect(textOf(fresh)).not.toContain("987654");
      expect(textOf(fresh)).toContain("Appended later.");
    });
  });
});
