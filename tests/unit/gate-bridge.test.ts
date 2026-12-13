/**
 * COR-7: FusebaseGateBridge transport behaviour — request timeout, session re-init only on a
 * session-missing signal (never resend a write after a plain 400/404), proper SSE parsing,
 * and a memoised init. MCP-12: an UNAUTHORIZED whoami payload must be an error.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { FusebaseClient } from "../../src/client.js";
import { fakeClient, startServer } from "./helpers/server.js";

interface RpcRequest {
  jsonrpc: string;
  id?: number;
  method: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

type Handler = (req: RpcRequest, init: RequestInit) => Response | Promise<Response>;

const IDENTITY = {
  server: { name: "gate", version: "1" },
  auth: { org: { id: "org1" }, permissions: ["notes.read"] },
  defaults: { defaultWorkspaceId: "ws1" },
};

function jsonResponse(body: unknown, status = 200, sessionId?: string): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  return new Response(JSON.stringify(body), { status, headers });
}

function toolResult(id: number | undefined, payload: unknown, isError = false) {
  return { jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text: JSON.stringify(payload) }] } };
}

/** A fake Gate MCP endpoint. `onToolCall` answers tools/call; handshake messages are handled here. */
function stubGate(onToolCall: Handler, opts: { onInitialize?: Handler } = {}) {
  const calls: RpcRequest[] = [];
  let sessions = 0;
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as RpcRequest;
    calls.push(req);
    if (req.method === "server/discover") return new Response("Initialize first", { status: 400 });
    if (req.method === "initialize") {
      if (opts.onInitialize) return opts.onInitialize(req, init);
      sessions++;
      return jsonResponse({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05" } }, 200, `session-${sessions}`);
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.params?.name === "whoami") return jsonResponse(toolResult(req.id, IDENTITY));
    return onToolCall(req, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  const count = (pred: (r: RpcRequest) => boolean) => calls.filter(pred).length;
  return {
    calls,
    initializeCount: () => count((r) => r.method === "initialize"),
    toolCallCount: (name: string) => count((r) => r.method === "tools/call" && r.params?.name === name),
  };
}

describe("current upstream discovery contracts", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads structured operation catalogs and preserves danger markers", async () => {
    stubGate((req) => jsonResponse({ jsonrpc: "2.0", id: req.id, result: { structuredContent: { tools: [{ name: "deletePortalBlock", dangerous: true }] } } }));
    await expect(new FusebaseGateBridge({ gateToken: "t" }).toolsList()).resolves.toEqual([{ name: "deletePortalBlock", dangerous: true }]);
  });

  it.each([
    { error: { code: -32602, message: "Unknown operation" } },
    { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "Access denied" }) }] } },
    { result: { content: [{ type: "text", text: "not JSON" }] } },
    { result: { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "No permission" }) }] } },
  ])("surfaces discovery failure instead of returning an empty catalog: %j", async (payload) => {
    stubGate((req) => jsonResponse({ jsonrpc: "2.0", id: req.id, ...payload }));
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await expect(bridge.toolsList()).rejects.toThrow(/Upstream FuseBase/);
    await expect(bridge.toolsDescribe("unknown")).rejects.toThrow(/Upstream FuseBase/);
  });

  it.each([
    [{ name: "same" }, { name: "same" }],
    [{ name: " " }], [{ name: "example", dangerous: "false" }],
    [{ name: "example", schemaVersion: {} }], [{ name: "example", description: 2 }],
  ])("rejects an ambiguous catalog entry %j", async (...tools) => {
    stubGate(req => jsonResponse(toolResult(req.id, { tools })));
    await expect(new FusebaseGateBridge({ gateToken: "test", useEnvironment: false }).toolsList()).rejects.toThrow("operation metadata");
  });

  it("sends schemaMode and prompt groups to the selected gateway", async () => {
    const gate = stubGate((req) => jsonResponse(toolResult(req.id, { name: "getHealth" })));
    const bridge = new FusebaseGateBridge({ dashboardsToken: "t" });
    await bridge.toolsDescribe("getHealth", "dashboards", "both");
    await bridge.promptsSearch(["authz"], "dashboards");
    expect(gate.calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ params: { name: "tools_describe", arguments: { name: "getHealth", schemaMode: "both" } } }),
      expect.objectContaining({ params: { name: "prompts_search", arguments: { groups: ["authz"] } } }),
    ]));
  });

  it("keeps Gate health unscoped with default and exact argument settings", async () => {
    const gate = stubGate((req) => jsonResponse(toolResult(req.id, { ok: true })));
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await bridge.toolCall("getHealth", {}, "gate", { applyDefaults: false });
    await bridge.toolCall("getHealth");
    const requests = gate.calls.filter(call => call.params?.name === "tool_call");
    expect(requests.map(call => call.params?.arguments)).toEqual(Array(2).fill({ opId: "getHealth", args: {} }));
    expect(gate.toolCallCount("whoami")).toBe(0);
  });

  it("sends only body.operations for the Gate client and direct permission lookups", async () => {
    const gate = stubGate(req => jsonResponse(toolResult(req.id, { ok: true })));
    const gateBridge = new FusebaseGateBridge({ gateToken: "test", useEnvironment: false });
    const client = new FusebaseClient({ host: "unit.invalid", orgId: "org", gateBridge, autoRefresh: false });
    const operations = ["getHealth", "createWorkspaceNote"];
    const args = { body: { operations } };
    const opId = "resolveOperationPermissions";
    await client.resolveOperationPermissions(operations);
    await gateBridge.toolCall(opId, args);
    await client.listPermissionCatalog();
    expect(gate.calls.filter(call => call.params?.name === "tool_call").map(call => call.params?.arguments)).toEqual([
      { opId, args }, { opId, args }, { opId: "listPermissionCatalog", args: {} },
    ]);
    expect(gate.toolCallCount("whoami")).toBe(0);
  });

  it.each(["structured", "text"])("recognizes a nested Gate revision conflict in %s without exposing details or replaying", async mode => {
    const error = { message: "The note has changed.", apiData: {
      errorCode: "markdown_note_revision_conflict", currentRevision: 2, content: "private-marker",
    } };
    const gate = stubGate(req => jsonResponse(mode === "structured"
      ? { jsonrpc: "2.0", id: req.id, result: { isError: true, structuredContent: { ok: false, error } } }
      : toolResult(req.id, { ok: true, data: { success: false, error } })));
    const gateBridge = new FusebaseGateBridge({ gateToken: "test", useEnvironment: false });
    const client = new FusebaseClient({ host: "unit.invalid", orgId: "org", gateBridge, autoRefresh: false });
    const session = await startServer(client);
    try {
      const result = await session.callText("update_page_content", {
        workspaceId: "ws", pageId: "p", contentVersion: "markdown_v3", markdown: "draft", revision: 1, confirm: true,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/revision conflict.*reconcile/i);
      expect(result.text).not.toMatch(/private-marker|currentRevision|permissions/);
      expect(gate.toolCallCount("tool_call")).toBe(1);
      expect(gate.calls.find(call => call.params?.name === "tool_call")?.params?.arguments).toEqual({
        opId: "updateWorkspaceMarkdownNoteContent",
        args: { orgId: "org", workspaceId: "ws", noteId: "p", confirm: true, body: { markdown: "draft", revision: 1 } },
      });
    } finally { await session.close(); }
  });

  it("pins a filtered catalog while projecting compact pages and detects metadata drift beyond page one", async () => {
    const first = { name: "readPage", title: "Read", description: "Portal", dangerous: false, schemaVersion: "a" };
    const second = { name: "removePage", title: "Remove", description: "Portal", dangerous: true, schemaVersion: "b" };
    const other = { name: "other", description: "Other" };
    let rows = [first, second, other];
    const toolsList = vi.fn(async () => rows);
    const session = await startServer(fakeClient({ gateBridge: { hasGate: true, toolsList } }), { tier: "all" });
    try {
      const name = "fusebase_discover_operations";
      const args = { query: "portal", target: "gate", limit: 1 };
      const response = await session.mcp.callTool({ name, arguments: args });
      const { catalogHash } = z.object({ catalogHash: z.string() }).parse(response.structuredContent);
      expect(catalogHash).toMatch(/^[a-f0-9]{64}$/);
      expect(response.structuredContent).toMatchObject({ target: "gate", mode: "list", catalogHash, operations: [first], total: 2, nextOffset: 1 });
      const next = { ...args, offset: 1, compact: true, expectedCatalogHash: catalogHash.toUpperCase() };
      const page = await session.callText(name, next);
      expect(JSON.parse(page.text)).toEqual({
        catalogHash, offset: 1, total: 2, nextOffset: null,
        operations: [{ name: "removePage", dangerous: true, schemaVersion: "b" }],
      });
      for (const update of [{ schemaVersion: "c" }, { dangerous: false }, { title: "Other" }, { description: "Portal changes" }]) {
        rows = [first, { ...second, ...update }, other];
        const stale = await session.callText(name, { ...next, offset: 0 });
        expect(stale.isError).toBe(true);
        expect(stale.text).toContain("Restart from offset 0");
      }
      rows = [second, first, other];
      expect((await session.callText(name, next)).isError).toBe(true);
      rows = [first, second, other];
      for (const change of [{ target: "dashboards" }, { query: "page" }, { expectedCatalogHash: "bad" }]) {
        expect((await session.callText(name, { ...next, ...change })).isError).toBe(true);
      }
      for (const args of [{ opId: "readPage", compact: true }, { promptGroups: ["authz"], expectedCatalogHash: catalogHash }]) {
        expect((await session.callText(name, args)).text).toContain("only for lists");
      }
    } finally { await session.close(); }
  });

  it("MCP discovery filters/paginates summaries and exposes the complete describe result", async () => {
    const toolsList = vi.fn(async () => [
      { name: "getPortal", description: "Read portal", dangerous: false, inputSchema: { large: true } },
      { name: "deletePortalBlock", description: "Remove portal block", dangerous: true },
      { name: "getHealth" },
    ]);
    const toolsDescribe = vi.fn(async () => ({ inputSchema: { type: "object" }, requiredPrompts: { groups: ["portals"] } }));
    const promptsSearch = vi.fn(async () => ({ prompts: ["Portal guidance"] }));
    const toolCall = vi.fn(async () => ({ ok: true }));
    const session = await startServer(fakeClient({ gateBridge: { toolsList, toolsDescribe, promptsSearch, toolCall } }), { tier: "all" });
    try {
      const first = JSON.parse((await session.callText("fusebase_discover_operations", { query: "PORTAL", limit: 1 })).text);
      expect(first).toMatchObject({ total: 2, nextOffset: 1, operations: [{ name: "getPortal", dangerous: false }] });
      expect(first.operations[0]).not.toHaveProperty("inputSchema");
      const last = JSON.parse((await session.callText("fusebase_discover_operations", { query: "portal", limit: 1, offset: 1 })).text);
      expect(last).toMatchObject({ nextOffset: null, operations: [{ dangerous: true }] });
      const detail = await session.callText("fusebase_discover_operations", { opId: "getPortal", promptGroups: ["portals"], target: "gate" });
      expect(JSON.parse(detail.text)).toHaveProperty("guidance.prompts");
      expect(toolsDescribe).toHaveBeenCalledWith("getPortal", "gate", "input");
      expect(promptsSearch).toHaveBeenCalledWith(["portals"], "gate");
      await session.callText("fusebase_direct_tool_call", { opId: "getHealth", applyDefaults: false });
      expect(toolCall).toHaveBeenCalledWith("getHealth", {}, undefined, { applyDefaults: false, acceptJsonValue: true });
    } finally { await session.close(); }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("gate-bridge fetch timeout (COR-7)", () => {
  it("aborts a request that takes longer than the configured timeout", async () => {
    stubGate((req, init) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse(toolResult(req.id, { ok: true }))), 400);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
      });
    }));
    const bridge = new FusebaseGateBridge({ gateToken: "t", timeoutMs: 50 });
    await bridge.init();
    await expect(bridge.toolCall("listWorkspaces", {})).rejects.toThrow(/timed out after 50 ?ms/);
  });
});

