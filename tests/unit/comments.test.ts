/**
 * get_comment_threads returns each thread's comments with their text. The threadsInfo endpoint
 * only has counts, so its description ("nested comments") wasn't true, and a test couldn't
 * prove a posted comment was stored.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { deltaToPlainText } from "../../src/client.js";
import { fakeClient, startServer } from "./helpers/server.js";

describe("deltaToPlainText", () => {
  it("joins text inserts from a Delta JSON string and drops the trailing newline", () => {
    expect(deltaToPlainText('[{"insert":"Hello "},{"insert":"world","attributes":{"bold":true}},{"insert":"\\n"}]')).toBe("Hello world");
  });
  it("skips non-text inserts and accepts { ops }", () => {
    expect(deltaToPlainText({ ops: [{ insert: "a" }, { insert: { image: "x.png" } }, { insert: "b\n" }] })).toBe("ab");
  });
  it("returns non-JSON strings unchanged", () => {
    expect(deltaToPlainText("plain")).toBe("plain");
  });
});

describe("get_comment_threads", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it("includes each thread's comments as plain text", async () => {
    const s = await startServer(
      fakeClient({
        getCommentThreads: async () => [{ thread: { globalId: "t1", noteGlobalId: "p1", resolved: false }, comments: 2, unreadComments: 0 }],
        getThreadComments: async (_ws: string, threadId: string) => [
          { id: "c1", threadId, replyTo: null, text: "First comment" },
          { id: "c2", threadId, replyTo: "c1", text: "A reply" },
        ],
      }),
      { tier: "all" },
    );
    close = s.close;
    const { isError, text } = await s.callText("get_comment_threads", { workspaceId: "w1", pageId: "p1" });
    expect(isError).toBe(false);
    const [entry] = JSON.parse(text);
    expect(entry.comments).toBe(2);
    expect(entry.commentList.map((c: { text: string }) => c.text)).toEqual(["First comment", "A reply"]);
    expect(entry.commentList[1].replyTo).toBe("c1");
  });

  it("pages summaries and fetches only requested thread bodies, four at a time", async () => {
    let active = 0, peak = 0;
    const fetchThread = vi.fn(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return [];
    });
    const threads = Array.from({ length: 12 }, (_, i) => ({ threadId: String(i) }));
    const s = await startServer(fakeClient({ getCommentThreads: async () => threads, getThreadComments: fetchThread }), { tier: "all" });
    close = s.close;
    const name = "get_comment_threads";
    const args = { workspaceId: "w", pageId: "p", offset: 1, limit: 8 };
    const summary = await s.mcp.callTool({ name, arguments: { ...args, includeComments: false } });
    expect(summary.structuredContent).toEqual({ threads: threads.slice(1, 9), total: 12, nextOffset: 9 });
    expect(fetchThread).not.toHaveBeenCalled();
    const bodies = await s.callText(name, args);
    expect(bodies.isError).toBe(false);
    expect(JSON.parse(bodies.text)[0]).toEqual({ threadId: "1", commentList: [] });
    expect(fetchThread).toHaveBeenCalledTimes(8);
    expect(peak).toBe(4);
  });

  it("reports an invalid thread response instead of a successful empty list", async () => {
    const s = await startServer(fakeClient({ getCommentThreads: async () => ({}) }), { tier: "all" });
    close = s.close;
    const result = await s.callText("get_comment_threads", { workspaceId: "w", pageId: "p" });
    expect(result.isError).toBe(true);
  });

  it("handles mixed timestamps, strict boundaries, sparse categories and text filters", async () => {
    const feed = {
      comments: [{ created: 1700000001, name: "Agent" }, { time: 1700000000000, name: "Agent" }, { name: "Agent" }],
      mentions: [{ updatedAt: "2024-01-01T00:00:00Z", name: "agent" }, { time: "1700000010", name: "Other" }],
      users: { a: 1 },
    };
    const s = await startServer(fakeClient({ getActivityStream: async () => feed }), { tier: "all" });
    close = s.close;
    const result = await s.callText("fusebase_poll_mentions", { workspaceId: "w", since: 1700000000000, filterText: "AGENT" });
    expect(JSON.parse(result.text)).toEqual({ comments: [feed.comments[0]], mentions: [feed.mentions[0]], notes: [], users: feed.users });
    expect(feed.comments).toHaveLength(3);
  });
});
