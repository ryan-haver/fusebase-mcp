/** Only virtual settings, fake process calls and synthetic profiles are used here. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  read: vi.fn(),
  exists: vi.fn(),
  write: vi.fn(),
  list: vi.fn(),
  mkdir: vi.fn(),
  chmod: vi.fn(),
  exec: vi.fn(),
  sdk: vi.fn(),
  variables: vi.fn(),
}));
vi.mock("fs", async (load) => ({
  ...(await load()),
  readFileSync: (file, ...rest) => mock.read(file, ...rest),
  writeFileSync: mock.write,
  readdirSync: mock.list,
  existsSync: mock.exists,
  chmodSync: mock.chmod,
  mkdirSync: mock.mkdir,
}));
vi.mock("child_process", async (load) => ({ ...(await load()), execFileSync: mock.exec }));
vi.mock("@1password/sdk", () => ({ createClient: mock.sdk }));
vi.mock("../../src/version.js", () => ({ version: "1.2.3" }));

import { loadDotEnv, loadDotEnvFiles, loadEnvironment } from "../../src/config.js";
import { opRead } from "../../src/secret-refs.js";
import { getEncryptionKey, resetKeyCache } from "../../src/crypto.js";
import { execFileSync } from "child_process";
import { existsSync, writeFileSync } from "fs";

const platform = Object.getOwnPropertyDescriptor(process, "platform");
beforeEach(() => {
  assert.equal(execFileSync, mock.exec);
  assert.equal(existsSync, mock.exists);
  assert.equal(writeFileSync, mock.write);
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const stub of Object.values(mock)) stub.mockReset();
  mock.exists.mockReturnValue(false);
  mock.list.mockReturnValue([]);
  resetKeyCache();
  vi.stubGlobal("fetch", () => {
    throw Error("no real requests");
  });
  vi.stubEnv("FUSEBASE_SECRET_KEY", "");
  vi.stubEnv("FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN", "");
  vi.stubEnv("FUSEBASE_OP_ENVIRONMENT_ID", "");
  vi.stubEnv("FUSEBASE_OP_ENVIRONMENT_LOADED", undefined);
  vi.stubEnv("FUSEBASE_OP_ACCOUNT", "");
  vi.stubEnv("FUSEBASE_NO_DOTENV", "1");
  vi.stubEnv("FUSEBASE_HOST", undefined);
  vi.stubEnv("FUSEBASE_ORG_ID", undefined);
  vi.stubEnv("FUSEBASE_GATE_TOKEN", undefined);
  vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "unrelated");
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  resetKeyCache();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps inherited settings authoritative and can skip local environment files", () => {
  loadDotEnv();
  assert.equal(mock.exists.mock.calls.length, 0);
  assert.deepEqual([...loadDotEnvFiles()], []);
  vi.stubEnv("FUSEBASE_ORG_ID", "env");
  vi.stubEnv("FUSEBASE_NO_DOTENV", "0");
  mock.exists.mockReturnValue(true);
  mock.read.mockReturnValue("FUSEBASE_ORG_ID=file\nFUSEBASE_HOST=local.invalid");
  loadDotEnv();
  assert.equal(process.env.FUSEBASE_ORG_ID, "env");
  assert.equal(process.env.FUSEBASE_HOST, "local.invalid");
  assert.equal(mock.exec.mock.calls.length, 0);
});

it("only passes the selected account to the CLI and the synthetic environment to the SDK", async () => {
  vi.stubEnv("FUSEBASE_OP_ENVIRONMENT_ID", "offline");
  vi.stubEnv("FUSEBASE_OP_ACCOUNT", "test");
  vi.stubEnv("FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN", "op://test/service/token");
  vi.stubEnv("FUSEBASE_ORG_ID", "env");
  vi.stubEnv("FUSEBASE_NO_DOTENV", "0");
  mock.exists.mockReturnValue(true);
  mock.read.mockReturnValue("FUSEBASE_ORG_ID=file\nFUSEBASE_HOST=file.invalid");
  mock.exec.mockReturnValueOnce("temporary").mockReturnValueOnce("simulated");
  mock.sdk.mockResolvedValue({ environments: { getVariables: mock.variables } });
  mock.variables.mockResolvedValue({
    variables: [
      { name: "FUSEBASE_HOST", value: "sdk.invalid" },
      { name: "FUSEBASE_ORG_ID", value: "other" },
      { name: "FUSEBASE_GATE_TOKEN", value: "op://test/profile/item" },
    ],
  });
  await loadEnvironment();
  assert.deepEqual(mock.sdk.mock.calls, [
    [{ auth: "temporary", integrationName: "fusebase-mcp", integrationVersion: "1.2.3" }],
  ]);
  assert.deepEqual(mock.variables.mock.calls, [["offline"]]);
  assert.equal(process.env.FUSEBASE_GATE_TOKEN, "simulated");
  assert.equal(process.env.FUSEBASE_HOST, "sdk.invalid");
  assert.equal(process.env.FUSEBASE_ORG_ID, "env");
  assert.equal(process.env.OP_SERVICE_ACCOUNT_TOKEN, "unrelated");
  const calls = mock.exec.mock.calls;
  assert.equal(calls.length, 2);
  const [desktop, service] = calls;
  assert.equal(desktop[0], "op");
  assert.deepEqual(desktop[1], ["--account", "test", "read", "--no-newline", "op://test/service/token"]);
  assert.equal(desktop[2].env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
  assert.deepEqual(service[1], ["read", "--no-newline", "op://test/profile/item"]);
  assert.equal(service[2].env.OP_SERVICE_ACCOUNT_TOKEN, "temporary");
});

it("does not forward another integration's account on default desktop reads", () => {
  mock.exec.mockReturnValueOnce("local");
  assert.equal(opRead("op://test/profile/item"), "local");
  const [, args, options] = mock.exec.mock.calls[0];
  assert.deepEqual(args, ["read", "--no-newline", "op://test/profile/item"]);
  assert.equal(options.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
  assert.equal(options.windowsHide, true);
});

it("only accepts a complete key from a concurrent first-run initializer", () => {
  const e = Object.assign(Error("already exists"), { code: "EEXIST" });
  mock.write.mockImplementation(() => {
    throw e;
  });
  const valid = Buffer.alloc(32, 4);
  mock.read.mockReturnValueOnce("bad").mockReturnValueOnce(valid.toString("base64"));
  assert.throws(() => getEncryptionKey(), /expected 32 bytes/);
  assert.deepEqual(getEncryptionKey(), valid);
  assert.equal(mock.exec.mock.calls.length, 0);
  assert.equal(mock.chmod.mock.calls.length, 0);
  resetKeyCache();
  mock.write.mockImplementationOnce(() => {
    throw Object.assign(Error("disk full"), { code: "ENOSPC" });
  });
  assert.throws(() => getEncryptionKey(), /disk full/);
  assert.equal(mock.read.mock.calls.length, 2);
});

it.each(["win32", "linux"])("requests owner-only permissions on first run (%s)", (os) => {
  Object.defineProperty(process, "platform", { ...platform, value: os });
  vi.stubEnv("USERDOMAIN", undefined);
  mock.exec.mockImplementation(() => {
    throw Error("unavailable");
  });
  const key = getEncryptionKey();
  assert.equal(key.length, 32);
  assert.equal(mock.write.mock.calls.length, 1);
  const [file, , flags] = mock.write.mock.calls[0];
  assert.deepEqual(flags, { mode: 0o600, flag: "wx" });
  if (os === "linux") {
    assert.deepEqual(mock.chmod.mock.calls, [[file, 0o600]]);
    assert.equal(mock.exec.mock.calls.length, 0);
  } else {
    assert.equal(mock.exec.mock.calls[0][0], "icacls");
    assert.match(String(console.error.mock.calls[0]), /could not restrict permissions/);
  }
});
