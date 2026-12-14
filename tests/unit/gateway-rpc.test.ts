import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { GatewayRpc } from "../../src/gateway-rpc.js";

type Request = { id: number; method: string; params: { name: string } };
const rpc = (id: number, result: unknown) => ({ jsonrpc: "2.0", id, result });
const reply = (id: number, data: unknown) => Response.json(rpc(id, { structuredContent: data }));
const identity = { auth: { org: { id: "org" } }, server: { name: "test", version: "2" } };
const disconnect = (code = "ECONNRESET") => new TypeError("fetch failed", { cause: Object.assign(new Error("socket closed"), { code }) });

function upstream(respond: (req: Request, headers: Headers) => Response | Promise<Response>, stateless = false) {
  let sessions = 0;
  const calls: string[] = [];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const req: Request = JSON.parse(String(init.body));
    const headers = new Headers(init.headers);
    calls.push(req.params?.name || req.method);
    if (req.method === "server/discover") return new Response("Missing session", { status: 400 });
    if (req.method === "initialize") {
      expect(headers.has("mcp-session-id")).toBe(false);
      sessions++;
      return Response.json(rpc(req.id, { protocolVersion: "2025-06-18" }), stateless ? {} : { headers: { "mcp-session-id": "s" + sessions } });
    }
    expect(headers.get("mcp-protocol-version")).toBe("2025-06-18");
    if (stateless) expect(headers.has("mcp-session-id")).toBe(false);
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.params.name === "whoami") return reply(req.id, identity);
    return respond(req, headers);
  });
  vi.stubGlobal("fetch", fetch);
  return { calls, bridge: new FusebaseGateBridge({ gateToken: "test", useEnvironment: false }) };
}
afterEach(() => vi.unstubAllGlobals());

