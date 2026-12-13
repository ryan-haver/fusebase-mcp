/**
 * Tests that need the real server process (built dist/index.js). They run hermetically:
 * FUSEBASE_NO_DOTENV=1 and no tokens, so nothing reaches FuseBase.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import { spawn, type ChildProcess } from "child_process";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENTRY = path.join(ROOT, "dist", "index.js");

/** Environment with every credential variable removed. */
function hermeticEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(FUSEBASE_|GATE_MCP_|DASHBOARDS_MCP_|MCP_|PORT$)/.test(k)) env[k] = v;
  }
  return { ...env, FUSEBASE_DATA_DIR: path.join(os.tmpdir(), "fusebase-process-" + process.pid), FUSEBASE_NO_DOTENV: "1", FUSEBASE_PROFILE: "unit-test-no-such-profile", ...extra };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** Wait for the server to answer; a busy machine can take several seconds to start it. */
async function waitForHealth(port: number, host = "127.0.0.1", timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://${host}:${port}/health`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`HTTP server did not start within ${timeoutMs} ms`);
}

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
});

async function startSse(): Promise<number> {
  const port = await freePort();
  const child = spawn(process.execPath, [ENTRY, "--transport", "sse", "--port", String(port)], { env: hermeticEnv(), stdio: "ignore" });
  children.push(child);
  await waitForHealth(port);
  return port;
}

describe("HTTP transport security (SEC-1)", () => {
  it("answers a foreign Origin with 403 and no wildcard CORS header", async () => {
    const port = await startSse();
    const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  // Binds 127.0.0.1 by default, so it is not reachable from the LAN.
  const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  it.skipIf(!lanIp)("is not reachable on a non-loopback interface by default", async () => {
    const port = await startSse();
    const reachable = await fetch(`http://${lanIp}:${port}/health`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
    expect(reachable).toBe(false);
  });

  it("refuses to start on 0.0.0.0 without MCP_AUTH_TOKEN", async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [ENTRY, "--transport", "http", "--host", "0.0.0.0", "--port", String(port)], { env: hermeticEnv(), stdio: ["ignore", "ignore", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr += d.toString()));
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/Refusing to listen/);
  });

  it("requires the bearer token when MCP_AUTH_TOKEN is set", async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [ENTRY, "--transport", "http", "--port", String(port)], {
      env: hermeticEnv({ MCP_AUTH_TOKEN: "unit-test-token-0123456789abcdef" }), stdio: "ignore",
    });
    children.push(child);
    await waitForHealth(port);
    expect((await fetch(`http://127.0.0.1:${port}/sse`)).status).toBe(401);
  });
});

describe("configuration errors (COR-10)", () => {
  // COR-10 regression: getClient() used to call process.exit(1), killing the server.
  it("returns an error result instead of exiting when FUSEBASE_HOST is missing", async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: hermeticEnv(), stderr: "ignore" });
    const client = new Client({ name: "unit", version: "0" }, { capabilities: {} });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "list_workspaces", arguments: {} });
      expect(res.isError).toBe(true);
      // The server must still be alive afterwards.
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    } finally {
      await client.close().catch(() => {});
    }
  });
});

