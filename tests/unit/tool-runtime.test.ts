import { afterEach, expect, it, vi } from "vitest";
import { Client, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createFusebaseServer } from "../../src/server.js";
import { ToolRuntime, type ToolEvent } from "../../src/tool-runtime.js";
import { resolveHttpOptions, startHttpServer } from "../../src/http-server.js";
import { fakeClient, startServer } from "./helpers/server.js";

afterEach(() => vi.restoreAllMocks());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

it("enforces one budget across sessions, records only metadata and recovers on completion", async () => {
  const events: ToolEvent[] = [];
  const runtime = new ToolRuntime(1, event => events.push(event));
  const wait = deferred();
  const entered = deferred();
  const first = await startServer(fakeClient({ listWorkspaces: async () => {
    entered.resolve();
    await wait.promise;
    return [{ name: "private-name" }];
  } }), { runtime });
  const listWorkspaces = vi.fn(async () => { throw new Error("token=do-not-log"); });
  const second = await startServer(fakeClient({ listWorkspaces }), { runtime });
  try {
    const initial = first.callText("list_workspaces", { profile: "private-profile" });
    await entered.promise;
    expect(runtime.snapshot().active).toBe(1);
    const busy = await second.mcp.callTool({ name: "list_workspaces", arguments: {} });
    expect(busy).toMatchObject({ isError: true, _meta: { code: "SERVER_BUSY", started: false, retryable: true } });
    expect(listWorkspaces).not.toHaveBeenCalled();
    wait.resolve();
    expect((await initial).isError).toBe(false);
    const error = await second.callText("list_workspaces");
    expect(error.isError).toBe(true);
    expect(error.text).not.toContain("do-not-log");
    expect(runtime.snapshot()).toEqual({ active: 0, success: 1, error: 1, busy: 1, cancelled: 0, limit: 1 });
    expect(events.map(event => event.outcome)).toEqual(["busy", "success", "error"]);
    expect(new Set(events.map(event => event.callId)).size).toBe(3);
    expect(JSON.stringify(events)).not.toMatch(/do-not-log|private-name|private-profile/);
    for (const event of events) expect(Object.keys(event).sort()).toEqual(["callId", "durationMs", "event", "outcome", "time", "tool"]);
  } finally {
    wait.resolve();
    await Promise.all([first.close(), second.close()]);
  }
});

it("counts exceptions, leaves no occupied slots and tolerates a failed log sink", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const runtime = new ToolRuntime(1, () => { throw new Error("cannot log"); });
  const session = await startServer(undefined, { runtime, buildClient: () => { throw new Error("token=do-not-log"); } });
  try {
    const response = await session.callText("list_workspaces");
    expect(response.isError).toBe(true);
    expect(response.text).not.toContain("do-not-log");
    expect((await session.callText("search_tools", { query: "page" })).isError).toBe(false);
    expect(runtime.snapshot()).toMatchObject({ active: 0, error: 1, success: 1 });
  } finally { await session.close(); }
});

it.each(["sse", "streamable", "stateless", "modern"])("keeps a slow %s tool alive through idle expiry and graceful shutdown", async mode => {
  const entered = deferred();
  const wait = deferred();
  const runtime = new ToolRuntime();
  const client = fakeClient({ listWorkspaces: async () => {
    entered.resolve();
    await wait.promise;
    return [{ name: "private-workspace" }];
  } });
  const options = resolveHttpOptions([], { PORT: "0", MCP_MAX_SESSIONS: "1", MCP_SESSION_IDLE_MS: "100", MCP_STATELESS: String(mode === "stateless") });
  const handle = await startHttpServer(options, () => createFusebaseServer({ buildClient: () => client, runtime, stateless: options.stateless }).server, { version: "test", runtime });
  const base = `http://127.0.0.1:${handle.port}`;
  const mcp = new Client({ name: "drain-test", version: "1" }, { versionNegotiation: { mode: mode === "modern" ? "auto" : "legacy" } });
  try {
    expect((await fetch(base + "/ready")).status).toBe(200);
    await mcp.connect(mode === "sse" ? new SSEClientTransport(new URL(base + "/sse")) :
      new StreamableHTTPClientTransport(new URL(base + "/mcp")));
    if (mode === "modern") expect(mcp.getProtocolEra()).toBe("modern");
    const running = mcp.callTool({ name: "list_workspaces", arguments: {} });
    await entered.promise;
    await new Promise(resolve => setTimeout(resolve, 230));
    const metrics = await (await fetch(base + "/metrics")).text();
    expect(metrics).toContain("fusebase_mcp_active_tools 1");
    expect(metrics).toContain("fusebase_mcp_sessions_expired_total 0");
    expect(metrics).not.toContain("private-workspace");
    expect((await fetch(base + "/ready")).status).toBe(503);
    if (mode === "modern") expect(metrics).toContain('fusebase_mcp_sessions{transport="modern"} 1');
    if (mode === "stateless") {
      expect(metrics).toContain('fusebase_mcp_sessions{transport="stateless"} 1');
      expect((await fetch(base + "/mcp", { method: "POST", body: "{}" })).status).toBe(503);
    }
    const draining = handle.close();
    expect(handle.close()).toBe(draining);
    wait.resolve();
    expect((await running).isError).not.toBe(true);
    await draining;
    expect(runtime.snapshot().success).toBe(1);
  } finally {
    wait.resolve();
    await mcp.close();
    await handle.close();
  }
}, 15000);
