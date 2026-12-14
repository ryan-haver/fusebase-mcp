/** Offline browser and CLI boundary tests. No machine credentials or sign-in services. */
import { it, vi, afterEach } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
const stubs = vi.hoisted(() => ({
  browser: vi.fn(),
  save: vi.fn(),
  savedToken: vi.fn(),
  stop: vi.fn(),
  store: null,
  fresh: vi.fn(),
  cli: vi.fn(),
  path: new Set(),
  identity: vi.fn(),
}));
vi.mock("playwright", () => ({ chromium: { launchPersistentContext: stubs.browser } }));
vi.mock("../../src/crypto.js", async (load) => ({
  ...(await load()),
  loadCredentialStore: () => stubs.store,
  saveEncryptedCookie: stubs.save,
  saveEncryptedToken: stubs.savedToken,
  isEncryptedCookieFresh: stubs.fresh,
}));
vi.mock("../../src/proxy-relay.js", () => ({
  startProxyRelay: async () => ({ port: 12345, stop: stubs.stop, username: "local", password: "offline" }),
}));
vi.mock("../../src/gate-bridge.js", () => ({
  FusebaseGateBridge: class {
    hasGate = true;
    hasDashboards = true;
    getIdentity = stubs.identity;
  },
}));
vi.mock("node:child_process", async (load) => ({
  ...(await load()),
  execSync: stubs.cli,
  spawn: () => {
    throw Error("no processes");
  },
}));
vi.mock("node:fs", async (load) => ({ ...(await load()), existsSync: (f) => stubs.path.has(f) }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
import { scratch } from "./scratch.mjs";
const art = scratch("setup");
const host = "example.invalid";
function isolate() {
  const messages = [];
  for (const k of Object.keys(process.env))
    if (/^(FUSEBASE_|MCP_|OP_|DASHBOARDS_MCP_|GATE_MCP_)/.test(k) && k !== "FUSEBASE_TEST_ARTIFACT_DIR")
      vi.stubEnv(k, undefined);
  vi.stubEnv("FUSEBASE_NO_DOTENV", "1");
  vi.stubEnv("FUSEBASE_DATA_DIR", art);
  vi.stubGlobal("fetch", () => {
    throw Error("network disabled");
  });
  vi.spyOn(console, "error").mockImplementation((...args) => messages.push(args.join(" ")));
  vi.spyOn(console, "log").mockImplementation((...args) => messages.push(args.join(" ")));
  return messages;
}
it("handles the direct authentication CLI help entry point without starting a browser", async () => {
  const file = fileURLToPath(new URL("../../src/auth.ts", import.meta.url));
  const messages = isolate();
  const argv = process.argv;
  const before = stubs.browser.mock.calls.length;
  stubs.path.add(file);
  try {
    process.argv = ["node", file, "--help"];
    vi.resetModules();
    await import("../../src/auth.js");
    assert.match(messages.join(" "), /--from-env/);
    assert.equal(stubs.browser.mock.calls.length, before);
  } finally {
    stubs.path.delete(file);
    process.argv = argv;
    vi.resetModules();
  }
});

it("covers setup prompts, cancellation, cleanup and status with an in-memory browser", async () => {
  assert.equal((await import("playwright")).chromium.launchPersistentContext, stubs.browser);
  const messages = isolate();
  const { main, runAuth, refreshCookies, isCookieFresh } = await import("../../src/auth.js");
  await main(["--help"]);
  await assert.rejects(main(["--profile", ""]), /Missing profile name/);
  assert(messages.join(" ").includes("--from-env"));
  await assert.rejects(main(["--no-proxy"]), /FUSEBASE_HOST/);
  await assert.rejects(main(["--auto"]), /named/);
  await assert.rejects(main(["--profile", "demo", "--auto"]), /No credentials/);
  await assert.rejects(main(["--from-env"]), /No FuseBase tokens/);
  const layout = { waitFor: vi.fn(), fill: vi.fn(), click: vi.fn() };
  let screen = "/auth",
    missing = false;
  const ui = {
    url: () => screen,
    goto: vi.fn(),
    waitForTimeout: vi.fn(),
    locator: () => ({ first: () => layout }),
    waitForURL: async (f) => {
      assert(f("https://example.invalid/home"));
      assert(!f("https://example.invalid/auth"));
    },
  };
  const closed = vi.fn();
  const browser = {
    pages: () => [],
    newPage: async () => ui,
    close: closed,
    cookies: async () => (missing ? [] : [{ name: "sample", value: "offline-placeholder", domain: host, expires: 0 }]),
  };
  stubs.browser.mockResolvedValue(browser);
  await main(["--host", host, "--no-proxy"]);
  assert.equal(stubs.save.mock.calls.length, 1);
  assert.equal(stubs.save.mock.calls[0][1].cookieCount, 1);
  assert.equal(layout.fill.mock.calls.length, 0);
  stubs.store = {
    host,
    credentials: { demo: { email: "qa@example.invalid", password: "offline-placeholder" } },
    proxy: { server: "http://127.0.0.1:1" },
  };
  await main(["--profile", "demo", "--auto"]);
  assert.equal(layout.fill.mock.calls.length, 2);
  assert.equal(layout.click.mock.calls.length, 1);
  assert.equal(stubs.stop.mock.calls.length, 1);
  assert.equal(stubs.save.mock.calls[1][2], "demo");
  screen = "/dashboard";
  browser.pages = () => [ui];
  await refreshCookies({ host, headless: true, profile: "demo" });
  assert.equal(closed.mock.calls.length, 3);
  stubs.fresh.mockReturnValueOnce(true).mockImplementationOnce(() => {
    throw Error("not available");
  });
  assert.equal(await isCookieFresh("demo"), true);
  assert.equal(await isCookieFresh("demo"), false);
  assert(!messages.join(" ").includes("offline-placeholder"));
  missing = true;
  const native = setTimeout;
  vi.stubGlobal("setTimeout", (fn, delay, ...args) => native(fn, delay === 5000 ? 0 : delay, ...args));
  await assert.rejects(refreshCookies({ host }), /failed after 3 attempts/);
  assert.equal(closed.mock.calls.length, 6);
  assert.equal(stubs.save.mock.calls.length, 3);
  stubs.identity.mockResolvedValue({ orgId: "test-org", orgDomain: host });
  vi.stubEnv("FUSEBASE_GATE_TOKEN", "offline-placeholder");
  await main(["--from-env", "--profile", "demo"]);
  assert.equal(stubs.savedToken.mock.calls.length, 1);
  assert.equal(stubs.savedToken.mock.calls[0][0].orgId, "test-org");
  assert(!messages.join(" ").includes("offline-placeholder"));
  const oldArgs = process.argv,
    oldExit = process.exitCode;
  try {
    process.argv = ["node", "offline", "--unsupported"];
    await runAuth();
    assert.equal(process.exitCode, 1);
  } finally {
    process.argv = oldArgs;
    process.exitCode = oldExit;
  }
});
it("tests local CLI discovery and unavailable or malformed status replies", async () => {
  isolate();
  assert.equal((await import("node:child_process")).execSync, stubs.cli);
  const { FusebaseCliManager: CLI } = await import("../../src/cli-manager.js");
  const install = path.join(process.env.FUSEBASE_DATA_DIR, "programs");
  vi.stubEnv("ProgramFiles", install);
  vi.stubEnv("LOCALAPPDATA", install);
  stubs.cli.mockImplementation(() => {
    throw Error("not installed");
  });
  assert.equal((await CLI.getStatus()).installed, false);
  const file =
    process.platform === "win32" ? path.join(install, "FuseBase CLI", "fusebase.exe") : "/usr/local/bin/fusebase";
  stubs.path.add(file);
  assert.equal(CLI.getCliPath(), file);
  assert.equal(CLI.getCliPath(), file);
  stubs.path.clear();
  const fallback = path.join(install, "cli-from-path");
  stubs.path.add(fallback);
  stubs.cli.mockReturnValue(fallback + "\n");
  assert.equal(CLI.getCliPath(), fallback);
  const shell = vi.spyOn(CLI, "executeCommand").mockRejectedValue(Error("unavailable"));
  const partial = await CLI.getStatus();
  assert.equal(partial.version, "installed");
  assert.equal(partial.authenticated, false);
  shell
    .mockResolvedValueOnce({ success: true, stdout: "FuseBase CLI 1.2.3\nlauncher" })
    .mockResolvedValueOnce({ success: true, stdout: '[{"id":"demo","title":"Offline"}]' });
  const success = await CLI.getStatus();
  assert.equal(success.version, "1.2.3");
  assert.equal(success.organizations[0].title, "Offline");
  shell.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true, stdout: "malformed" });
  assert.equal((await CLI.getStatus()).authenticated, false);
});
