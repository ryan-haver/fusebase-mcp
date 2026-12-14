/** Deterministic HTTP scheduling tests. Real loopback transports are covered by tests/unit/http-server.test.ts. */
import { beforeEach, afterEach, it, vi } from "vitest";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";

const mock = vi.hoisted(() => ({
  createServer: vi.fn(),
  authenticate: vi.fn(),
  handler: vi.fn(),
  modernClose: vi.fn(),
  handle: vi.fn(),
  legacy: vi.fn(),
}));
vi.mock("node:http", async (load) => ({ ...(await load()), createServer: mock.createServer }));
vi.mock("../../src/oauth.js", async (load) => ({
  ...(await load()),
  oauthAccess: async () => ({ authenticate: mock.authenticate }),
}));
vi.mock("@modelcontextprotocol/server", async (load) => ({
  ...(await load()),
  createMcpHandler: () => ({ close: mock.modernClose }),
  isLegacyRequest: mock.legacy,
}));
vi.mock("@modelcontextprotocol/node", async (load) => ({
  ...(await load()),
  toWebRequest: () => new globalThis.Request("http://localhost/mcp"),
  toNodeHandler: () => mock.handler,
  NodeStreamableHTTPServerTransport: class {
    constructor(options) {
      this.options = options;
    }
    handleRequest(req, res, body) {
      return mock.handle(this, req, res, body);
    }
  },
}));
vi.mock("@modelcontextprotocol/server-legacy/sse", () => ({
  SSEServerTransport: class {
    sessionId = "listen";
  },
}));
import { resolveHttpOptions, startHttpServer } from "../../src/http-server.js";
let listener, api, server, http;
const init = {
  jsonrpc: "2.0",
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "qa", version: "1" } },
  id: 1,
};
const base = () => ({
  ...resolveHttpOptions([], {}),
  maxSessions: 1,
  port: 0,
  shutdownTimeoutMs: 50,
  sessionIdleTimeoutMs: 20,
});
const start = async (overrides) => {
  api = await startHttpServer({ ...base(), ...overrides }, () => server, { version: "fixture" });
};
function request(url, { headers = {}, method = "GET", body = init } = {}) {
  const req = {
    url,
    method,
    headers: { host: "localhost", ...headers },
    async *iterator() {
      yield Buffer.from(JSON.stringify(body));
    },
  };
  const res = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    writeHead: vi.fn(function (status) {
      this.status = status;
      return this;
    }),
    end: vi.fn(function (data) {
      this.body = data;
      this.emit("finish");
      this.emit("close");
    }),
    destroy: vi.fn(function () {
      this.destroyed = true;
      this.emit("close");
    }),
  });
  const ready = listener(req, res);
  return { ready, res };
}
async function call(url, params) {
  const { ready, res } = request(url, params);
  await ready;
  return res;
}
beforeEach(() => {
  assert.equal(createServer, mock.createServer);
  vi.useFakeTimers();
  for (const stub of Object.values(mock)) stub.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  http = Object.assign(new EventEmitter(), {
    listen: vi.fn((port, host, cb) => cb()),
    address: () => ({ port: 1234 }),
    close: vi.fn((cb) => cb()),
    closeIdleConnections: vi.fn(),
    closeAllConnections: vi.fn(),
  });
  mock.createServer.mockImplementation((fn) => {
    listener = fn;
    return http;
  });
  server = { connect: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  mock.legacy.mockResolvedValue(true);
  mock.modernClose.mockResolvedValue();
  mock.handler.mockResolvedValue();
  mock.handle.mockResolvedValue();
});
afterEach(async () => {
  if (api) {
    const close = api.close();
    await vi.advanceTimersByTimeAsync(75);
    await close;
  }
  api = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("checks startup invariants, invalid origins, allowed hosts and static-token policy", async () => {
  assert.throws(() => resolveHttpOptions([], { MCP_ALLOWED_ORIGINS: "https://[" }), /exact HTTP/);
  await assert.rejects(start({ oauth: {} }), /stateless/);
  await assert.rejects(start({ shutdownTimeoutMs: 2147483648 }), /must not exceed/);
  const token = "synthetic-sandbox-example";
  const options = resolveHttpOptions([], { MCP_AUTH_TOKEN: token, MCP_ALLOWED_HOSTS: "*" });
  await start(options);
  assert.equal((await call("/ready")).status, 401);
  assert.equal((await call("/ready", { headers: { authorization: "Bearer " + token } })).status, 200);
});
it("rejects missing hosts and requests for absent sessions", async () => {
  await start();
  assert.equal((await call("/health", { headers: { host: undefined } })).status, 403);
  assert.equal((await call("/mcp", { headers: { "mcp-session-id": "gone" } })).status, 404);
  assert.equal((await call("/message", { method: "POST" })).status, 404);
  assert.equal(server.connect.mock.calls.length, 0);
});
it.each(["/mcp", "/sse"])("releases capacity on failed %s startup even if server shutdown fails", async (path) => {
  await start();
  server.connect.mockRejectedValueOnce(Error("partial start"));
  server.close.mockRejectedValueOnce(Error("partial close"));
  const failed = await call(path, { method: path === "/sse" ? "GET" : "POST" });
  assert.equal(failed.status, 500);
  assert.equal((await call("/ready")).status, 200);
  const closed = api.close();
  await vi.advanceTimersByTimeAsync(55);
  await closed;
  assert.equal(server.close.mock.calls.length, 1);
});
it("releases a reservation when the SDK leaves initialization incomplete or fails after assigning an ID", async () => {
  await start();
  const post = () => call("/mcp", { method: "POST" });
  await post();
  assert.equal((await call("/ready")).status, 200);
  mock.handle.mockImplementationOnce(async (t) => {
    t.sessionId = "allocated";
    t.options.onsessioninitialized(t.sessionId);
    throw Error("interrupted");
  });
  assert.equal((await post()).status, 500);
  assert.equal((await call("/ready")).status, 200);
  assert.equal(server.close.mock.calls.length, 2);
});
it("reaps idle sessions and independently limits active SSE sessions", async () => {
  await start();
  await call("/sse");
  assert.equal((await call("/sse")).status, 503);
  assert.equal((await call("/ready")).status, 503);
  server.close.mockRejectedValueOnce(Error("already closed"));
  await vi.advanceTimersByTimeAsync(21);
  assert.equal((await call("/ready")).status, 200);
  assert.equal(server.close.mock.calls.length, 1);
});
it("also closes a legacy session if a modern exchange stalls the graceful shutdown", async () => {
  await start({ maxSessions: 2 });
  await call("/sse");
  const suspended = Promise.withResolvers();
  mock.legacy.mockResolvedValueOnce(false);
  mock.handler.mockReturnValueOnce(suspended.promise);
  const exchange = call("/mcp", { method: "POST" });
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(mock.handler.mock.calls.length, 1);
  const stop = api.close();
  await vi.advanceTimersByTimeAsync(51);
  await stop;
  assert.equal(server.close.mock.calls.length, 1);
  assert.equal(http.closeAllConnections.mock.calls.length, 1);
  suspended.resolve();
  await exchange;
});

it("bounds shutdown while a client refuses to close and stops new requests during drain", async () => {
  await start();
  await call("/sse");
  http.close.mockImplementationOnce(() => {});
  const stuck = Promise.withResolvers();
  server.close.mockImplementationOnce(() => stuck.promise);
  const stop = api.close();
  assert.equal(api.close(), stop);
  assert.equal((await call("/health")).status, 503);
  mock.modernClose.mockRejectedValueOnce(Error("already closed"));
  await vi.advanceTimersByTimeAsync(51);
  await stop;
  assert.equal(http.closeAllConnections.mock.calls.length, 1);
  stuck.resolve();
});
it("rejects requests which were still being classified when shutdown started", async () => {
  await start();
  const state = Promise.withResolvers();
  mock.legacy.mockReturnValueOnce(state.promise);
  const incoming = request("/mcp", { method: "POST" });
  await vi.advanceTimersByTimeAsync(1);
  const stop = api.close();
  state.resolve(true);
  await incoming.ready;
  assert.equal(incoming.res.status, 503);
  await vi.advanceTimersByTimeAsync(51);
  await stop;
  assert.equal(server.connect.mock.calls.length, 0);
});
it("respects capacity at the second check for simultaneous stateless calls", async () => {
  await start({ stateless: true });
  const pending = Promise.withResolvers();
  mock.handle.mockReturnValueOnce(pending.promise);
  const first = request("/mcp", { method: "POST" });
  const second = request("/mcp", { method: "POST" });
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(second.res.status, 503);
  server.close.mockRejectedValueOnce(Error("transport closed"));
  pending.resolve();
  await Promise.all([first.ready, second.ready]);
  assert.equal((await call("/ready")).status, 200);
});
it("checks expiry after asynchronous verification and closes long reads at expiry", async () => {
  await start({ stateless: true, oauth: {} });
  mock.authenticate.mockResolvedValueOnce({ expiresAt: Date.now() / 1000 });
  assert.equal((await call("/ready")).status, 401);
  const pending = Promise.withResolvers();
  mock.handle.mockReturnValueOnce(pending.promise);
  mock.authenticate.mockResolvedValueOnce({ expiresAt: (Date.now() + 10) / 1000 });
  const read = request("/mcp", { method: "POST" });
  await vi.advanceTimersByTimeAsync(20);
  assert.equal(read.res.destroy.mock.calls.length, 1);
  pending.resolve();
  await read.ready;
});
it("does not start a call if shutdown began while verifying the request", async () => {
  await start({ stateless: true, oauth: {} });
  const state = Promise.withResolvers();
  mock.authenticate.mockReturnValueOnce(state.promise);
  const incoming = request("/ready");
  const stop = api.close();
  state.resolve({ expiresAt: Date.now() / 1000 + 20 });
  await incoming.ready;
  assert.equal(incoming.res.status, 503);
  await stop;
});
