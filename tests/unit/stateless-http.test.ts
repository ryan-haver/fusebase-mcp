import { afterEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createFusebaseServer } from "../../src/server.js";
import { serverSettings } from "../../src/settings.js";
import { ToolRuntime } from "../../src/tool-runtime.js";
import { startHttpServer, type HttpServerHandle } from "../../src/http-server.js";

const token = "a-local-test-of-the-stateless-transport";
const auth = { Authorization: "Bearer " + token };
const headers = { ...auth, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const handles: HttpServerHandle[] = [];

async function replica(env: NodeJS.ProcessEnv = {}) {
  const { http, policy } = serverSettings({ transport: "http", port: "0" }, {
    MCP_AUTH_TOKEN: token, MCP_STATELESS: "true", ...env,
  });
  const runtime = new ToolRuntime(4);
  const buildClient = vi.fn(() => { throw new Error("Unexpected upstream call"); });
  const handle = await startHttpServer(http!, () => createFusebaseServer({ ...policy, buildClient, runtime }).server, {
    version: "test", runtime,
  });
  handles.push(handle);
  return { base: "http://127.0.0.1:" + handle.port, buildClient, runtime };
}

afterEach(async () => { await Promise.all(handles.splice(0).map(h => h.close())); });

describe("stateless Streamable HTTP", () => {
  it.each(["legacy", "auto"] as const)("routes %s SDK requests round-robin with no session identifier or mutable policy", async mode => {
    const servers = [await replica(), await replica()];
    const mcp = new Client({ name: "balanced-client", version: "1" }, { versionNegotiation: { mode } });
    const routes: number[] = [];
    const methods: string[] = [];
    const transport = new StreamableHTTPClientTransport(new URL(servers[0].base + "/mcp"), {
      requestInit: { headers: auth },
      fetch: async (_url, init) => {
        // The legacy SDK can additionally try a GET for server notifications.
        if (init?.method === "GET") return fetch(servers[0].base + "/mcp", init);
        methods.push(JSON.parse(String(init?.body)).method);
        const next = routes.length % 2;
        routes.push(next);
        expect(new Headers(init?.headers).has("mcp-session-id")).toBe(false);
        const result = await fetch(servers[next].base + "/mcp", init);
        expect(result.headers.has("mcp-session-id")).toBe(false);
        return result;
      },
    });
    try {
      await mcp.connect(transport);
      expect(mcp.getNegotiatedProtocolVersion()).toBe(mode === "auto" ? "2026-07-28" : "2025-11-25");
      expect(transport.sessionId).toBeUndefined();
      expect(mcp.getInstructions()).not.toContain("set_tool_tier");
      const tools = (await mcp.listTools()).tools.map(t => t.name);
      expect(tools).toContain("search_tools");
      for (const name of ["set_tool_tier", "refresh_auth", "list_dashboards", "switch_active_profile"]) {
        expect(tools).not.toContain(name);
      }
      for (const name of ["get_page_content", "search_pages"]) {
        const search = await mcp.callTool({ name: "search_tools", arguments: { name } });
        expect(search.structuredContent).toMatchObject({ results: [{ name, active: true }] });
      }
      const status = await mcp.readResource({ uri: "fusebase://status" });
      const first = status.contents[0];
      if (!("text" in first)) throw new Error("Expected a text status resource");
      expect(JSON.parse(first.text)).toMatchObject({
        mcp: { protocolVersion: mcp.getNegotiatedProtocolVersion() },
        stateless: true, profileLocked: true, remote: true, canChangeTier: false, activeTools: tools.length,
      });
      expect(methods).toEqual([
        ...(mode === "auto" ? ["server/discover"] : ["initialize", "notifications/initialized"]),
        "tools/list", "tools/call", "tools/call", "resources/read",
      ]);
      expect(routes).toEqual(mode === "auto" ? [0, 1, 0, 1, 0] : [0, 1, 0, 1, 0, 1]);
      for (const server of servers) {
        expect(server.buildClient).not.toHaveBeenCalled();
        expect(server.runtime.snapshot()).toMatchObject({ success: 1, active: 0 });
      }
    } finally { await mcp.close(); }
  });

  it("handles independent requests with identical IDs and releases capacity after errors", async () => {
    const { base } = await replica({ FUSEBASE_TOOL_ALLOWLIST: "search_tools,list_dashboards" });
    const post = (body: string) => fetch(base + "/mcp", { method: "POST", headers, body });
    expect((await post("invalid")).status).toBe(400);
    expect((await post("[]")).status).toBe(400);
    const calls = ["search_tools", "list_dashboards"].map(name => JSON.stringify({
      id: 1, jsonrpc: "2.0", method: "tools/call", params: { name: "search_tools", arguments: { name } },
    }));
    const responses = await Promise.all(calls.map(post));
    for (const [index, response] of responses.entries()) {
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toMatchObject({
        id: 1, result: { structuredContent: { results: [{ name: JSON.parse(calls[index]).params.arguments.name }] } },
      });
    }
    const metrics = await fetch(base + "/metrics", { headers: auth });
    expect(await metrics.text()).toContain('fusebase_mcp_sessions{transport="stateless"} 0');
    expect((await fetch(base + "/ready", { headers: auth })).status).toBe(200);
  });

  it("supports only authenticated POST RPCs on /mcp and identifies stale sessions", async () => {
    const { base } = await replica();
    expect((await fetch(base + "/mcp", { method: "POST" })).status).toBe(401);
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(base + "/mcp", { method, headers });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
    expect((await fetch(base + "/sse", { headers })).status).toBe(404);
    expect((await fetch(base + "/message", { method: "POST", headers })).status).toBe(404);
    const stale = await fetch(base + "/mcp", { method: "POST", headers: { ...headers, "mcp-session-id": "gone" } });
    expect(stale.status).toBe(404);
  });
});
