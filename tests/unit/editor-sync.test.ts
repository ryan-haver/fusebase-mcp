import { EventEmitter } from "node:events";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { EditorVersions } from "../../src/editor-versions.js";
import { markdownToSchema } from "../../src/markdown-parser.js";
import { pageContentHash } from "../../src/content-hash.js";
import { withRequest, type RequestExtra } from "../../src/request-context.js";
import { decodeYDocToHtml } from "../../src/yjs-html-decoder.js";
import {
  addBlocksToDoc, appendContentViaWebSocket, editorSyncFrame, readContentViaWebSocket, writeContentViaWebSocket,
} from "../../src/yjs-ws-writer.js";

let server: Y.Doc;
let writes: number;
let broken: boolean;
let omitApply: boolean;
let beforeSync: ((socket: EventEmitter) => void) | undefined;
let afterWrite: ((socket: EventEmitter) => void) | undefined;
let delayAck: boolean;
let incremental: boolean;
const sockets: URL[] = [];
const snapshots: Y.Doc[] = [];

function syncFrame(type: number, payload: Uint8Array): Buffer {
  let n = payload.length;
  const header = [0, type];
  while (n >= 128) { header.push((n & 127) | 128); n >>>= 7; }
  return Buffer.concat([Buffer.from([...header, n]), payload]);
}

vi.mock("ws", () => ({
  WebSocket: class extends EventEmitter {
    constructor(url: URL) {
      super();
      sockets.push(url);
      queueMicrotask(() => {
        if (beforeSync) return beforeSync(this);
        this.emit("open");
        this.emit("message", Buffer.from([0x13]), true);
        this.emit("message", Buffer.from([0]), false);
        this.emit("message", Buffer.from([0x11]), true);
        this.emit("message", syncFrame(0, Y.encodeStateVector(server)), true);
        if (incremental) this.emit("message", syncFrame(2, Y.encodeStateAsUpdateV2(server)), true);
        const message = broken ? Buffer.from([0, 1, 4, 0, 0]) : syncFrame(1, Y.encodeStateAsUpdateV2(snapshots.shift() ?? server));
        this.emit("message", message, true);
        this.emit("message", message, true); // duplicate snapshot
      });
    }
    send(data: Buffer, callback?: () => void) {
      if (data[0] === 0 && data[1] === 2) {
        writes++;
        if (!omitApply) Y.applyUpdate(server, editorSyncFrame(data).payload);
        afterWrite?.(this);
        if (delayAck) return;
      }
      callback?.();
    }
    close() { this.emit("close", 1000, Buffer.alloc(0)); }
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ token: "sample+value" })));
  server = new Y.Doc();
  addBlocksToDoc(server, markdownToSchema("# Original\n\nFirst draft"));
  writes = 0;
  broken = false;
  omitApply = false;
  delayAck = false;
  incremental = false;
  beforeSync = undefined;
  afterWrite = undefined;
  sockets.length = 0;
  snapshots.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function finish<T>(result: Promise<T>) {
  await vi.runAllTimersAsync();
  return result;
}