describe("gate-bridge session re-init (COR-7)", () => {
  it("does not resend tools/call after a plain 400 validation error", async () => {
    const gate = stubGate((req) => jsonResponse(
      { jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Invalid params: title is required" } },
      400,
    ));
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await bridge.init();
    await expect(bridge.toolCall("createWorkspaceNote", { title: "" })).rejects.toThrow(/title is required/);
    expect(gate.toolCallCount("tool_call")).toBe(1);
    expect(gate.initializeCount()).toBe(1);
  });

  it("does not resend tools/call after a plain 404", async () => {
    const gate = stubGate(() => new Response("<html>Not Found</html>", { status: 404, headers: { "content-type": "text/html" } }));
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await bridge.init();
    await expect(bridge.toolCall("createWorkspaceNote", { title: "x" })).rejects.toThrow(/HTTP 404/);
    expect(gate.toolCallCount("tool_call")).toBe(1);
    expect(gate.initializeCount()).toBe(1);
  });

  it("re-initialises and resends once when the server says the session is missing", async () => {
    let first = true;
    const gate = stubGate((req) => {
      if (first) {
        first = false;
        return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: Missing session ID" } }, 400);
      }
      return jsonResponse(toolResult(req.id, { ok: true, data: { workspaces: [] } }));
    });
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await bridge.init();
    await expect(bridge.toolCall("listWorkspaces", {})).resolves.toEqual({ ok: true, data: { workspaces: [] } });
    expect(gate.toolCallCount("tool_call")).toBe(2);
    expect(gate.initializeCount()).toBe(2);
  });

  it("re-initialises when the server says the session was not found (MCP SDK wording)", async () => {
    let first = true;
    const gate = stubGate((req) => {
      if (first) {
        first = false;
        return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } }, 404);
      }
      return jsonResponse(toolResult(req.id, { ok: true }));
    });
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await bridge.init();
    await expect(bridge.toolCall("listWorkspaces", {})).resolves.toEqual({ ok: true });
    expect(gate.initializeCount()).toBe(2);
  });
});

