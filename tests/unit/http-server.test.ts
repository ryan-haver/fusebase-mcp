import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, SSEClientTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { resolveHttpOptions, startHttpServer, type HttpServerHandle, type HttpServerOptions } from "../../src/http-server.js";

const TOKEN = "unit-test-token-0123456789abcdef";

function makeServer(): McpServer {
  const server = new McpServer({ name: "fusebase", version: "test" });
  server.registerTool("echo", { description: "Echo text back", inputSchema: z.object({ text: z.string().describe("Text") }) }, async ({ text }) => ({
    content: [{ type: "text" as const, text }],
  }));
  return server;
}

let handle: HttpServerHandle | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

async function start(overrides: Partial<HttpServerOptions> = {}): Promise<string> {
  handle = await startHttpServer(
    { host: "127.0.0.1", port: 0, authToken: TOKEN, allowedHosts: ["localhost", "127.0.0.1"], allowedOrigins: [], maxSessions: 5, ...overrides },
    makeServer,
    { version: "test" },
  );
  return `http://127.0.0.1:${handle.port}`;
}

const auth = { Authorization: `Bearer ${TOKEN}` };
const initBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
const post = (base: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: initBody });

describe("resolveHttpOptions", () => {
  it.each(["3e3", "-1", "65536", " ", "1.2"])("rejects invalid port %s", value => {
    expect(() => resolveHttpOptions(["--port", value], {})).toThrow(/port/);
  });
  it("validates origins, hosts and shutdown timeouts up front", () => {
    expect(resolveHttpOptions(["--host", "[::1]"], {}).host).toBe("::1");
    expect(() => resolveHttpOptions([], { MCP_ALLOWED_ORIGINS: "*" })).toThrow(/origins/i);
    expect(() => resolveHttpOptions([], { MCP_ALLOWED_ORIGINS: "https://client.example.com/path" })).toThrow(/origins/i);
    expect(() => resolveHttpOptions([], { MCP_HOST: "http://localhost" })).toThrow(/MCP_HOST/);
    expect(() => resolveHttpOptions([], { MCP_SHUTDOWN_TIMEOUT_MS: "0" })).toThrow(/positive integer/);
  });
  it.each(["bad", "0", "-1", "2junk", "1.5", "Infinity"])("rejects invalid session limits %s", (value) => {
    expect(() => resolveHttpOptions([], { MCP_MAX_SESSIONS: value })).toThrow(/positive integer/);
    expect(() => resolveHttpOptions([], { MCP_SESSION_IDLE_MS: value })).toThrow(/positive integer/);
  });
  it("binds loopback with no token by default", () => {
    const o = resolveHttpOptions([], {});
    expect(o.host).toBe("127.0.0.1");
    expect(o.authToken).toBeUndefined();
  });

  it("refuses a non-loopback bind without MCP_AUTH_TOKEN", () => {
    expect(() => resolveHttpOptions(["--host", "0.0.0.0"], {})).toThrow(/Refusing to listen/);
    expect(() => resolveHttpOptions([], { MCP_HOST: "192.168.1.5" })).toThrow(/Refusing to listen/);
  });

  it("allows a non-loopback bind with a token", () => {
    expect(resolveHttpOptions(["--host", "0.0.0.0"], { MCP_AUTH_TOKEN: TOKEN }).host).toBe("0.0.0.0");
  });

  it("rejects short tokens and an unauthenticated host wildcard", () => {
    expect(() => resolveHttpOptions([], { MCP_AUTH_TOKEN: "short" })).toThrow(/16 characters/);
    expect(() => resolveHttpOptions([], { MCP_ALLOWED_HOSTS: "*" })).toThrow(/requires MCP_AUTH_TOKEN/);
  });
});

