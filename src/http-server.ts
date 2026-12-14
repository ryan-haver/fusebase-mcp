/**
 * HTTP transport for the MCP server.
 *
 * Endpoints:
 *   POST /mcp              Per-request MCP (2026-07-28) and 2025 Streamable HTTP
 *   GET/DELETE /mcp        Existing 2025 sessions only
 *   GET /sse, POST /message  legacy SSE transport (kept for one release, same protections)
 *   GET /health            process liveness (public)
 *   GET /ready, /metrics   capacity and Prometheus counters (same auth as /mcp)
 *
 * Every session runs with the server owner's FuseBase credentials, so access is guarded:
 *   - binds 127.0.0.1 unless told otherwise; a non-loopback bind requires a bearer token or OAuth
 *   - when MCP_AUTH_TOKEN is set, every MCP request needs `Authorization: Bearer <token>`
 *   - the Host header must be an allowed host (blocks DNS rebinding)
 *   - requests carrying an Origin header must come from an allowed origin; no wildcard CORS
 */

import * as http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { envFlag } from "./config.js";
import { createMcpHandler, isInitializeRequest, isLegacyRequest, type McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport, toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { SSEServerTransport } from "@modelcontextprotocol/server-legacy/sse";
import { oauthAccess, oauthSettings, type OAuthSettings } from "./oauth.js";
import { eventHeaderError } from "./mcp-events.js";
import { publicDocuments, publicEndpoint } from "./server-card.js";
import { withTaskNotifications } from "./task-subscriptions.js";
import { ReadTasks, useHttpTasks } from "./mcp-tasks.js";
import { setHttpInputScope } from "./mcp-input.js";
import { useHttpPublisher } from "./resource-updates.js";
import { toolActivity, whenToolsIdle, type ToolRuntime } from "./tool-runtime.js";
import { publicErrorMessage, redactDiagnosticUrl } from "./error-redaction.js";

export interface HttpServerOptions {
  host: string;
  port: number;
  /** Static bearer token or JWT access token verification. Required outside loopback. */
  oauth?: OAuthSettings;
  authToken?: string;
  /** Explicitly enable static Server Card discovery on this HTTPS domain. */
  publicUrl?: string;
  /** Allowed Host header values (hostname, or hostname:port), or "*" to skip the check. */
  allowedHosts: string[] | "*";
  /** Browser origins allowed to call the server (exact match, e.g. "http://localhost:5173"). */
  allowedOrigins: string[];
  /** One independent transport per POST. No legacy sessions or /sse. */
  stateless?: boolean;
  maxSessions: number;
  sessionIdleTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.toLowerCase());
}