describe("gate-bridge SSE parsing (COR-7)", () => {
  const sse = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

  it("picks the response whose id matches, joining multi-line data fields", async () => {
    stubGate((req) => {
      const text = JSON.stringify({ ok: true, data: { hello: "world" } });
      const response = JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text }] } });
      const cut = response.indexOf('"result"');
      return sse(
        `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n` +
        `event: message\ndata: {"jsonrpc":"2.0","id":999999,"result":{"content":[{"type":"text","text":"{\\"wrong\\":true}"}]}}\n\n` +
        `event: message\nid: 7\ndata: ${response.slice(0, cut)}\ndata: ${response.slice(cut)}\n\n`,
      );
    });
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await bridge.init();
    await expect(bridge.toolCall("listWorkspaces", {})).resolves.toEqual({ ok: true, data: { hello: "world" } });
  });

  it("handles CRLF line endings", async () => {
    stubGate((req) => sse(
      `event: message\r\ndata: ${JSON.stringify(toolResult(req.id, { ok: true, n: 1 }))}\r\n\r\n`,
    ));
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await bridge.init();
    await expect(bridge.toolCall("listWorkspaces", {})).resolves.toEqual({ ok: true, n: 1 });
  });
});

describe("gate-bridge init memoisation (COR-7)", () => {
  it("initialises once for concurrent first calls", async () => {
    const gate = stubGate(() => jsonResponse({}));
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    const [a, b, c] = await Promise.all([bridge.getIdentity(), bridge.getIdentity(), bridge.init()]);
    expect(gate.initializeCount()).toBe(1);
    expect(gate.toolCallCount("whoami")).toBe(1);
    expect(a.orgId).toBe("org1");
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it("clears a failed init so a later call can retry", async () => {
    let fail = true;
    const gate = stubGate(() => jsonResponse({}), {
      onInitialize: (req) => fail
        ? new Response("upstream down", { status: 503 })
        : jsonResponse({ jsonrpc: "2.0", id: req.id, result: {} }, 200, "session-ok"),
    });
    const bridge = new FusebaseGateBridge({ gateToken: "t" });
    await expect(bridge.getIdentity()).rejects.toThrow(/503/);
    fail = false;
    await expect(bridge.getIdentity()).resolves.toMatchObject({ orgId: "org1" });
    expect(gate.initializeCount()).toBe(2);
  });
});

describe("gate-bridge whoami errors (MCP-12)", () => {
  const unauthorized = (req: RpcRequest) => jsonResponse(toolResult(
    req.id,
    { ok: false, error: { code: "UNAUTHORIZED", message: "Invalid token" } },
    true,
  ));

  function stubUnauthorizedWhoami() {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body)) as RpcRequest;
      if (req.method === "server/discover") return new Response("Initialize first", { status: 400 });
      if (req.method === "initialize") return jsonResponse({ jsonrpc: "2.0", id: req.id, result: {} }, 200, "s");
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      return unauthorized(req);
    }));
  }

  it("whoami throws on an UNAUTHORIZED payload", async () => {
    stubUnauthorizedWhoami();
    const bridge = new FusebaseGateBridge({ gateToken: "bad" });
    await expect(bridge.whoami("gate")).rejects.toThrow(/UNAUTHORIZED|Invalid token/);
  });

  it("whoami throws on an ok:false payload even without isError", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body)) as RpcRequest;
      if (req.method === "server/discover") return new Response("Initialize first", { status: 400 });
      if (req.method === "initialize") return jsonResponse({ jsonrpc: "2.0", id: req.id, result: {} }, 200, "s");
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      return jsonResponse(toolResult(req.id, { ok: false, error: { code: "UNAUTHORIZED", message: "Invalid token" } }, false));
    }));
    const bridge = new FusebaseGateBridge({ gateToken: "bad" });
    await expect(bridge.whoami("gate")).rejects.toThrow(/Invalid token/);
  });

  it("fusebase_gate_whoami reports the UNAUTHORIZED payload as isError", async () => {
    stubUnauthorizedWhoami();
    const bridge = new FusebaseGateBridge({ gateToken: "bad" });
    const server = await startServer(fakeClient({ gateWhoami: (t?: "gate" | "dashboards") => bridge.whoami(t) }), { tier: "all" });
    try {
      const res = await server.callText("fusebase_gate_whoami", {});
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/UNAUTHORIZED|Invalid token/);
    } finally {
      await server.close();
    }
  });
});