describe("Public HTTP discovery", () => {
  it.each(["http://mcp.example.com/mcp", "https://u:p@example.com/mcp", "https://example.com/mcp?key=1",
    "https://example.com/mcp#", "https://example.com/api", "https://127.0.0.1/mcp", "https://.example.com/mcp"])(
    "rejects an invalid public endpoint %s", publicUrl => {
      expect(() => resolveHttpOptions([], { MCP_PUBLIC_URL: publicUrl })).toThrow(/MCP_PUBLIC_URL/);
    });
  it("leaves discovery private by default", async () => {
    const base = await start();
    expect((await fetch(base + "/mcp/server-card")).status).toBe(401);
    expect((await fetch(base + "/.well-known/ai-catalog.json", { headers: auth })).status).toBe(404);
  });
  it("serves only the explicitly configured address and no bearer value, with cache validators", async () => {
    const url = "https://mcp.example.org:8443/mcp";
    const origin = "https://app.example.org";
    const base = await start({ publicUrl: url + "/", stateless: true, allowedOrigins: [origin] });
    const catalog = await fetch(base + "/.well-known/ai-catalog.json");
    expect(catalog.headers.get("content-type")).toBe("application/ai-catalog+json");
    expect(await catalog.json()).toEqual({ specVersion: "1.0", entries: [
      { type: "application/mcp-server-card+json", identifier: "urn:air:mcp.example.org:mcp:fusebase", url: url + "/server-card" },
    ] });
    const cardPath = base + "/mcp/server-card";
    const options = await fetch(cardPath, { method: "OPTIONS", headers: {
      Origin: origin, "Access-Control-Request-Method": "HEAD", "Access-Control-Request-Headers": "if-none-match",
    } });
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-methods")).toContain("HEAD");
    expect(options.headers.get("access-control-allow-headers")).toMatch(/if-none-match/i);
    const card = await fetch(cardPath, { headers: { "X-Forwarded-Host": "another.example" } });
    expect(card.headers.get("content-type")).toBe("application/mcp-server-card+json");
    expect(card.headers.get("cache-control")).toContain("max-age=300");
    const contents = await card.text();
    expect(contents).not.toContain(TOKEN);
    expect(contents).not.toContain("another.example");
    expect(JSON.parse(contents)).toMatchObject({
      name: "io.github.ryan-haver/fusebase-mcp", version: "test",
      remotes: [{ url, type: "streamable-http", supportedProtocolVersions: expect.arrayContaining(["2026-07-28", "2025-11-25"]),
        headers: [{ name: "Authorization", isSecret: true, isRequired: true }] }],
    });
    const etag = card.headers.get("etag")!;
    expect((await fetch(cardPath, { method: "HEAD" })).headers.get("etag")).toEqual(etag);
    expect((await fetch(cardPath, { headers: { "If-None-Match": "W/" + etag } })).status).toBe(304);
    expect((await fetch(cardPath, { headers: { Origin: "https://another.example" } })).status).toBe(403);
    expect((await post(base)).status).toBe(401);
  });
});

