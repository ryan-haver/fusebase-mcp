import { it, expect, vi } from "vitest";
import { z } from "zod";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ProtocolError } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createFusebaseServer, type ServerDeps } from "../../src/server.js";
import { startHttpServer } from "../../src/http-server.js";
import { policyFromEnvironment } from "../../src/settings.js";
import { requestSignal, waitForRequest } from "../../src/request-context.js";
import { ToolRuntime } from "../../src/tool-runtime.js";
import { pageContentHash } from "../../src/content-hash.js";
import { fakeClient } from "./helpers/server.js";
import { modernHttp } from "./helpers/modern-http.js";

const id = "io.modelcontextprotocol/events";
const page = { name: "fusebase.page.changed", arguments: { workspaceId: "workspace", pageId: "page-123" } };
const schema = { name: "fusebase.schema.changed", arguments: { dashboardId: "dashboard", viewId: "view" } };
const doc = { text: "private document body", format: "html" };

async function http(options: Partial<ServerDeps>) {
  const handle = await startHttpServer({
    host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1"], allowedOrigins: [], maxSessions: 6,
  }, () => createFusebaseServer({
    buildClient: () => fakeClient(), stateless: true, events: true, ...options,
  }).server, { version: "test", runtime: options.runtime });
  const base = `http://127.0.0.1:${handle.port}`;
  return { call: modernHttp(base), close: handle.close, base };
}

it("advertises static typed polls and detects a changed page across independent POSTs", async () => {
  const audit = vi.fn();
  const runtime = new ToolRuntime(1, audit);
  const readPageDocument = vi.fn().mockResolvedValue(doc);
  const { call, close, base } = await http({ runtime, readOnly: true, buildClient: () => fakeClient({ readPageDocument }) });
  try {
    const discovery = await call("server/discover", {});
    expect(discovery.result.capabilities).toMatchObject({ extensions: { [id]: { listChanged: false } } });
    const inventory = await call("events/list", {});
    expect(inventory.result.events).toMatchObject([page, schema].map(({ name }) => ({
      name, delivery: ["poll"], inputSchema: { type: "object" }, payloadSchema: { type: "object" },
    })));
    expect(readPageDocument).not.toHaveBeenCalled();
    const first = (await call("events/poll", { ...page, cursor: null })).result;
    expect(first).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30_000, cursor: expect.any(String) });
    const quiet = (await call("events/poll", { ...page, cursor: first.cursor })).result;
    expect(quiet).toMatchObject({ truncated: false, events: [] });
    readPageDocument.mockResolvedValue({ ...doc, text: "new private text" });
    const args = { ...page, maxEvents: 1, cursor: quiet.cursor };
    const change = (await call("events/poll", args)).result;
    const occurrence = {
      name: page.name, eventId: expect.any(String), timestamp: expect.any(String),
      data: { ...page.arguments, uri: "fusebase://workspaces/workspace/pages/page-123",
        contentVersion: "v2", contentHash: pageContentHash("new private text") },
    };
    expect(change.events).toEqual([occurrence]);
    expect(JSON.stringify(change)).not.toContain("private");
    const repeat = (await call("events/poll", args)).result;
    expect(repeat.events).toMatchObject([{ eventId: (change.events as { eventId: string }[])[0].eventId }]);
    expect((await call("events/poll", { ...page, cursor: change.cursor })).result.events).toEqual([]);
    expect(runtime.snapshot("event_poll")).toMatchObject({ active: 0, success: 5 });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: "event_poll", tool: page.name, outcome: "success" }));
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/private|page-123|workspace/);
    expect(await (await fetch(base + "/metrics")).text()).toContain('fusebase_mcp_event_polls_total{outcome="success"} 5');
  } finally { await close(); }
});

it("compares Markdown revisions and schema hashes, signaling stale, invalid or cross-target cursors", async () => {
  const markdownNote = vi.fn().mockResolvedValue({ markdown: "source text", revision: 1 });
  const getViewSchema = vi.fn().mockResolvedValue({ schemaHash: "a".repeat(64) });
  const { call, close } = await http({ buildClient: () => fakeClient({ markdownNote, getViewSchema }) });
  const native = { ...page, arguments: { ...page.arguments, contentVersion: "markdown_v3" } };
  const poll = async (params: Record<string, unknown>) => (await call("events/poll", params)).result;
  try {
    const { cursor } = await poll(native);
    markdownNote.mockResolvedValue({ markdown: "source text", revision: 2 });
    const next = await poll({ ...native, cursor });
    expect(next.events).toMatchObject([{ data: { revision: 2, uri: "fusebase://workspaces/workspace/pages/page-123/markdown-v3" } }]);
    expect(markdownNote).toHaveBeenCalledWith("workspace", { action: "read", pageId: "page-123" });
    const reset = await poll({ ...schema, cursor });
    expect(reset).toMatchObject({ events: [], truncated: true });
    getViewSchema.mockResolvedValue({ schemaHash: "b".repeat(64) });
    expect((await poll({ ...schema, cursor: reset.cursor })).events).toMatchObject([
      { name: schema.name, data: { schemaHash: "b".repeat(64), uri: "fusebase://dashboards/dashboard/views/view/schema" } },
    ]);
    expect(getViewSchema).toHaveBeenCalledWith("dashboard", "view");
    expect(await poll({ ...native, cursor, maxAgeMs: 0 })).toMatchObject({ events: [], truncated: true });
    expect(await poll({ ...native, cursor: "invalid" })).toMatchObject({ events: [], truncated: true });
  } finally { await close(); }
});

