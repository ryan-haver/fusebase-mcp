import { it, vi } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import { scratch as testDirectory } from "./scratch.mjs";
const events = vi.hoisted(() => ({
  catalog: [],
  closed: vi.fn(),
  stopRelay: vi.fn(),
  setProxy: vi.fn(),
  data: undefined,
  handler: null,
  http: null,
}));
vi.mock("../../src/http-server.js", async (load) => {
  const original = await load();
  return {
    ...original,
    startHttpServer: async (opts, provider, context) => {
      events.http = { opts, provider, context };
      return { port: 13333, close: async () => events.closed() };
    },
  };
});
vi.mock("../../src/crypto.js", async (load) => ({ ...(await load()), loadCredentialStore: () => events.data }));
vi.mock("../../src/client-factory.js", () => ({
  clientProvider: () => () => {
    throw Error("no backend allowed");
  },
  setProxyRelayUrl: events.setProxy,
}));
vi.mock("../../src/proxy-relay.js", () => ({
  startProxyRelay: async () => ({ url: "http://127.0.0.1:1", stop: events.stopRelay }),
}));
vi.mock("@modelcontextprotocol/server/stdio", () => ({
  StdioServerTransport: class LocalTransport {
    constructor(i, o, c) {
      events.opts = c;
    }
  },
  serveStdio: (provider, options) => {
    events.handler = { provider, options };
    return { close: async () => events.closed() };
  },
}));
const scratch = testDirectory("launch");
async function run(transport, flags, env, withProxy, stalledClose = false) {
  const original = { argv: process.argv, code: process.exitCode, stdin: process.stdin.listeners("end") };
  const log = [],
    exits = [],
    processHooks = {},
    stdinHooks = {};
  for (const k of Object.keys(process.env))
    if (/^(FUSEBASE_|MCP_|DASHBOARDS_MCP_|GATE_MCP_|OP_|PORT$)/.test(k) && k !== "FUSEBASE_TEST_ARTIFACT_DIR")
      vi.stubEnv(k, undefined);
  vi.stubEnv("FUSEBASE_DATA_DIR", scratch);
  vi.stubEnv("FUSEBASE_GUIDES_DIR", path.join(scratch, "no-guides"));
  vi.stubEnv("FUSEBASE_NO_DOTENV", "1");
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  events.data = withProxy ? { proxy: { server: "http://127.0.0.1:1" } } : undefined;
  events.handler = null;
  events.http = null;
  events.closed.mockClear();
  events.stopRelay.mockClear();
  events.setProxy.mockClear();
  const oldOnce = process.once.bind(process),
    oldInput = process.stdin.once.bind(process.stdin);
  vi.spyOn(process, "once").mockImplementation((name, fn) => {
    if (name === "SIGTERM" || name === "SIGINT" || (name === "exit" && fn === events.stopRelay)) {
      processHooks[name] = fn;
      return process;
    }
    return oldOnce(name, fn);
  });
  vi.spyOn(process.stdin, "once").mockImplementation((name, fn) => {
    if (name === "end") {
      stdinHooks[name] = fn;
      return process.stdin;
    }
    return oldInput(name, fn);
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    exits.push(code);
  });
  vi.spyOn(console, "error").mockImplementation((...args) => log.push(args.join(" ")));
  vi.stubGlobal("fetch", async () => {
    throw Error("unexpected request");
  });
  try {
    process.argv = ["node", "dist/index.js", "--transport", transport, ...flags];
    vi.resetModules();
    await import("../../src/index.js");
    await vi.waitFor(
      () =>
        assert(
          (processHooks.SIGTERM &&
            log.some((x) => x.includes("server running on stdio") || x.includes("server listening on"))) ||
            exits.length,
          log.join(" "),
        ),
      { interval: 10, timeout: 4500 },
    );
    assert.equal(exits.length, 0, log.join(" "));
    assert.equal(typeof processHooks.SIGINT, "function");
    if (transport === "http") {
      const { provider, context } = events.http;
      const sessions = ["modern", "modern", "legacy", "legacy"].map((era) => provider(era));
      assert.equal(new Set(sessions).size, 4);
      if (env.FUSEBASE_AUDIT_LOG) {
        context.runtime.logInput("search_pages", "blocked");
        assert(log.some((x) => x.includes('"tool_input"')));
      }
      assert(log.some((x) => x.includes("/mcp")));
      processHooks.SIGTERM();
      await vi.waitFor(() => assert.deepEqual(exits, [0]), { interval: 10 });
    } else {
      const { provider, options } = events.handler;
      assert.equal(events.opts.maxBufferSize, 48 * 1024 * 1024);
      assert.notEqual(provider({ era: "modern" }), provider({ era: "legacy" }));
      options.onerror(Error("simulated stream failure"));
      assert(log.some((x) => x.includes("simulated stream failure")));
      const drain = Promise.withResolvers();
      if (stalledClose) events.closed.mockImplementationOnce(() => drain.promise);
      stdinHooks.end();
      processHooks.SIGINT();
      await vi.waitFor(() => assert.equal(events.closed.mock.calls.length, 1), { interval: 10 });
      if (stalledClose) {
        await vi.waitFor(() => assert.deepEqual(exits, [1]), { interval: 10 });
        drain.resolve();
        await new Promise((resolve) => globalThis.setImmediate(resolve));
      } else assert.deepEqual(exits, []);
    }
    assert.equal(events.closed.mock.calls.length, 1);
    assert.equal(events.stopRelay.mock.calls.length, withProxy ? 1 : 0);
    if (withProxy) assert.deepEqual(events.setProxy.mock.calls, [["http://127.0.0.1:1"], [undefined]]);
  } finally {
    process.argv = original.argv;
    process.exitCode = original.code;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    assert(original.stdin.every((listener) => process.stdin.listeners("end").includes(listener)));
    assert(!process.stdin.listeners("end").includes(stdinHooks.end));
  }
}
it("initializes and drains both protocol modes without opening real HTTP listeners or relays", async () => {
  await run("stdio", ["--starter"], {}, true);
  await run("http", [], { FUSEBASE_AUDIT_LOG: "true" }, true);
  await run("http", [], { MCP_AUTH_TOKEN: "synthetic-example-do-not-use", MCP_STATELESS: "true" }, false);
});
it("forces a nonzero exit when the stdio transport cannot drain within its deadline", async () => {
  await run("stdio", [], { MCP_SHUTDOWN_TIMEOUT_MS: "15" }, false, true);
});
it("separates stable releases from invalid and unavailable metadata", async () => {
  const { version, versionInfo } = await import("../../src/version.js");
  const base = version.split("-")[0];
  const test = async (response) => {
    vi.stubGlobal("fetch", async (url, init) => {
      assert(String(url).endsWith("/releases/latest"));
      assert.equal(init.redirect, "error");
      return response;
    });
    try {
      return await versionInfo(true);
    } finally {
      vi.unstubAllGlobals();
    }
  };
  for (const [tag, update] of [
    ["v999.0.0", true],
    ["0.1.0", false],
    [base, version.includes("-")],
  ]) {
    const info = await test(Response.json({ tag_name: tag }));
    assert.equal(info.checked, true);
    assert.equal(info.update_available, update);
  }
  for (const response of [
    new Response("bad", { status: 502 }),
    Response.json({ tag_name: "preview" }),
    new Response("no json"),
  ]) {
    const info = await test(response);
    assert.equal(info.checked, false);
    assert.equal(info.update_available, null);
  }
});