describe("upstream MCP transport", () => {
  it.each([
    ["gate", "whoami", ""],
    ["gate", "tool_call", "listIsolatedStores"],
    ["gate", "tool_call", "resolveOperationPermissions"],
    ["dashboards", "tool_call", "getDashboardView"],
    ["dashboards", "tool_call", "getAllDatabases"],
  ] as const)("recovers a disconnected %s %s %s once, keeping the original request and deadline", async (target, name, opId) => {
    const sends: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const { id, method } = JSON.parse(String(init.body));
      const meta = { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } } };
      if (method === "server/discover") return Response.json(rpc(id, {
        ...meta, supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private",
      }));
      sends.push(init);
      if (sends.length === 1) throw disconnect("UND_ERR_SOCKET");
      return Response.json(rpc(id, { ...meta, structuredContent: { ok: true } }));
    }));
    const channel = new GatewayRpc(target, "https://example.invalid/mcp", "test", 3000, 8192);
    await expect(channel.call(name, opId ? { opId, args: {} } : {})).resolves.toEqual({ ok: true });
    expect(sends).toHaveLength(2);
    expect(sends[0].signal).toBe(sends[1].signal);
    expect(sends[0].body).toBe(sends[1].body);
  });

  it("recovers a lost discovery response before dispatching an operation exactly once", async () => {
    const { calls, bridge } = upstream(({ id }) => reply(id, { ok: true }));
    const fetch = vi.mocked(globalThis.fetch);
    fetch.mockRejectedValueOnce(disconnect("EAI_AGAIN"));
    await expect(bridge.toolCall("createWorkspaceNote", {}, "gate", { applyDefaults: false })).resolves.toEqual({ ok: true });
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method)).toEqual([
      "server/discover", "server/discover", "initialize", "notifications/initialized", "tools/call",
    ]);
    expect(calls.filter(name => name === "tool_call")).toHaveLength(1);
  });

  it.each([
    ["listIsolatedStores", "ECONNRESET", 2],
    ["listIsolatedStores", "CERT_HAS_EXPIRED", 1],
    ["listIsolatedStores", "ENOTFOUND", 1],
    ["createWorkspaceNote", "ECONNRESET", 1],
    ["getUnknown", "UND_ERR_SOCKET", 1],
    ["getDashboardView", "ECONNRESET", 1],
  ] as const)("limits retries for Gate %s after %s to %i total calls", async (opId, code, count) => {
    const { bridge, calls } = upstream(() => { throw disconnect(code); });
    await expect(bridge.toolCall(opId)).rejects.toThrow(/fetch failed/);
    expect(calls.filter(name => name === "tool_call")).toHaveLength(count);
  });

  it.each([401, 403, 429, 503])("does not retry a known read after an HTTP %i response", async status => {
    const { bridge, calls } = upstream(() => new Response("unavailable", { status }));
    await expect(bridge.toolCall("listIsolatedStores")).rejects.toThrow(String(status));
    expect(calls.filter(name => name === "tool_call")).toHaveLength(1);
  });

  it("honors the original timeout during the delay between read attempts", async () => {
    const fetch = vi.fn(async () => { throw disconnect(); });
    vi.stubGlobal("fetch", fetch);
    const channel = new GatewayRpc("gate", "https://gate.invalid/mcp", "test", 50, 8192);
    await expect(channel.call("whoami", {})).rejects.toThrow(/timed out after 50/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 429, 503])("propagates discovery HTTP %i without downgrade or tool dispatch", async status => {
    const fetch = vi.fn(async () => new Response("unavailable", { status }));
    vi.stubGlobal("fetch", fetch);
    const channel = new GatewayRpc("gate", "https://gate.invalid/mcp", "test", 500, 8192);
    await expect(channel.call("whoami", {})).rejects.toThrow(String(status));
    expect(fetch).toHaveBeenCalledOnce();
    expect(channel.protocolVersion).toBeUndefined();
  });

  it.each([-32020, -32021])("respects a discovery refusal (%i) instead of probing a legacy session", async code => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const { id } = JSON.parse(String(init.body));
      return Response.json({ jsonrpc: "2.0", id, error: { code, message: "Missing capability" } }, { status: 400 });
    });
    vi.stubGlobal("fetch", fetch);
    const channel = new GatewayRpc("gate", "https://gate.invalid/mcp", "test", 500, 8192);
    await expect(channel.call("whoami", {})).rejects.toThrow(/discovery rejected/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["wrong id", "modern session error", "modern header error", "interactive result", "server unavailable"])(
    "does not replay a modern call after %s", async scenario => {
      const calls: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
        const { id, method } = JSON.parse(String(init.body)) as Request;
        calls.push(method);
        const metadata = { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } } };
        if (method === "server/discover") return Response.json(rpc(id, {
          ...metadata, supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private",
        }));
        if (scenario === "wrong id") return Response.json(rpc(id + 1, { ...metadata, structuredContent: { ok: true } }));
        if (scenario === "server unavailable") return new Response("Retry later", { status: 503 });
        if (scenario === "interactive result") return Response.json(rpc(id, { resultType: "input_required", requestState: "reply" }));
        const session = scenario === "modern session error";
        return Response.json({
          jsonrpc: "2.0", id, error: { code: session ? -32000 : -32020, message: session ? "Missing session" : "Header mismatch" },
        }, { status: session ? 404 : 400 });
      }));
      const channel = new GatewayRpc("gate", "https://gate.invalid/mcp", "test", 500, 8192);
      await expect(channel.call("tool_call", { opId: "write" })).rejects.toThrow();
      expect(channel.protocolVersion).toBe("2026-07-28");
      expect(calls).toEqual(["server/discover", "tools/call"]);
    },
  );

  it.each([false, null, 0, "approved"])("preserves explicit modern structured data (%j) only for open response schemas", async value => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const { id, method } = JSON.parse(String(init.body)) as Request;
      const metadata = { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } } };
      if (method === "server/discover") return Response.json(rpc(id, {
        ...metadata, supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private",
      }));
      return Response.json(rpc(id, { ...metadata, structuredContent: value }));
    }));
    const channel = new GatewayRpc("gate", "https://gate.invalid/mcp", "test", 500, 8192);
    await expect(channel.call("tool_call", {}, "example", true)).resolves.toBe(value);
    await expect(channel.call("whoami", {})).rejects.toThrow(/no valid tool content/);
  });

  it("supports a stateless upstream with structured-only results and version negotiation", async () => {
    const { bridge, calls } = upstream(({ id }) => reply(id, { ok: true, data: 42 }), true);
    await expect(bridge.toolCall("example")).resolves.toEqual({ ok: true, data: 42 });
    expect(calls).toEqual(["server/discover", "initialize", "notifications/initialized", "whoami", "tool_call"]);
  });

  it("negotiates before discovery even without a cached whoami", async () => {
    const { bridge, calls } = upstream(({ id }) => reply(id, { tools: [] }));
    await bridge.toolsList();
    expect(calls).toEqual(["server/discover", "initialize", "notifications/initialized", "tools_list"]);
  });

  it("finishes an open stream with CRLF and UTF-8 split at every byte, then cancels the reader", async () => {
    const cancel = vi.fn();
    const { bridge } = upstream(({ id }) => {
      const data = rpc(id, { structuredContent: { answer: "👍" } });
      const raw = `:keepalive\r\n\r\ndata: ${JSON.stringify(rpc(id + 1, {}))}\r\n\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
      const body = new ReadableStream({
        start(controller) {
          for (const byte of new TextEncoder().encode(raw)) controller.enqueue(Uint8Array.of(byte));
        },
        cancel,
      });
      return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    });
    await expect(bridge.toolCall("example")).resolves.toEqual({ answer: "👍" });
    expect(cancel).toHaveBeenCalledTimes(1);
  }, 3000);

  it("shares a single reconnect across simultaneous rejections", async () => {
    const { bridge, calls } = upstream(({ id }, headers) => {
      if (headers.get("mcp-session-id") === "s1") {
        return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } }, { status: 404 });
      }
      return reply(id, { ok: true });
    });
    await bridge.init();
    const results = await Promise.all(Array.from({ length: 10 }, () => bridge.toolCall("listWorkspaces")));
    expect(results).toEqual(Array.from({ length: 10 }, () => ({ ok: true })));
    expect(calls.filter(c => c === "initialize")).toHaveLength(2);
    expect(calls.filter(c => c === "notifications/initialized")).toHaveLength(2);
  });

  it("stops after one renewed session if the gateway rejects the second handshake's session too", async () => {
    const { bridge, calls } = upstream(() => new Response("Missing session", { status: 410 }));
    await expect(bridge.toolCall("listWorkspaces")).rejects.toThrow(/session not found/);
    expect(calls.filter(c => c === "initialize")).toHaveLength(2);
    expect(calls.filter(c => c === "tool_call")).toHaveLength(2);
  });

  it.each([
    ["wrong response id", (id: number) => reply(id + 1, { ok: true })],
    ["whitespace only", () => new Response(" \n ")],
    ["missing result", (id: number) => Response.json({ jsonrpc: "2.0", id })],
    ["empty result", (id: number) => Response.json(rpc(id, {}))],
    ["business rejection", (id: number) => reply(id, { ok: false })],
    ["missing data", (id: number) => reply(id, null)],
    ["plain-text warning", (id: number) => Response.json(rpc(id, { content: [{ type: "text", text: "Access denied" }] }))],
    ["unwrapped error", (id: number) => reply(id, { error: "Unavailable", status: 503 })],
    ["nested business rejection", (id: number) => reply(id, { ok: true, data: { success: false, error: "Denied" } })],
    ["truncated payload", (id: number) => Response.json(rpc(id, { content: [{ type: "text", text: '{"ok":' }] }))],
    ["service failure", (id: number) => Response.json({ jsonrpc: "2.0", id, error: { message: "Session not found" } }, { status: 500 })],
    ["domain error", (id: number) => Response.json(rpc(id, { isError: true, structuredContent: { error: "Missing session" } }))],
  ] as const)("does not retry a write after %s", async (_name, respond) => {
    const { bridge, calls } = upstream(({ id }) => respond(id));
    await expect(bridge.toolCall("createWorkspaceNote")).rejects.toThrow();
    expect(calls.filter(c => c === "tool_call")).toHaveLength(1);
    expect(calls.filter(c => c === "initialize")).toHaveLength(1);
  });

  it("keeps the business error even if a successful text block is present", async () => {
    const { bridge } = upstream(({ id }) => Response.json(rpc(id, {
      content: [{ type: "text", text: '{"ok":true}' }],
      structuredContent: { ok: false, error: { code: "CONFLICT", message: "revision conflict" } },
    })));
    await expect(bridge.toolCall("test")).rejects.toThrow("CONFLICT: revision conflict");
  });

  it("preserves error fields in domain records", async () => {
    const data = { ok: true, data: { id: "flow", error: "a previous run failed" } };
    const { bridge } = upstream(({ id }) => reply(id, data));
    await expect(bridge.toolCall("getAutomation")).resolves.toEqual(data);
  });

  it("honors Retry-After as advice, without replaying a rate-limited write", async () => {
    const { bridge, calls } = upstream(() => new Response("rejected", { status: 429, headers: { "retry-after": "27" } }));
    await expect(bridge.toolCall("write")).rejects.toThrow(/429.*Retry after 27/);
    expect(calls.filter(c => c === "tool_call")).toHaveLength(1);
  });

  it("limits decoded body size independently of Content-Length and omits the response from diagnostics", async () => {
    upstream(({ id }) => reply(id, { value: "private".repeat(1000) }));
    const channel = new GatewayRpc("gate", "https://gate.invalid/mcp", "test", 1000, 512);
    await expect(channel.call("tools_list", {})).rejects.toThrow(/exceeded 512 bytes/);
  });

  it.each([0, -1, 0.5, Infinity, 2147483648])("refuses invalid limits (%s)", value => {
    expect(() => new FusebaseGateBridge({ timeoutMs: value })).toThrow(/GATE_MCP_TIMEOUT_MS/);
    expect(() => new FusebaseGateBridge({ maxResponseBytes: value })).toThrow(/GATE_MCP_MAX_RESPONSE_BYTES/);
  });
});
