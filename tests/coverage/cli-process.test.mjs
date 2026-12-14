/** No native CLI, subprocesses, or hosted resources. Simulate process events on both platforms. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, it, vi } from "vitest";
import { spawn } from "node:child_process";
const mocks = vi.hoisted(() => ({ spawn: vi.fn(), execSync: vi.fn(), existsSync: vi.fn(), readFileSync: vi.fn() }));
vi.mock("node:child_process", async (load) => ({ ...(await load()), spawn: mocks.spawn, execSync: mocks.execSync }));
vi.mock("node:fs", async (load) => ({
  ...(await load()),
  existsSync: mocks.existsSync,
  readFileSync: mocks.readFileSync,
}));
import { FusebaseCliManager as cli } from "../../src/cli-manager.js";
import { withRequest } from "../../src/request-context.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform");
function asPlatform(value) {
  Object.defineProperty(process, "platform", { ...platform, value });
}
function processFixture() {
  return Object.assign(new EventEmitter(), {
    pid: 111,
    kill: vi.fn(),
    exitCode: null,
    signalCode: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
}
beforeEach(() => {
  assert.equal(spawn, mocks.spawn);
  vi.useFakeTimers();
  vi.stubEnv("FUSEBASE_CLI_ALLOWED_DIRS", "");
  asPlatform("linux");
  cli.cachedPath = null;
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.existsSync.mockImplementation((p) => p === "/usr/local/bin/fusebase");
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  cli.cachedPath = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
it("locates a CLI without a shell lookup, rechecks cached paths and reports a missing installation", async () => {
  assert.equal(cli.getCliPath(), "/usr/local/bin/fusebase");
  assert.equal(cli.getCliPath(), "/usr/local/bin/fusebase");
  assert.equal(mocks.execSync.mock.calls.length, 0);
  mocks.existsSync.mockImplementation((p) => p === "/custom/fusebase");
  mocks.execSync.mockReturnValue("/custom/fusebase\n/extra/fusebase");
  assert.equal(cli.getCliPath(), "/custom/fusebase");
  mocks.existsSync.mockReturnValue(false);
  mocks.execSync.mockReturnValue("");
  assert.equal((await cli.executeCommand("--version")).exitCode, -1);
  assert.match(cli.getInstallCommand(), /install-fusebase.sh/);
  asPlatform("win32");
  vi.stubEnv("ProgramFiles", undefined);
  vi.stubEnv("LOCALAPPDATA", undefined);
  mocks.execSync.mockImplementationOnce(() => {
    throw Error("No result");
  });
  const status = await cli.getStatus();
  assert.equal(status.installed, false);
  assert.match(status.installCommand, /install-fusebase.ps1/);
  mocks.existsSync.mockImplementation((path) => path.endsWith("fusebase.exe"));
  assert.match(cli.getCliPath(), /fusebase.exe$/);
  assert.equal(spawn.mock.calls.length, 0);
});
it("keeps version diagnostics when organization discovery fails", async () => {
  const run = vi.spyOn(cli, "executeCommand");
  for (const answer of [
    { success: false },
    { success: true, stdout: "snapshot" },
    { success: true, stdout: "v1.0.0" },
  ]) {
    run.mockResolvedValueOnce(answer).mockResolvedValueOnce({ success: true, stdout: "{}" });
    const status = await cli.getStatus();
    assert.equal(status.authenticated, false);
    assert.equal(status.version, answer.stdout?.replace(/^v/, "") ?? "installed");
  }
  run.mockRejectedValueOnce(Error("failed")).mockResolvedValueOnce({ success: true, stdout: "invalid" });
  assert.equal((await cli.getStatus()).version, "installed");
});
it.each(["", undefined])("does not infer authentication from missing organization output %j", async (stdout) => {
  vi.spyOn(cli, "executeCommand")
    .mockResolvedValueOnce({ success: true, stdout: "1.2.3" })
    .mockResolvedValueOnce({ success: true, stdout });
  const status = await cli.getStatus();
  assert.equal(status.authenticated, false);
  assert.equal(status.organizations, undefined);
});

it("uses separate argv entries for sidecar options and validates declarations before returning names", async () => {
  const exec = vi.spyOn(cli, "executeCommand").mockResolvedValue({ success: true });
  await cli.listSidecars("app");
  await cli.addSidecar("app", "name", "image", {
    tier: "large",
    port: 3000,
    env: { LABEL: "two words" },
    secrets: ["KEY"],
  });
  await cli.removeSidecar("app", "name");
  assert.deepEqual(exec.mock.calls, [
    ["sidecar", ["list", "--app", "app"], undefined],
    [
      "sidecar",
      [
        "add",
        "--app",
        "app",
        "--name",
        "name",
        "--image",
        "image",
        "--port",
        "3000",
        "--tier",
        "large",
        "--env",
        "LABEL=two words",
        "--secret",
        "KEY",
      ],
      undefined,
    ],
    ["sidecar", ["remove", "--app", "app", "--name", "name"], undefined],
  ]);
  for (const [config, reason] of [
    [{}, /apps array/],
    [{ apps: [{}, null] }, /was not found/],
    [{ apps: [{ id: "a", secrets: {} }] }, /must be an array/],
    [{ apps: [{ id: "a", secrets: [{ value: "private" }] }] }, /key string/],
    [{ apps: [{ path: "a", secrets: [{ key: 3 }] }] }, /key string/],
  ]) {
    mocks.readFileSync.mockReturnValueOnce(JSON.stringify(config));
    const res = await cli.listSecrets("a");
    assert.equal(res.success, false);
    assert.match(res.stderr, reason);
    assert.doesNotMatch(JSON.stringify(res), /private/);
  }
  mocks.readFileSync.mockReturnValueOnce('{"apps":[{"path":"a"}]}');
  assert.deepEqual(JSON.parse((await cli.listSecrets("a")).stdout).secrets, []);
  mocks.readFileSync.mockReturnValueOnce('{"apps":[{"path":"a","secrets":[{"key":"QA","value":"private"}]}]}');
  assert.deepEqual(JSON.parse((await cli.listSecrets("a")).stdout).secrets, [{ key: "QA" }]);
  mocks.readFileSync.mockImplementationOnce(() => {
    throw "unavailable";
  });
  assert.match((await cli.listSecrets("a")).stderr, /Could not read/);
});
it("reports combined stdout and stderr limits and detaches consumers after settlement", async () => {
  const child = processFixture();
  mocks.spawn.mockReturnValueOnce(child);
  const run = cli.executeCommand("remote-logs", []);
  child.stdout.emit("data", Buffer.alloc(4 * 1024 * 1024));
  child.stderr.emit("data", "é");
  const result = await run;
  assert.equal(result.exitCode, -5);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /4 MiB/);
  assert.equal(child.kill.mock.calls.length, 1);
  assert.equal(child.stdout.listenerCount("data"), 0);
  assert.equal(child.stderr.listenerCount("data"), 0);
  assert.equal(vi.getTimerCount(), 0);
  child.emit("error", Error("late error"));
});
it.each(["during startup", "while active"])("stops a CLI operation %s on MCP cancellation", async (when) => {
  const controller = new AbortController();
  const child = processFixture();
  mocks.spawn.mockImplementationOnce(() => {
    if (when === "during startup") controller.abort();
    return child;
  });
  const pending = withRequest({ mcpReq: { signal: controller.signal } }, () =>
    cli.executeCommand("build", [], undefined, 60000),
  );
  if (!controller.signal.aborted) controller.abort();
  const result = await pending;
  assert.equal(result.exitCode, -6);
  assert.equal(child.kill.mock.calls.length, 1);
  assert.equal(vi.getTimerCount(), 0);
});
it("redacts failures and tolerates late events without reporting a successful exit", async () => {
  const child = processFixture();
  mocks.spawn.mockReturnValueOnce(child);
  const pending = cli.executeCommand("build");
  child.stdout.emit("data", "token=sample-value");
  const close = child.listeners("close")[0];
  child.emit("error", Error("password=sample-value"));
  close(0);
  const result = await pending;
  assert.equal(result.exitCode, -3);
  assert.doesNotMatch(JSON.stringify(result), /sample-value/);
  assert.equal(vi.getTimerCount(), 0);
});
it("omits optional flags when requesting default sidecar, secret and runtime log settings", async () => {
  const exec = vi.spyOn(cli, "executeCommand").mockResolvedValue({ success: true });
  await cli.addSidecar("app", "sample", "image");
  await cli.createSecret("app", "KEY");
  await cli.getLogs("app");
  assert.deepEqual(exec.mock.calls, [
    ["sidecar", ["add", "--app", "app", "--name", "sample", "--image", "image"], undefined],
    ["secret", ["create", "--app", "app", "--secret", "KEY"], undefined],
    ["remote-logs", ["runtime", "app"], undefined, 15000],
  ]);
});
it("handles native process cleanup errors without relaunching a command", () => {
  asPlatform("win32");
  vi.stubEnv("SystemRoot", undefined);
  for (const state of [{ pid: undefined }, { exitCode: 0 }, { signalCode: "SIGTERM" }])
    cli.killProcessTree({ ...processFixture(), ...state });
  assert.equal(spawn.mock.calls.length, 0);
  const child = processFixture(),
    killer = processFixture();
  mocks.spawn.mockReturnValueOnce(killer).mockImplementationOnce(() => {
    throw Error("missing");
  });
  cli.killProcessTree(child);
  killer.emit("error", Error("failed"));
  cli.killProcessTree(child);
  assert.equal(child.kill.mock.calls.length, 2);
});