describe("HTTP access control (SEC-1)", () => {
  it("reclaims abandoned initialization sessions after the configured idle period", async () => {
    // Hold only the idle clock still. Actual HTTP requests and the background reaper run on real timers.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const base = await start({ maxSessions: 1, sessionIdleTimeoutMs: 30 });
      const first = await post(base, auth); await first.text();
      expect(first.status).toBe(200);
      const rejected = await post(base, auth); await rejected.text();
      expect(rejected.status).toBe(503);
      clock.mockReturnValue(now + 30);
      await vi.waitFor(async () => {
        const response = await fetch(`${base}/metrics`, { headers: auth });
        expect(await response.text()).toContain("fusebase_mcp_sessions_expired_total 1");
      });
      const next = await post(base, auth); await next.text();
      expect(next.status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });
  it("serves /health without auth and without internal details", async () => {
    const base = await start();
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(Object.keys(await res.json()).sort()).toEqual(["server", "status", "version"]);
  });

  it("requires endpoint authorization for readiness and session metrics", async () => {
    const base = await start({ maxSessions: 1 });
    for (const path of ["/metrics", "/ready"]) {
      expect((await fetch(base + path)).status).toBe(401);
    }
    await (await post(base, auth)).text();
    await (await post(base, auth)).text();
    const metrics = await fetch(base + "/metrics", { headers: auth });
    expect(metrics.headers.get("cache-control")).toBe("no-store");
    const text = await metrics.text();
    expect(text).toContain("fusebase_mcp_sessions_rejected_total 1");
    expect(text).not.toContain(TOKEN);
    expect((await fetch(base + "/ready", { headers: auth })).status).toBe(503);
    expect((await fetch(base + "/health")).status).toBe(200);
  });

  it("returns a clear body-size error instead of dropping a client connection", async () => {
    const base = await start();
    const response = await fetch(base + "/mcp", {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "x".repeat(4 * 1024 * 1024 + 1),
    });
    expect(response.status).toBe(413);
    expect(await response.text()).toContain("Request body too large");
  });

  it("rejects MCP requests without the bearer token", async () => {
    const base = await start();
    expect((await post(base)).status).toBe(401);
    expect((await post(base, { Authorization: "Bearer wrong-token-wrong-token-xx" })).status).toBe(401);
    expect((await fetch(`${base}/sse`)).status).toBe(401);
  });

  it("rejects a foreign Host header (DNS rebinding)", async () => {
    await start();
    // fetch() silently drops a custom Host header, so use http.request.
    const status = (host: string) => new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: handle!.port, path: "/health", headers: { Host: host } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end();
    });
    expect(await status("attacker.example")).toBe(403);
    expect(await status("attacker.example:80")).toBe(403);
    expect(await status(`localhost:${handle!.port}`)).toBe(200);
  });

  it("rejects a foreign Origin and never sends a wildcard CORS header", async () => {
    const base = await start();
    const res = await post(base, { ...auth, Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("echoes an allowed Origin", async () => {
    const base = await start({ allowedOrigins: ["http://localhost:5173"] });
    const res = await fetch(`${base}/health`, { headers: { Origin: "http://localhost:5173" } });
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  it("requires initialize as the first request and caps sessions", async () => {
    const base = await start({ maxSessions: 1 });
    const notInit = await fetch(`${base}/mcp`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(notInit.status).toBe(400);
    expect((await post(base, auth)).status).toBe(200);
    expect((await post(base, auth)).status).toBe(503);
  });
});

describe("MCP over HTTP", () => {
  it("works end to end over Streamable HTTP with the token", async () => {
    const base = await start();
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: auth } }));
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["echo"]);
    const res = await client.callTool({ name: "echo", arguments: { text: "hi" } });
    expect(res.content).toMatchObject([{ type: "text", text: "hi" }]);
    await client.close();
  });

  it("still works over legacy SSE with the token", async () => {
    const base = await start();
    const client = new Client({ name: "t", version: "0" });
    const withAuth: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), ...auth } });
    await client.connect(new SSEClientTransport(new URL(`${base}/sse`), { requestInit: { headers: auth }, eventSourceInit: { fetch: withAuth } }));
    expect((await client.listTools()).tools).toHaveLength(1);
    await client.close();
  });

  it("works on loopback without a token when none is configured", async () => {
    const base = await start({ authToken: undefined });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    expect((await client.listTools()).tools).toHaveLength(1);
    await client.close();
  });
});

it("reserves capacity across concurrent initialization requests", async () => {
  const base = await start({maxSessions:1});
  const replies = await Promise.all([post(base, auth), post(base, auth), post(base, auth)]);
  expect(replies.map(r => r.status).sort()).toEqual([200,503,503]);
  await Promise.all(replies.map(r => r.text()));
});
it("keeps an active call alive beyond the idle timeout and closes its session on shutdown", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "legacy" } });
  try {
    handle = await startHttpServer({
      host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1"], allowedOrigins: [], maxSessions: 1, sessionIdleTimeoutMs: 30,
    }, () => {
      const server = new McpServer({ name: "active", version: "1" });
      server.registerTool("slow", {}, async () => {
        // Never expire a slow handshake. Cross the idle threshold only while the tool is active.
        clock.mockReturnValue(now + 100);
        await new Promise(resolve => setTimeout(resolve, 100));
        return { content: [{ type: "text", text: "completed" }] };
      });
      return server;
    }, { version: "1" });
    const base = `http://127.0.0.1:${handle.port}`;
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
    expect((await client.callTool({ name: "slow", arguments: {} })).content).toMatchObject([{ text: "completed" }]);
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["slow"]);
    expect(await (await fetch(base + "/metrics")).text()).toContain("fusebase_mcp_sessions_expired_total 0");
    await handle.close();
    await expect(client.listTools()).rejects.toThrow();
  } finally {
    clock.mockRestore();
    await client.close();
  }
});
