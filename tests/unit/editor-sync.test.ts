import { EventEmitter } from "node:events";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownToSchema } from "../../src/markdown-parser.js";
import { pageContentHash } from "../../src/content-hash.js";
import { decodeYDocToHtml } from "../../src/yjs-html-decoder.js";
import {
  addBlocksToDoc, editorSyncFrame, readContentViaWebSocket, writeContentViaWebSocket,
} from "../../src/yjs-ws-writer.js";

let server: Y.Doc;
let writes: number;
let broken: boolean;
let omitApply: boolean;
let afterWrite: (() => void) | undefined;
const sockets: URL[] = [];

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
        this.emit("open");
        this.emit("message", Buffer.from([0x11]), true);
        this.emit("message", syncFrame(0, Y.encodeStateVector(server)), true);
        const message = broken ? Buffer.from([0, 1, 4, 0, 0]) : syncFrame(1, Y.encodeStateAsUpdateV2(server));
        this.emit("message", message, true);
        this.emit("message", message, true); // duplicate snapshot
      });
    }
    send(data: Buffer, callback?: () => void) {
      if (data[0] === 0 && data[1] === 2) {
        writes++;
        if (!omitApply) Y.applyUpdate(server, editorSyncFrame(data).payload);
        afterWrite?.();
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
  afterWrite = undefined;
  sockets.length = 0;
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

  it("does not treat a short snapshot as a blank page on a read or a write", async () => {
    broken = true;
    const read = await finish(readContentViaWebSocket("example.test", "ws", "broken", "session"));
    const write = await finish(writeContentViaWebSocket("example.test", "ws", "broken", "session", markdownToSchema("After")));
    expect(read.success).toBe(false);
    expect(write.success).toBe(false);
    expect(writes).toBe(0);
  });
});