function csv(value: string | undefined): string[] {
  return (value || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function argValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i !== -1 ? argv[i + 1] : undefined;
}

/**
 * Build HTTP options from CLI flags and environment:
 *   --host / MCP_HOST (default 127.0.0.1), --port / PORT (default 3000), MCP_AUTH_TOKEN,
 *   MCP_ALLOWED_HOSTS (comma list, or "*" when a token is set), MCP_ALLOWED_ORIGINS,
 *   MCP_MAX_SESSIONS (default 50).
 * Throws when the configuration would expose the server without authentication.
 */
export function resolveHttpOptions(argv: string[], env: NodeJS.ProcessEnv): HttpServerOptions {
  const requestedHost = argValue(argv, "--host") ?? env.MCP_HOST ?? "127.0.0.1";
  const host = requestedHost.replace(/^\[([a-f\d:]+)\]$/i, "$1");
  if (!host || /[\s/?#@]/.test(host)) throw new Error("MCP_HOST must be a hostname or IP address without a URL scheme or path.");
  const portValue = argValue(argv, "--port") ?? env.PORT ?? "3000";
  if (!/^\d+$/.test(portValue) || Number(portValue) > 65535) throw new Error("Invalid port. Use an integer between 0 and 65535.");
  const port = Number(portValue);

  const publicUrl = publicEndpoint(env.MCP_PUBLIC_URL);
  const oauth = oauthSettings(env, publicUrl);
  const authToken = env.MCP_AUTH_TOKEN || undefined;
  if (authToken !== undefined && (authToken.length < 16 || /\s/.test(authToken))) {
    throw new Error("MCP_AUTH_TOKEN must be at least 16 characters and contain no whitespace.");
  }
  if (!isLoopback(host) && !authToken && !oauth) {
    throw new Error(
      `Refusing to listen on ${host} without authentication: every session uses your FuseBase credentials. ` +
      "Set MCP_AUTH_TOKEN (e.g. `openssl rand -hex 32`), or bind to 127.0.0.1.",
    );
  }

  const hostsSetting = env.MCP_ALLOWED_HOSTS?.trim();
  let allowedHosts: string[] | "*";
  if (hostsSetting === "*") {
    if (!authToken || oauth) throw new Error('MCP_ALLOWED_HOSTS="*" requires MCP_AUTH_TOKEN. With OAuth use explicit hostnames.');
    allowedHosts = "*";
  } else {
    allowedHosts = [...LOOPBACK_HOSTS, ...csv(hostsSetting).map((h) => h.toLowerCase())];
  }

  const allowedOrigins = csv(env.MCP_ALLOWED_ORIGINS);
  if (allowedOrigins.some(origin => {
    try { return !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin; }
    catch { return true; }
  })) throw new Error("MCP_ALLOWED_ORIGINS must contain exact HTTP(S) origins, e.g. https://app.example.com without a trailing slash.");
  return {
    host,
    port,
    authToken,
    publicUrl, oauth,
    allowedHosts,
    allowedOrigins,
    stateless: Boolean(oauth) || envFlag(env, "MCP_STATELESS"),
    shutdownTimeoutMs: positiveInteger(env.MCP_SHUTDOWN_TIMEOUT_MS ?? "10000", "MCP_SHUTDOWN_TIMEOUT_MS"),
    maxSessions: positiveInteger(env.MCP_MAX_SESSIONS ?? "50", "MCP_MAX_SESSIONS"),
    sessionIdleTimeoutMs: positiveInteger(env.MCP_SESSION_IDLE_MS ?? "900000", "MCP_SESSION_IDLE_MS"),
  };
}

export function positiveInteger(value: string | number, name: string): number {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error(`${name} must be a positive integer`);
  return Number(value);
}

function hostAllowed(header: string | undefined, allowed: string[] | "*"): boolean {
  if (allowed === "*") return true;
  if (!header) return false;
  const value = header.toLowerCase();
  const hostname = value.startsWith("[") ? value.slice(0, value.indexOf("]") + 1) : value.split(":")[0];
  return allowed.includes(value) || allowed.includes(hostname);
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header || "");
  if (!match) return false;
  const a = Buffer.from(match[1].trim());
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

function jsonRpcError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      throw Object.assign(new Error("Request body too large"), { status: 413 });
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

export interface HttpServerHandle {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

export async function startHttpServer(
  options: HttpServerOptions,
  createServer: (era: "modern" | "legacy") => McpServer,
  info: { version: string; runtime?: ToolRuntime },
): Promise<HttpServerHandle> {
  if (options.oauth && (options.authToken || !options.stateless)) throw new Error("Use stateless HTTP and one access mode for OAuth.");
  const oauth = options.oauth && await oauthAccess(options.oauth);
  const documents = publicDocuments(options.publicUrl, info.version, Boolean(options.authToken));
  positiveInteger(options.maxSessions, "maxSessions");
  const idleMs = positiveInteger(options.sessionIdleTimeoutMs ?? 900000, "sessionIdleTimeoutMs");
  const shutdownMs = positiveInteger(options.shutdownTimeoutMs ?? 10_000, "shutdownTimeoutMs");
  if (shutdownMs > 2_147_483_647) throw new Error("MCP_SHUTDOWN_TIMEOUT_MS must not exceed 2147483647.");
  type Activity = { lastUsed: number; active: number };
  const streamable = new Map<string, { server: McpServer; transport: NodeStreamableHTTPServerTransport } & Activity>();
  const legacy = new Map<string, { server: McpServer; transport: SSEServerTransport } & Activity>();
  const servers = new Set<McpServer>();
  const makeServer = () => { const server = createServer("legacy"); servers.add(server); return server; };
  // A failed or partial SDK handshake may never call transport.onclose.
  async function discard(server: McpServer) {
    servers.delete(server);
    try { await server.close(); }
    catch { /* Keep the original result or connection error. */ }
  }
  // Only this SDK entry understands the 2026 envelope, per-request cancellation and subscriptions.
  // It owns (and closes) the per-request servers. Never share a sessionful instance with it.
  const scope = randomUUID();
  const tasks = new ReadTasks();
  const subscriptionsByRequest = new WeakMap<Request, McpServer>();
  const modern = createMcpHandler(({ requestInfo }) => {
    const server = createServer("modern");
    if (requestInfo?.headers.get("mcp-method") === "subscriptions/listen") subscriptionsByRequest.set(requestInfo, server);
    useHttpTasks(server, tasks);
    setHttpInputScope(server, scope);
    useHttpPublisher(server, uri => modern.notify.resourceUpdated(uri));
    return server;
  }, {
    legacy: "reject", maxRequestBodySize: MAX_BODY_BYTES, maxSubscriptions: options.maxSessions,
  });
  const modernHandler = toNodeHandler(withTaskNotifications(modern, subscriptionsByRequest), { maxRequestBodySize: MAX_BODY_BYTES });
  const exchanges = new Set<Promise<void>>();
  let subscriptions = 0;
  let pending = 0;
  let requests = 0;
  let closing: Promise<void> | undefined;
  let expired = 0;
  let rejected = 0;
  // A listener must not consume the last slot needed to make the request it is watching.
  const sessionCount = () => streamable.size + legacy.size + pending + requests + exchanges.size;

  const httpServer = http.createServer(async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.once("finish", () => {
        if (closing) setImmediate(() => httpServer.closeIdleConnections());
      });
      if (closing) return jsonRpcError(res, 503, "Server shutting down");
      // 1. Host header (DNS rebinding protection)
      if (!hostAllowed(req.headers.host, options.allowedHosts)) {
        sendJson(res, 403, { error: "Host not allowed" });
        return;
      }

      // 2. Origin (browser callers). Non-browser MCP clients send no Origin header.
      res.setHeader("Vary", "Origin");
      const origin = req.headers.origin;
      if (origin) {
        if (!options.allowedOrigins.includes(origin)) {
          sendJson(res, 403, { error: "Origin not allowed" });
          return;
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, mcp-protocol-version, www-authenticate, etag");
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, If-None-Match, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, mcp-param-content-version, last-event-id",
        }).end();
        return;
      }

      const url = new URL(req.url || "/", "http://localhost");

      // 3. Optional public discovery and liveness. Host and Origin checks still apply.
      const document = documents?.get(url.pathname);
      if (document && (req.method === "GET" || req.method === "HEAD")) return document(req, res);
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { status: "ok", server: "fusebase-mcp", version: info.version });
        return;
      }

      if (oauth && url.pathname === oauth.path && (req.method === "GET" || req.method === "HEAD")) {
        return sendJson(res, 200, oauth.metadata, { "Cache-Control": "public, max-age=300" });
      }

      // 4. Authentication. The v2 Node adapter passes req.auth through to each request context.
      if (oauth) {
        const result = await oauth.authenticate(req.headers.authorization);
        if (result instanceof Response) {
          res.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text());
          return;
        }
        if (closing || res.destroyed) return jsonRpcError(res, 503, "Server shutting down");
        Object.assign(req, { auth: result });
        // A stream cannot renew its own authorization. Reconnect with a fresh token.
        const remaining = result.expiresAt! * 1000 - Date.now();
        if (remaining <= 0) return sendJson(res, 401, { error: "invalid_token" });
        const expiry = setTimeout(() => res.destroy(), Math.min(remaining, 2_147_483_647)).unref();
        res.once("close", () => clearTimeout(expiry));
      } else if (options.authToken && !tokenMatches(req.headers.authorization, options.authToken)) {
        sendJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": 'Bearer realm="fusebase-mcp"' });
        return;
      }

      if (req.method === "GET" && url.pathname === "/ready") {
        const ready = sessionCount() < options.maxSessions && !info.runtime?.atCapacity();
        return sendJson(res, ready ? 200 : 503, { status: ready ? "ready" : "at_capacity" });
      }
      if (req.method === "GET" && url.pathname === "/metrics") {
        const metrics = [
          "# TYPE fusebase_mcp_sessions gauge",
          `fusebase_mcp_sessions{transport="streamable"} ${streamable.size}`,
          `fusebase_mcp_sessions{transport="sse"} ${legacy.size}`,
          `fusebase_mcp_sessions{transport="pending"} ${pending}`,
          `fusebase_mcp_sessions{transport="stateless"} ${requests}`,
          `fusebase_mcp_sessions{transport="modern"} ${exchanges.size}`,
          `fusebase_mcp_sessions{transport="subscription"} ${subscriptions}`,
          "# TYPE fusebase_mcp_session_limit gauge", `fusebase_mcp_session_limit ${options.maxSessions}`,
          "# TYPE fusebase_mcp_sessions_expired_total counter", `fusebase_mcp_sessions_expired_total ${expired}`,
          "# TYPE fusebase_mcp_sessions_rejected_total counter", `fusebase_mcp_sessions_rejected_total ${rejected}`,
        ];
        const calls = info.runtime?.snapshot();
        if (calls) metrics.push(
          "# TYPE fusebase_mcp_active_tools gauge", `fusebase_mcp_active_tools ${calls.active}`,
          "# TYPE fusebase_mcp_tool_calls_total counter",
          ...(["success", "error", "busy", "cancelled"] as const).map(outcome =>
            `fusebase_mcp_tool_calls_total{outcome="${outcome}"} ${calls[outcome]}`),
        );
        if (info.runtime) metrics.push(
          "# TYPE fusebase_mcp_tool_inputs_total counter",
          ...Object.entries(info.runtime.inputSnapshot()).map(([outcome, count]) =>
            `fusebase_mcp_tool_inputs_total{outcome="${outcome}"} ${count}`),
        );
        for (const [key, metric] of [["resource_read", "resource_reads"], ["prompt_get", "prompt_gets"], ["event_poll", "event_polls"]] as const) {
          const stats = info.runtime?.snapshot(key);
          if (stats) metrics.push(
            `# TYPE fusebase_mcp_active_${metric} gauge`, `fusebase_mcp_active_${metric} ${stats.active}`,
            `# TYPE fusebase_mcp_${metric}_total counter`,
            ...(["success", "error", "busy", "cancelled"] as const).map(outcome =>
              `fusebase_mcp_${metric}_total{outcome="${outcome}"} ${stats[outcome]}`),
          );
        }
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" }).end(metrics.join("\n") + "\n");
        return;
      }

      if (options.stateless && url.pathname !== "/mcp") return sendJson(res, 404, { error: "Not found" });

      if (url.pathname === "/mcp") {
        const sessionId = req.headers["mcp-session-id"];
        if (options.stateless && sessionId !== undefined) return jsonRpcError(res, 404, "Session not found. Initialize without a session ID.");
        if (req.method !== "POST" && (options.stateless || !sessionId)) {
          return sendJson(res, 405, { error: "Use POST /mcp" }, { Allow: "POST" });
        }
        // Keep an independent listener budget even when a regular POST occupies the last
        // request slot. Always check the decoded method again after parsing the bounded body.
        if (options.stateless && req.headers["mcp-method"] !== "subscriptions/listen" && sessionCount() >= options.maxSessions) {
          rejected++;
          return jsonRpcError(res, 503, "Too many concurrent requests");
        }
        // Parse once behind the same size limit for both protocol families. Classification
        // includes malformed modern requests so they receive the SDK's protocol errors.
        const body = req.method === "POST" ? await readJsonBody(req) : undefined;
        if (Array.isArray(body)) return jsonRpcError(res, 400, "Use a separate POST for each MCP message");
        const modernRequest = req.method === "POST" && !await isLegacyRequest(await toWebRequest(req, body), body);
        if (closing) return jsonRpcError(res, 503, "Server shutting down");

        if (modernRequest) {
          const error = eventHeaderError(body, req.headers["mcp-name"]);
          if (error) return sendJson(res, 400, error);
          const listen = typeof body === "object" && body !== null && "method" in body && body.method === "subscriptions/listen";
          if ((listen ? subscriptions : sessionCount()) >= options.maxSessions) {
            rejected++;
            return jsonRpcError(res, 503, listen ? "Too many subscriptions" : "Too many concurrent requests");
          }
          const exchange = modernHandler(req, res, body);
          if (listen) subscriptions++;
          else exchanges.add(exchange);
          try { await exchange; }
          finally {
            if (listen) subscriptions--;
            else exchanges.delete(exchange);
          }
          return;
        }

        // Keep JSON-only replies for explicitly stateless 2025 clients.
        if (options.stateless) {
          if (sessionCount() >= options.maxSessions) { rejected++; return jsonRpcError(res, 503, "Too many concurrent requests"); }
          const server = makeServer();
          requests++;
          try {
            const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            await server.connect(transport);
            await transport.handleRequest(req, res, body);
          } finally {
            await discard(server);
            requests--;
          }
          return;
        }

        if (typeof sessionId === "string") {
          const session = streamable.get(sessionId);
          if (!session) return jsonRpcError(res, 404, "Session not found");
          session.lastUsed = Date.now();
          session.active++;
          try { await session.transport.handleRequest(req, res, body); }
          finally { session.active--; session.lastUsed = Date.now(); }
          return;
        }
        if (!isInitializeRequest(body)) return jsonRpcError(res, 400, "First request must be initialize");
        if (sessionCount() >= options.maxSessions) { rejected++; return jsonRpcError(res, 503, "Too many sessions"); }

        const server = makeServer();
        let reserved = true;
        const transport: NodeStreamableHTTPServerTransport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            if (reserved) { pending--; reserved = false; }
            streamable.set(id, { server, transport, lastUsed: Date.now(), active: 1 });
          },
        });
        transport.onclose = () => {
          servers.delete(server);
          if (transport.sessionId) streamable.delete(transport.sessionId);
        };
        pending++;
        try {
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
          const current = transport.sessionId ? streamable.get(transport.sessionId) : undefined;
          if (current) { current.active = 0; current.lastUsed = Date.now(); }
          else await discard(server);
        } catch (error) {
          if (transport.sessionId) streamable.delete(transport.sessionId);
          await discard(server);
          throw error;
        }
        finally { if (reserved) pending--; }
        return;
      }

      // 6. Legacy SSE
      if (req.method === "GET" && url.pathname === "/sse") {
        if (sessionCount() >= options.maxSessions) { rejected++; return jsonRpcError(res, 503, "Too many sessions"); }
        const transport = new SSEServerTransport("/message", res);
        const server = makeServer();
        legacy.set(transport.sessionId, { server, transport, lastUsed: Date.now(), active: 0 });
        transport.onclose = () => {
          servers.delete(server);
          legacy.delete(transport.sessionId);
        };
        try { await server.connect(transport); }
        catch (error) { legacy.delete(transport.sessionId); await discard(server); throw error; }
        return;
      }
      if (req.method === "POST" && url.pathname === "/message") {
        const session = legacy.get(url.searchParams.get("sessionId") || "");
        if (!session) return jsonRpcError(res, 404, "Session not found");
        session.active++;
        try { await session.transport.handlePostMessage(req, res); }
        finally { session.active--; session.lastUsed = Date.now(); }
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = (err as { status?: number }).status || 500;
      console.error(`[fusebase] HTTP ${req.method} ${redactDiagnosticUrl(req.url || "/")} failed: ${publicErrorMessage(err)}`);
      if (!res.headersSent) jsonRpcError(res, status, status === 500 ? "Internal server error" : publicErrorMessage(err));
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => resolve());
  });
  const reaper = options.stateless ? undefined : setInterval(() => {
    for (const sessions of [streamable, legacy]) {
      for (const [id, session] of sessions) {
        const tools = toolActivity(session.server);
        if (!session.active && !tools.active && Date.now() - Math.max(session.lastUsed, tools.lastFinished) >= idleMs) {
          expired++;
          sessions.delete(id);
          void discard(session.server);
        }
      }
    }
  }, Math.min(idleMs, 1000));
  reaper?.unref();
  const port = (httpServer.address() as { port: number }).port;

  async function drain() {
    clearInterval(reaper);
    tasks.close();
    let force: ReturnType<typeof setTimeout> | undefined;
    const stopped = new Promise<void>(resolve => httpServer.close(() => resolve()));
    const deadline = new Promise<void>(resolve => {
      force = setTimeout(() => {
        httpServer.closeAllConnections();
        void modern.close().catch(() => {});
        for (const server of servers) void discard(server);
        resolve();
      }, shutdownMs);
      force.unref();
    });
    const finish = async () => {
      // Drain finite calls before closing the SDK handler. Listen streams end on close().
      await Promise.allSettled(exchanges);
      await modern.close();
      // Stateless transports close in their request's finally block after the JSON result is delivered.
      if (options.stateless) return stopped;
      await Promise.all([...servers].map(async server => {
        await whenToolsIdle(server);
        // Give the SDK a turn to flush the final tool result before closing its transport.
        await new Promise<void>(resolve => setImmediate(resolve));
        await discard(server);
      }));
      httpServer.closeIdleConnections();
      await stopped;
    };
    try { await Promise.race([finish(), deadline]); }
    finally {
      clearTimeout(force);
      streamable.clear();
      legacy.clear();
      servers.clear();
    }
  }

  return { server: httpServer, port, close: () => closing ??= drain() };
}