// Run a real client and compiled server against two loopback RPC endpoints. Checks both
// sides of the bridge, including SDK output validation, without a FuseBase account.
it.each(["gate", "dashboards"])("runs onboarding with modern %s and a legacy peer over real transports", async modern => {
  const orgId = "training";
  const workspaceId = "space";
  const note = { workspaceId, globalId: "p", title: "Onboarding", contentVersion: "v2", md: "# 👋 Welcome" };
  const view = { global_id: "v", name: "Default", default_view: true };
  const table = { global_id: "t", name: "Orders", views: [view] };
  const calls: Array<{ target: string; op: string; args: Record<string, unknown> }> = [];
  const failures: unknown[] = [];
  const discovery: string[] = [];
  const initialized: string[] = [];

  const upstream = createServer(async (req, res) => {
    try {
      const target = req.url?.slice(1);
      if (target !== "gate" && target !== "dashboards") throw new Error("Unknown target");
      const gate = target === "gate";
      const version = modern === target ? "2026-07-28" : gate ? "2025-11-25" : "2025-06-18";
      expect(req.headers.authorization).toBe("Bearer fixture-" + target);
      let body = "";
      for await (const part of req) body += part;
      const { method, id, params } = JSON.parse(body);
      const reply = (payload: Record<string, unknown>) => {
        const result = target === modern ? {
          resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: target, version: "2" } }, ...payload,
        } : payload;
        const encoded = JSON.stringify({ jsonrpc: "2.0", id, result });
        if (gate) res.writeHead(200, { "content-type": "application/json", ...(modern !== target && { "mcp-session-id": "fixture" }) }).end(encoded);
        else res.writeHead(200, { "content-type": "text/event-stream" }).end("event: message\r\ndata: " + encoded + "\r\n\r\n");
      };
      if (method === "server/discover" || target === modern) {
        expect(req.headers["mcp-method"]).toBe(method);
        expect(req.headers["mcp-protocol-version"]).toBe("2026-07-28");
        expect(req.headers["mcp-session-id"]).toBeUndefined();
        expect(params._meta).toMatchObject({
          "io.modelcontextprotocol/clientInfo": { name: "fusebase-mcp-bridge" },
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        });
        if (method === "server/discover") {
          discovery.push(target);
          if (target !== modern) { res.writeHead(400).end("Initialize first"); return; }
          return reply({ supportedVersions: [version], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
        }
        expect(req.headers["mcp-name"]).toBe(params.name);
      } else {
        expect(req.headers["mcp-method"]).toBeUndefined();
        expect(req.headers["mcp-name"]).toBeUndefined();
        if (method === "initialize") {
          initialized.push(target);
          return reply({ protocolVersion: version });
        }
        expect(req.headers["mcp-protocol-version"]).toBe(version);
        expect(req.headers["mcp-session-id"]).toBe(gate ? "fixture" : undefined);
        if (method === "notifications/initialized") { res.writeHead(202).end(); return; }
      }
      expect(method).toBe("tools/call");
      const { opId, args } = params.arguments;
      const op = params.name === "tool_call" ? opId : params.name;
      calls.push({ target, op, args });
      const ok = (data: unknown) => {
        const payload = { ok: true, data };
        reply(gate ? { structuredContent: payload } : { content: [{ type: "text", text: JSON.stringify(payload) }] });
      };
      if (op === "whoami") return ok({ auth: { org: { id: orgId } } });
      if (gate) {
        expect(args.orgId).toBe(orgId);
        if (op === "listWorkspaces") return ok({ workspaces: [{ id: workspaceId, orgId, title: "QA" }] });
        expect(args.workspaceId).toBe(workspaceId);
        if (op === "searchWorkspaceNotes") return ok({ notes: [note] });
        if (op === "getWorkspaceNote") return ok({ note });
        if (op === "appendWorkspaceNoteContent") {
          expect(args.body).toEqual({ format: "html", content: "<p><strong>Ready</strong></p>" });
          note.md += "\n\n**Ready**";
          return ok({ note });
        }
      } else {
        if (op === "getDashboards") {
          expect(args).toMatchObject({ scope_id: orgId, scope_type: "org", compact: true });
          return ok({ success: true, data: [table], total: 1, page: 1 });
        }
        expect(args).toMatchObject({ dashboardId: "t", viewId: "v" });
        if (op === "getDashboardView") return ok({ success: true, data: { ...view, schema: { items: [{ key: "k", name: "Total" }] } } });
        if (op === "getDashboardViewData") return ok({
          meta: { page: 1, limit: 10, total: 1, total_pages: 1 }, data: [{ root_index_value: "row", k: 20 }],
        });
      }
      throw new Error("Unexpected operation " + op);
    } catch (error) {
      failures.push(error);
      res.writeHead(500).end();
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const base = "http://127.0.0.1:" + (upstream.address() as net.AddressInfo).port;
  const env = hermeticEnv({
    FUSEBASE_PROFILE: "default", FUSEBASE_GATE_TOKEN: "fixture-gate", FUSEBASE_DASHBOARDS_TOKEN: "fixture-dashboards",
    GATE_MCP_URL: base + "/gate", DASHBOARDS_MCP_URL: base + "/dashboards",
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, stderr: "ignore" });
  const client = new Client({ name: "onboarding", version: "1" }, { versionNegotiation: { mode: "auto" } });
  const call = async (name: string, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(failures).toEqual([]);
    expect(result.isError, name + " " + JSON.stringify(result.content)).toBeFalsy();
    return result;
  };
  try {
    await client.connect(transport);
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    const changed: string[] = [];
    client.setNotificationHandler("notifications/tools/list_changed", event => { changed.push(event.method); });
    const subscription = await client.listen({ toolsListChanged: true });
    expect(subscription.honoredFilter.toolsListChanged).toBe(true);
    await client.listTools();
    const health = (await call("check_session_health")).structuredContent;
    expect(health).toMatchObject({
      status: "HEALTHY", authMode: "DIRECT_TOKEN",
      routes: {
        gate: { protocolVersion: modern === "gate" ? "2026-07-28" : "2025-11-25" },
        dashboards: { protocolVersion: modern === "dashboards" ? "2026-07-28" : "2025-06-18" },
      },
    });
    expect((await call("list_workspaces")).structuredContent).toMatchObject({ workspaces: [{ workspaceId, orgId }] });
    expect((await call("search_pages", { workspaceId, query: "Onboarding" })).structuredContent).toMatchObject({ pages: [{ id: "p" }] });
    const page = { workspaceId, pageId: "p", format: "markdown" };
    const first = await call("get_page_content", { ...page, maxLength: 3 });
    expect(first.content).toMatchObject([{ type: "text", text: "# 👋" }, { type: "text" }]);
    const { nextOffset, contentHash } = z.object({ nextOffset: z.number(), contentHash: z.string() }).parse(first.structuredContent);
    const rest = { ...page, offset: nextOffset, contentHash };
    expect((await call("get_page_content", rest)).content).toMatchObject([{ text: " Welcome" }, { type: "text" }]);
    await call("append_page_content", { workspaceId, pageId: "p", markdown: "**Ready**" });
    expect((await client.callTool({ name: "get_page_content", arguments: rest })).isError).toBe(true);
    expect((await call("get_page_content", page)).content).toMatchObject([{ text: "# 👋 Welcome\n\n**Ready**" }]);
    await call("set_tool_tier", { tier: "focused", tools: ["list_dashboards", "get_database_rows"] });
    expect((await client.listTools()).tools.map(tool => tool.name)).toContain("get_database_rows");
    expect(changed).toEqual(["notifications/tools/list_changed"]);
    await subscription.close();
    expect((await call("list_dashboards")).structuredContent).toMatchObject({ dashboards: [{ dashboardId: "t", views: [{ viewId: "v" }] }] });
    const rows = await call("get_database_rows", { dashboardId: "t", viewId: "v", limit: 10, columnKeys: ["k"] });
    expect(rows.structuredContent).toMatchObject({ rows: [{ rowUuid: "row", namedCells: { Total: 20 } }], nextPage: null });
    expect(calls.find(c => c.op === "getDashboardViewData")?.args).toMatchObject({ item_keys: ["k"] });
    expect(calls.filter(c => c.op === "appendWorkspaceNoteContent")).toHaveLength(1);
    expect(discovery.sort()).toEqual(["dashboards", "gate"]);
    expect(initialized).toEqual([modern === "gate" ? "dashboards" : "gate"]);
    // Each gateway handled a fresh health probe and a single cached discovery.
    for (const target of ["gate", "dashboards"]) expect(calls.filter(c => c.op === "whoami" && c.target === target)).toHaveLength(2);
  } finally {
    await client.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});
