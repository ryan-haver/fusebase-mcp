import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRuntime } from "../../src/tool-runtime.js";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { fakeClient, startServer } from "./helpers/server.js";
import { waitForRequest } from "../../src/request-context.js";

afterEach(() => vi.unstubAllGlobals());

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

describe("MCP request lifecycle", () => {
  it("reports incremental progress only when requested, with no argument or result content", async () => {
    const session = await startServer(fakeClient({ listWorkspaces: async () => [{ title: "sensitive result" }] }));
    const events: Array<{ progress: number; message?: string }> = [];
    try {
      await session.mcp.callTool({ name: "list_workspaces", arguments: { profile: "private" } },
        { onprogress: event => events.push(event) });
      expect(events.map(event => event.progress)).toEqual([0, 1]);
      expect(JSON.stringify(events)).not.toMatch(/sensitive|private/);
    } finally { await session.close(); }
  });

  it("propagates a cancellation to an in-flight web request and immediately releases its slot", async () => {
    const entered = latch(), stopped = latch();
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        stopped.resolve();
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
      entered.resolve();
    }));
    vi.stubGlobal("fetch", fetch);
    const web = new FusebaseClient({ host: "cancel.example.invalid", orgId: "org", cookie: "session", autoRefresh: false });
    const runtime = new ToolRuntime(1);
    const session = await startServer(web, { runtime, tier: "all" });
    try {
      const operation = new AbortController();
      const call = session.mcp.callTool({ name: "get_org_usage", arguments: {} }, { signal: operation.signal });
      await entered.promise;
      operation.abort();
      await expect(call).rejects.toBeDefined();
      await stopped.promise;
      await vi.waitFor(() => expect(runtime.snapshot()).toMatchObject({ cancelled: 1, active: 0 }));
      expect(fetch).toHaveBeenCalledOnce();
      expect((await session.callText("search_tools", { name: "get_org_usage" })).isError).toBe(false);
    } finally { await session.close(); }
  }, 5000);

  it("does not start the next step after cancellation while waiting", async () => {
    const entered = latch();
    let finished = false;
    const runtime = new ToolRuntime(1);
    const session = await startServer(fakeClient({ listWorkspaces: async () => {
      entered.resolve();
      await waitForRequest(60000);
      finished = true;
      return [];
    } }), { runtime });
    try {
      const op = new AbortController();
      const call = session.mcp.callTool({ name: "list_workspaces", arguments: {} }, { signal: op.signal });
      await entered.promise;
      op.abort();
      await expect(call).rejects.toBeDefined();
      await vi.waitFor(() => expect(runtime.snapshot()).toMatchObject({ active: 0, cancelled: 1 }));
      expect(finished).toBe(false);
    } finally { await session.close(); }
  }, 5000);

  it("cancels the gateway read backoff without a second send", async () => {
    const dropped = latch();
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const { id, method } = JSON.parse(String(init.body));
      if (method === "server/discover") return new Response("Initialize first", { status: 400 });
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      calls.push(method);
      if (method === "notifications/cancelled") return new Response(null, { status: 202 });
      dropped.resolve();
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    }));
    const gateBridge = new FusebaseGateBridge({ gateToken: "test", useEnvironment: false });
    const web = new FusebaseClient({ host: "unit.invalid", orgId: "org", gateBridge, autoRefresh: false });
    const runtime = new ToolRuntime();
    const session = await startServer(web, { runtime, tier: "all" });
    try {
      const op = new AbortController();
      const call = session.mcp.callTool({ name: "fusebase_token_permission_catalog", arguments: {} }, { signal: op.signal });
      await dropped.promise;
      op.abort();
      await expect(call).rejects.toBeDefined();
      await vi.waitFor(() => expect(runtime.snapshot()).toMatchObject({ cancelled: 1, active: 0 }));
      expect(calls.filter(method => method !== "notifications/cancelled")).toEqual(["tools/call"]);
    } finally { await session.close(); }
  }, 5000);

  it("lets an uncancelled peer complete the same Gate handshake without sending the cancelled operation", async () => {
    const begin = latch(), release = latch();
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init.body));
      calls.push(params?.name ?? method);
      if (method === "server/discover") return new Response("Initialize first", { status: 400 });
      if (method === "initialize") {
        begin.resolve();
        await release.promise;
        expect(init.signal?.aborted).toBe(false);
        return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      const structuredContent = params.name === "whoami" ? { auth: { org: { id: "org" } } } : { workspaces: [] };
      return Response.json({ jsonrpc: "2.0", id, result: { structuredContent } });
    }));
    const gate = new FusebaseGateBridge({ gateToken: "sample", useEnvironment: false });
    const web = new FusebaseClient({ host: "gate.example.invalid", orgId: "org", gateBridge: gate, autoRefresh: false });
    const runtime = new ToolRuntime();
    const session = await startServer(web, { runtime });
    try {
      const op = new AbortController();
      const first = session.mcp.callTool({ name: "list_workspaces", arguments: {} }, { signal: op.signal });
      await begin.promise;
      const peer = session.callText("list_workspaces");
      await vi.waitFor(() => expect(runtime.snapshot().active).toBe(2));
      op.abort();
      await expect(first).rejects.toBeDefined();
      await new Promise<void>(resolve => setImmediate(resolve));
      release.resolve();
      expect((await peer).isError).toBe(false);
      expect(calls).toEqual(["server/discover", "initialize", "notifications/initialized", "whoami", "tool_call"]);
      expect(runtime.snapshot()).toMatchObject({ cancelled: 1, success: 1, active: 0 });
    } finally { release.resolve(); await session.close(); }
  }, 5000);
});