it("validates event names and arguments before a read and uses the shared concurrency limit", async () => {
  const runtime = new ToolRuntime(1);
  let finish!: (value: typeof doc) => void;
  const pending = new Promise<typeof doc>(resolve => { finish = resolve; });
  const readPageDocument = vi.fn().mockReturnValueOnce(pending).mockRejectedValue(new ProtocolError(-32024, "private upstream details"));
  const { call, close } = await http({ runtime, buildClient: () => fakeClient({ readPageDocument }) });
  try {
    const malformed = await call.raw("events/poll", page, { "Mcp-Name": "other" });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: { code: -32020 } });
    expect((await call("events/poll", { name: "unknown" })).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    for (const params of [{ name: page.name }, { ...page, maxEvents: 0 }, { ...page, arguments: { ...page.arguments, profile: "other" } },
      { ...page, arguments: { ...page.arguments, pageId: ".." } }]) {
      expect((await call("events/poll", params)).error?.code).toBe(-32602);
    }
    expect(readPageDocument).not.toHaveBeenCalled();
    const first = call("events/poll", page);
    await vi.waitFor(() => expect(runtime.atCapacity()).toBe(true));
    expect((await call("events/poll", page)).error).toMatchObject({ code: -32025, data: { limit: "concurrentOperations", max: 1 } });
    finish(doc);
    expect((await first).result.events).toEqual([]);
    const failure = await call("events/poll", page);
    expect(failure.error?.code).toBe(-32603);
    expect(JSON.stringify(failure)).not.toContain("private");
    expect(runtime.snapshot("event_poll")).toMatchObject({ success: 1, busy: 1, error: 1 });
  } finally { finish(doc); await close(); }
});

it("requires explicit activation and excludes filtered clients from both discovery and reads", async () => {
  expect(policyFromEnvironment({}).events).toBe(false);
  expect(policyFromEnvironment({ FUSEBASE_MCP_EVENTS: "true" }).events).toBe(true);
  for (const options of [{ events: false }, { starter: true }, { allowTools: ["get_page_content"] }, { denyTools: ["get_page_content"] }]) {
    const { call, close } = await http(options);
    try {
      expect(JSON.stringify((await call("server/discover", {})).result)).not.toContain(id);
      expect((await call("events/list", {})).error?.code).toBe(-32601);
      expect((await call("events/poll", page)).error?.code).toBe(-32601);
    } finally { await close(); }
  }
});

it("reports profile changes and cancels pending event reads over MCP 2026 stdio", async () => {
  const runtime = new ToolRuntime();
  let signal: AbortSignal | undefined;
  const readPageDocument = vi.fn().mockResolvedValueOnce(doc)
    .mockResolvedValueOnce({ ...doc, text: "other" })
    .mockImplementation(async () => { signal = requestSignal(); await waitForRequest(5000); return doc; });
  const { server } = createFusebaseServer({ runtime, events: true, buildClient: () => fakeClient({ readPageDocument }) });
  const client = new Client({ name: "events", version: "1" }, { versionNegotiation: { mode: "auto" } });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const connection = serveStdio(() => server, { transport: remote });
  const poll = (cursor?: string, signal?: AbortSignal) => client.request({ method: "events/poll", params: { ...page, cursor } },
    z.object({ cursor: z.string(), truncated: z.boolean(), events: z.array(z.unknown()) }), { signal });
  try {
    await client.connect(local);
    const first = await poll();
    await client.callTool({ name: "switch_active_profile", arguments: { profile: "alternate" } });
    expect(await poll(first.cursor)).toMatchObject({ events: [], truncated: true });
    const controller = new AbortController();
    const read = poll(undefined, controller.signal);
    await vi.waitFor(() => expect(signal).toBeDefined());
    controller.abort();
    await expect(read).rejects.toBeDefined();
    await vi.waitFor(() => expect(runtime.snapshot("event_poll").cancelled).toBe(1));
    expect(signal?.aborted).toBe(true);
  } finally { await client.close(); await connection.close(); }
});