describe("editor socket synchronization", () => {
  it("keeps the first socket failure even if late errors and an open event follow", async () => {
    beforeSync = socket => {
      socket.emit("error", Error("first"));
      socket.emit("error", Error("second"));
      socket.emit("open");
    };
    const args = ["example.test", "w", "late-error", "session"] as const;
    const read = await finish(readContentViaWebSocket(...args));
    const write = await finish(writeContentViaWebSocket(...args, markdownToSchema("Draft")));
    for (const result of [read, write]) expect(result).toMatchObject({ success: false, error: "WebSocket error: first" });
    expect(writes).toBe(0);
  });

  it("stops before opening another socket if the stale revision retry delay exhausts the budget", async () => {
    const args = ["example.test", "w", "retry-budget", "session"] as const;
    await finish(readContentViaWebSocket(...args));
    snapshots.push(new Y.Doc());
    const pending = readContentViaWebSocket(...args, { timeout: 600 });
    await vi.advanceTimersByTimeAsync(360);
    vi.setSystemTime(Date.now() + 1000);
    expect(await finish(pending)).toMatchObject({ success: false, stale: true });
    expect(sockets).toHaveLength(2);
  });

  it.each([
    ["refused", 401, {}, "Token request failed: 401"],
    ["incomplete", 200, {}, "did not issue a token"],
    ["invalid", 200, { token: 42 }, "did not issue a token"],
    ["empty", 200, { token: " " }, "did not issue a token"],
    ["missing", 200, null, "did not issue a token"],
  ] as const)("stops before opening a socket on a %s editor token", async (id, status, body, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
    const read = await finish(readContentViaWebSocket("example.test", "w", id, "session"));
    const write = await finish(writeContentViaWebSocket("example.test", "w", id, "session", []));
    for (const result of [read, write]) {
      expect(result.success).toBe(false);
      expect(result.error).toContain(expected);
    }
    expect(sockets).toHaveLength(0);
  });

  it("bounds editor authentication responses and keeps their contents out of diagnostics", async () => {
    const marker = "private-fixture";
    const cancel = vi.fn().mockRejectedValue(new Error(marker));
    const token = vi.fn()
      .mockRejectedValueOnce(new Error(marker))
      .mockResolvedValueOnce(new Response(marker))
      .mockResolvedValueOnce(Response.json({ token: marker.repeat(5000) }))
      .mockResolvedValueOnce({ ok: false, status: 503, body: { cancel } });
    vi.stubGlobal("fetch", token);
    for (const reason of [/reach the editor/, /Invalid editor/, /Invalid editor/, /503/]) {
      const result = await finish(writeContentViaWebSocket("example.test", "w", "token", "session", []));
      expect(result.success).toBe(false);
      expect(result.error).toMatch(reason);
      expect(result.error).not.toContain(marker);
      expect(token.mock.lastCall?.[1].redirect).toBe("error");
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(0);
  });

  it.each(["error", "close", "timeout", "upgrade", "cancel"])("returns a failed read and a safe stop on %s before sync", async mode => {
    const resume = vi.fn();
    for (const action of ["read", "write"]) {
      const controller = new AbortController();
      beforeSync = socket => {
        if (mode === "error") socket.emit("error", Error("disconnected"));
        if (mode === "close") socket.emit("close", 1011, Buffer.from("restart"));
        if (mode === "upgrade") socket.emit("unexpected-response", null, { statusCode: 503, resume });
        if (mode === "cancel") controller.abort();
      };
      const ctx = { mcpReq: { signal: controller.signal } } as RequestExtra;
      const args = ["example.test", "w", "before-" + mode, "session"] as const;
      const result = await finish(withRequest(ctx, () => action === "read"
        ? readContentViaWebSocket(...args)
        : writeContentViaWebSocket(...args, markdownToSchema("After"))));
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/disconnected|restart|Timeout|HTTP 503|cancelled/i);
      if (mode === "cancel" && action === "write") expect(result).toMatchObject({ unconfirmed: false });
    }
    if (mode === "upgrade") expect(resume).toHaveBeenCalledTimes(2);
    expect(writes).toBe(0);
  });

  it.each(["error", "close", "throw", "timeout"])("verifies a sent update once after %s and never resends it", async mode => {
    incremental = true;
    delayAck = mode === "timeout";
    afterWrite = socket => {
      if (mode === "error") socket.emit("error", Error("write callback lost"));
      if (mode === "close") socket.emit("close", 1006, Buffer.alloc(0));
      if (mode === "throw") throw Error("write callback lost");
    };
    const result = await finish(appendContentViaWebSocket("example.test", "w", "after-" + mode, "session", markdownToSchema("Added"), { timeout: 500 }));
    expect(result.success).toBe(true);
    expect(writes).toBe(1);
    expect(sockets).toHaveLength(2);
    expect(decodeYDocToHtml(server).match(/Added/g)).toHaveLength(1);
  });

  it("reports an unconfirmed update if cancelled on the wire", async () => {
    const controller = new AbortController();
    const ctx = { mcpReq: { signal: controller.signal } } as RequestExtra;
    afterWrite = () => controller.abort();
    const result = await finish(withRequest(ctx, () =>
      appendContentViaWebSocket("example.test", "w", "sent-cancel", "session", markdownToSchema("Added"))));
    expect(result).toMatchObject({ success: false, unconfirmed: true });
    expect(result.error).toMatch(/Verify the page/);
    expect(writes).toBe(1);
  });

  it("reports a failed read-back without issuing another write", async () => {
    afterWrite = () => { beforeSync = socket => { socket.emit("close", 1011, Buffer.alloc(0)); }; };
    const result = await finish(appendContentViaWebSocket("example.test", "w", "failed-read-back", "session", markdownToSchema("Added")));
    expect(result).toMatchObject({ success: false, unconfirmed: true });
    expect(result.error).toMatch(/last read error: Connection closed/);
    expect(writes).toBe(1);
  });

  it("preserves a stale read result if the next read fails to authenticate", async () => {
    const read = () => finish(readContentViaWebSocket("example.test", "w", "stale-then-failed", "session"));
    expect((await read()).success).toBe(true);
    snapshots.push(new Y.Doc());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({token:"test"})).mockResolvedValueOnce(new Response(null, {status:401})));
    expect(await read()).toMatchObject({success:false, stale:true});
    expect(writes).toBe(0);
  });

  it("refuses to return an incomplete ordered document", async () => {
    const missing = new Y.Doc();
    missing.getArray<string>("rootChildren").push(["absent"]);
    snapshots.push(missing);
    const result = await finish(readContentViaWebSocket("example.test", "w", "incomplete-order", "session"));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Could not decode page content/);
  });

  it("does not send an empty append and removes both root orders on replacement", async () => {
    const children = new Y.Array<string>();
    children.push(server.getArray<string>("rootChildren").toArray());
    server.getMap("root").set("children", children);
    const args = ["example.test", "w", "both-orders", "session"] as const;
    expect((await finish(appendContentViaWebSocket(...args, []))).success).toBe(true);
    expect(writes).toBe(0);
    expect((await finish(writeContentViaWebSocket(...args, markdownToSchema("Replacement")))).success).toBe(true);
    expect(writes).toBe(1);
    expect(children.length).toBe(0);
    expect(decodeYDocToHtml(server)).not.toContain("First draft");
  });
  it.each([[0, 1], [0, 1, 0x80], [0, 2, 0], [0, 1, 3, 1, 2], [0, 0, 0x80, 0x80, 0x80, 0x80, 0x80]])(
    "rejects incomplete or oversized length headers (%#)", (...bytes) => {
      expect(() => editorSyncFrame(Uint8Array.from(bytes))).toThrow(/editor sync/);
    },
  );

  it("sends one update for duplicate snapshots and confirms it on a separate socket", async () => {
    const expectedContentHash = pageContentHash(decodeYDocToHtml(server));
    const result = await finish(writeContentViaWebSocket("example.test", "a/b", "page #1", "session", markdownToSchema("After"), { expectedContentHash }));
    expect(result.success).toBe(true);
    expect(writes).toBe(1);
    expect(sockets).toHaveLength(2);
    expect(sockets[0].pathname).toBe("/socket.io.editor/a%2Fb/page%20%231");
    expect(sockets[0].searchParams.get("token")).toBe("sample+value");
    expect(decodeYDocToHtml(server)).toContain("After");
  });

  it("makes no update when the supplied version is stale", async () => {
    const result = await finish(writeContentViaWebSocket("example.test", "ws", "guard", "session", markdownToSchema("After"), { expectedContentHash: pageContentHash("Before") }));
    expect(result.error).toMatch(/No update sent/);
    expect(writes).toBe(0);
    expect(decodeYDocToHtml(server)).toContain("First draft");
  });

  it.each(["column", "cell", "reference", "type"])("preserves incoming tables with an attachment %s", async marker => {
    // Exercise the recognisable markers independently. These are not a proposed native file encoding.
    addBlocksToDoc(server, [{ type: "table", columns: [{ type: "text", text: "QA" }],
      rows: [{ cells: [{ cellType: "text", children: [] }] }] }]);
    const blocks = [...server.getMap<Y.Map<unknown>>("blocks").values()];
    const column = blocks.find(block => block.get("type") === "column")!;
    const cell = blocks.find(block => block.get("type") === "tableCellText")!;
    if (marker === "column") column.set("columnType", "attachment");
    if (marker === "cell") cell.set("cellType", "attachment");
    if (marker === "type") cell.set("type", "tableCellAttachment");
    if (marker === "reference") cell.set("attachmentGlobalId", "private-fixture-id");
    const before = Y.encodeStateAsUpdateV2(server);
    const html = decodeYDocToHtml(server);
    expect(html).toContain("[Attachment]");
    expect(html).not.toContain("private-fixture-id");
    const page = "guard-" + marker;
    const result = await finish(writeContentViaWebSocket("example.test", "ws", page, "session", markdownToSchema("Replace"), {
      expectedContentHash: pageContentHash(html),
    }));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/attachment cell.*No update sent/);
    expect(result.error).not.toContain("private-fixture-id");
    expect(writes).toBe(0);
    expect(Y.encodeStateAsUpdateV2(server)).toEqual(before);
    const append = await finish(writeContentViaWebSocket("example.test", "ws", page, "session", markdownToSchema("Add"), { replace: false }));
    expect(append.success).toBe(true);
    expect(writes).toBe(1);
    expect(decodeYDocToHtml(server)).toMatch(/\[Attachment\][\s\S]*Add/);
  });

  it.each(["hidden", "orphan", "unresolved", "missing row", "missing rows", "invalid rows", "missing children",
    "missing table", "missing columns", "missing column", "partial rows", "untyped reference", "raw untyped",
    "raw cell", "raw table", "raw column", "raw reference", "raw type"])("keeps %s file cells out of destructive replacements", async marker => {
    addBlocksToDoc(server, [{ type: "table", columns: [{ type: "text", text: "QA" }],
      rows: [{ cells: [{ cellType: "text", children: [] }] }] }]);
    const blocks = server.getMap<Y.Map<unknown>>("blocks");
    const byType = (type: string) => [...blocks.values()].find(block => block.get("type") === type)!;
    const cell = byType("tableCellText");
    if (marker === "orphan") {
      blocks.delete(byType("table").get("id") as string);
      cell.set("attachmentGlobalId", "private-fixture-id");
    } else if (marker === "untyped reference") {
      cell.delete("type");
      cell.set("attachmentGlobalId", "private-fixture-id");
    } else if (marker.startsWith("raw")) {
      const raw = server.getMap("blocks");
      const fields = {
        "raw untyped": { attachmentGlobalId: "private-fixture-id" },
        "raw cell": { cellType: "attachment" },
        "raw table": { type: "table" },
        "raw column": { columnType: "attachment" },
        "raw reference": { type: "tableCellText", attachmentGlobalId: "private-fixture-id" },
        "raw type": { type: "tableCellAttachment" },
      };
      raw.set("unrecognized", { type: "paragraph" });
      raw.set("partial", fields[marker as keyof typeof fields]);
    } else {
      byType("column").set("columnType", "attachment");
      if (marker === "missing table") blocks.delete(byType("table").get("id") as string);
      if (marker === "missing columns") byType("table").delete("columns");
      if (marker === "missing column") blocks.delete(byType("column").get("id") as string);
      if (marker === "partial rows") byType("table").set("rows", []);
      if (marker === "hidden") cell.set("hidden", true);
      if (marker === "unresolved") blocks.delete(cell.get("id") as string);
      if (marker === "missing row") blocks.delete(byType("row").get("id") as string);
      if (marker === "missing rows") byType("table").delete("rows");
      if (marker === "invalid rows") byType("table").set("rows", "invalid");
      if (marker === "missing children") byType("row").delete("children");
    }
    const before = Y.encodeStateAsUpdateV2(server);
    const result = await finish(writeContentViaWebSocket("example.test", "ws", marker, "session", []));
    expect(result.error).toMatch(/attachment cell.*No update sent/);
    expect(writes).toBe(0);
    expect(Y.encodeStateAsUpdateV2(server)).toEqual(before);
  });

  it("allows a replacement with a genuinely empty file column and a separate file block", async () => {
    addBlocksToDoc(server, [
      { type: "table", columns: [{ type: "attachment", text: "File" }], rows: [{ cells: [null] }] },
      { type: "file", fileId: "fixture" },
    ]);
    const result = await finish(writeContentViaWebSocket("example.test", "ws", "empty-file", "session", markdownToSchema("Replace")));
    expect(result.success).toBe(true);
    expect(writes).toBe(1);
  });

  it("keeps a collaborator's concurrent addition and reports the conflict", async () => {
    afterWrite = () => addBlocksToDoc(server, markdownToSchema("Another editor"));
    const result = await finish(writeContentViaWebSocket("example.test", "ws", "concurrent", "session", markdownToSchema("Replacement")));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Concurrent edits/);
    expect(writes).toBe(1);
    expect(decodeYDocToHtml(server)).toContain("Another editor");
  });

  it("checks that an intentional clear actually arrived", async () => {
    server.getMap("root").set("children", new Y.Array());
    omitApply = true;
    const result = await finish(writeContentViaWebSocket("example.test", "ws", "clear", "session", []));
    expect(result).toMatchObject({ success: false, unconfirmed: true });
    expect(writes).toBe(1);
    expect(sockets.length).toBeGreaterThan(1);
    expect(decodeYDocToHtml(server)).toContain("Original");
  });

  it("does not replay a lost append when the next append succeeds", async () => {
    const append = (text: string) => finish(writeContentViaWebSocket("example.test", "ws", "lost", "session", markdownToSchema(text), { replace: false }));
    omitApply = true;
    expect(await append("Lost update")).toMatchObject({ success: false, unconfirmed: true });
    omitApply = false;
    expect(await append("New update")).toMatchObject({ success: true });
    expect(decodeYDocToHtml(server)).toContain("New update");
    expect(decodeYDocToHtml(server)).not.toContain("Lost update");
    expect(writes).toBe(2);
  });

  it("retries a stale replica after an append, returning the later server state with collaborator edits", async () => {
    const old = new Y.Doc();
    Y.applyUpdate(old, Y.encodeStateAsUpdate(server));
    const append = await finish(writeContentViaWebSocket("example.test", "ws", "replica", "session", markdownToSchema("Added"), { replace: false }));
    expect(append.success).toBe(true);
    addBlocksToDoc(server, markdownToSchema("Collaborator"));
    snapshots.push(old);
    const read = await finish(readContentViaWebSocket("example.test", "ws", "replica", "session"));
    expect(read.html).toContain("Added");
    expect(read.html).toContain("Collaborator");
    expect(writes).toBe(1);
    expect(sockets).toHaveLength(4);
  });

  it("detects regression after a delete-only update, even with the same state vector", async () => {
    const read = () => finish(readContentViaWebSocket("example.test", "ws", "deletes", "session"));
    const original = await read();
    expect(original.html).toContain("Original");
    server.getArray("rootChildren").delete(0, 1);
    const newer = await read();
    expect(newer.html).not.toContain("Original");
    expect(Y.encodeStateVector(original.doc!)).toEqual(Y.encodeStateVector(newer.doc!));
    snapshots.push(original.doc!);
    expect((await read()).html).toBe(newer.html);
    expect(sockets).toHaveLength(4);
  });

  it("fails closed on persistent regression without returning remembered text or switching to Gate", async () => {
    const old = new Y.Doc();
    Y.applyUpdate(old, Y.encodeStateAsUpdate(server));
    addBlocksToDoc(server, markdownToSchema("Change"));
    const read = () => finish(readContentViaWebSocket("example.test", "ws", "lag", "session"));
    expect((await read()).html).toContain("Change");
    server = old;
    const lag = await read();
    expect(lag).toMatchObject({ success: false, stale: true });
    expect(lag.html).toBeUndefined();
    expect(lag.doc).toBeUndefined();
    expect(sockets.length).toBeLessThanOrEqual(16);
    expect((await finish(readContentViaWebSocket("example.test", "other", "lag", "session"))).success).toBe(true);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect((await read()).success).toBe(true);
  });

  it("will not send an edit against a snapshot missing an already observed collaborator change", async () => {
    const old = new Y.Doc();
    Y.applyUpdate(old, Y.encodeStateAsUpdate(server));
    addBlocksToDoc(server, markdownToSchema("Colleague"));
    const fresh = await finish(readContentViaWebSocket("example.test", "ws", "race", "session"));
    expect(fresh.html).toContain("Colleague");
    server = old;
    const write = await finish(writeContentViaWebSocket("example.test", "ws", "race", "session", markdownToSchema("New text")));
    expect(write).toMatchObject({ success: false, error: expect.stringMatching(/older|stale/i) });
    expect(writes).toBe(0);
  });

  it("keeps the error when a stale connection is followed by a hash conflict and never sends either edit", async () => {
    const old = new Y.Doc();
    Y.applyUpdate(old, Y.encodeStateAsUpdate(server));
    const expectedContentHash = pageContentHash(decodeYDocToHtml(old));
    addBlocksToDoc(server, markdownToSchema("New collaborator text"));
    await finish(readContentViaWebSocket("example.test", "ws", "conflict", "session"));
    snapshots.push(old);
    const edit = await finish(writeContentViaWebSocket("example.test", "ws", "conflict", "session", markdownToSchema("Mine"), { expectedContentHash }));
    expect(edit.error).toContain("No update sent");
    expect(writes).toBe(0);
  });

  it("sends exactly one edit after a stale snapshot and a fresh retry", async () => {
    const old = new Y.Doc();
    Y.applyUpdate(old, Y.encodeStateAsUpdate(server));
    addBlocksToDoc(server, markdownToSchema("Another author"));
    await finish(readContentViaWebSocket("example.test", "ws", "retry-edit", "session"));
    snapshots.push(old);
    const edit = await finish(writeContentViaWebSocket("example.test", "ws", "retry-edit", "session", markdownToSchema("Append once"), { replace: false }));
    expect(edit.success).toBe(true);
    expect(writes).toBe(1);
    expect(decodeYDocToHtml(server)).toContain("Another author");
    expect(decodeYDocToHtml(server).match(/Append once/g)).toHaveLength(1);
  });

  it("blocks the Gate fallback after observing an older editor revision", async () => {
    const old = new Y.Doc();
    Y.applyUpdate(old, Y.encodeStateAsUpdate(server));
    addBlocksToDoc(server, markdownToSchema("Live contents"));
    const toolCall = vi.fn();
    const client = new FusebaseClient({
      host: "example.test", orgId: "org", cookie: "session",
      gateBridge: { hasGate: true, toolCall } as unknown as FusebaseClient["gateBridge"],
    });
    await finish(client.readPageDocument("ws", "no-gate"));
    server = old;
    await finish(expect(client.readPageDocument("ws", "no-gate")).rejects.toThrow(/older page revision/));
    expect(toolCall).not.toHaveBeenCalled();
  });

  it("rejects replicas with a partial or different deletion range at the same version", () => {
    const versions = new EditorVersions();
    const original = new Y.Doc();
    original.getText("text").insert(0, "abcdefg");
    const snapshot = Y.encodeStateAsUpdate(original);
    const replica = (start: number, length: number) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, snapshot);
      doc.getText("text").delete(start, length);
      return doc;
    };
    expect(versions.accept("page", replica(3, 2))).toBe(true);
    for (const doc of [replica(0, 1), replica(4, 2), replica(3, 1)]) {
      expect(versions.accept("page", doc)).toBe(false);
    }
    const latest = replica(3, 2);
    latest.getText("text").delete(0, 1);
    expect(versions.accept("page", latest)).toBe(true);
  });

  it("bounds tracking and accepts a merged deletion spanning observed ranges", () => {
    const versions = new EditorVersions(2, 10);
    const doc = new Y.Doc();
    const t = doc.getText("text");
    t.insert(0, "abcdefg");
    t.delete(1, 1);
    t.delete(2, 1);
    expect(versions.accept("first", doc)).toBe(true);
    t.delete(1, 1);
    expect(versions.accept("first", doc)).toBe(true);
    expect(versions.accept("first", new Y.Doc())).toBe(false);
    versions.accept("second", doc);
    versions.accept("third", doc);
    expect(versions.accept("first", new Y.Doc())).toBe(true);
    const small = new EditorVersions(2, 1);
    small.accept("large", doc);
    expect(small.accept("large", new Y.Doc())).toBe(true);
  });

  it("does not treat a short snapshot as a blank page on a read or a write", async () => {
    broken = true;
    const read = await finish(readContentViaWebSocket("example.test", "ws", "broken", "session"));
    const write = await finish(writeContentViaWebSocket("example.test", "ws", "broken", "session", markdownToSchema("After")));
    expect(read.success).toBe(false);
    expect(write.success).toBe(false);
    expect(writes).toBe(0);
  });
});
