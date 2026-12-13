import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCli, resolveTransport } from "../../src/cli.js";
import { serverSettings } from "../../src/settings.js";
import { version } from "../../src/version.js";

const root = resolve(import.meta.dirname, "../..");
const dir = resolve(tmpdir(), "fusebase-cli-" + randomUUID());
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(MCP_|GATE_MCP_|DASHBOARDS_MCP_|FUSEBASE_|PORT$|OP_)/.test(key)));

function run(args: string[], settings: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [resolve(root, "dist/index.js"), ...args], {
    env: { ...environment, ...settings, FUSEBASE_DATA_DIR: dir, FUSEBASE_GUIDES_DIR: dir, FUSEBASE_NO_DOTENV: "1" },
    encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(existsSync(dir)).toBe(false);
  return result;
}

describe("offline CLI", () => {
  it("prints help and version without loading configured integrations", () => {
    const env = { FUSEBASE_GATE_TOKEN: "op://private-do-not-display", MCP_TRANSPORT: "unknown" };
    expect(run(["--version"], env).stdout.trim()).toBe(version);
    const help = run(["-h"], env);
    expect(help.stdout).toContain("--doctor");
    expect(help.stderr).toBe("");
    expect(help.stdout).not.toContain("private-do-not-display");
  });
  it("reports missing configuration separately from invalid settings", () => {
    const result = run(["--doctor", "--json"]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, offline: true, tools: { activeTools: 36 } });
    const invalid = run(["--doctor", "--json"], { FUSEBASE_READ_ONLY: "tru" });
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout).errors[0]).toContain("FUSEBASE_READ_ONLY");
  }, 18000);
  it("shows only presence and policy for offline credentials and HTTP", () => {
    const result = run(["--doctor", "--transport=http", "--port=0", "--json"], {
      FUSEBASE_GATE_TOKEN: "op://private-do-not-display", FUSEBASE_READ_ONLY: "true",
      FUSEBASE_DASHBOARDS_TOKEN: "private-do-not-display", MCP_AUTH_TOKEN: "private-do-not-display",
      FUSEBASE_HOST: "private-do-not-display.invalid", FUSEBASE_ORG_ID: "private-do-not-display",
    });
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("private-do-not-display");
    expect(JSON.parse(result.stdout)).toMatchObject({
      mcp: { sdk: { server: expect.stringMatching(/^2\./), client: expect.stringMatching(/^2\./) }, modernProtocol: "2026-07-28" },
      legacyHttpTools: { stateless: false, readOnly: true },
      offline: true, ok: true, credentials: { dashboards: true, gate: true }, http: { authentication: "bearer" },
      tools: { readOnly: true, profileLocked: true, canChangeTier: false },
    });
  }, 15000);
  it("previews the modern HTTP policy without a session or workstation tools", () => {
    const result = run(["--list-tools", "--transport", "http", "--json"], { MCP_TRUSTED_LOCAL_CLIENT: "true" });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ stateless: true, remote: true, canChangeTier: false, activeTools: 32 });
    expect(result.stdout).not.toContain('"name":"set_tool_tier"');
  }, 18000);
  it("produces a local starter entry without loading the environment or including secrets", () => {
    const result = run(["--client-config=json"], { MCP_TRANSPORT: "unknown", FUSEBASE_TOKEN: "never-show" });
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("never-show");
    expect(JSON.parse(result.stdout)).toEqual({
      mcpServers: { fusebase: { command: process.execPath, args: [resolve(root, "dist/index.js"), "--transport", "stdio", "--starter"] } },
    });
    const invalid = run(["--client-config=never-show"]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("json, codex, vscode or opencode");
    expect(invalid.stderr).not.toContain("never-show");
  });
  it("keeps starter mode read-only and honors stricter operator policy", () => {
    const result = run(["--list-tools", "--starter", "--json"], {
      FUSEBASE_TOOLS: "all", FUSEBASE_READ_ONLY: "false",
      FUSEBASE_TOOL_ALLOWLIST: "list_pages,list_dashboards,delete_page,get_tasks_workspace_summary",
      FUSEBASE_TOOL_DENYLIST: "list_workspaces",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      starter: true, readOnly: true, profileLocked: true, canChangeTier: false, filtered: true, activeTools: 2,
      tools: [{ name: "list_pages" }, { name: "list_dashboards" }],
    });
    const denied = run(["--list-tools", "--starter", "--json"], { FUSEBASE_TOOL_DENYLIST: "list_dashboards" });
    expect(JSON.parse(denied.stdout).activeTools).toBe(19);
    expect(denied.stdout).not.toContain('"name":"list_dashboards"');
  }, 18000);
  it("explains how to activate table reads in read-only core", () => {
    const env = { FUSEBASE_DASHBOARDS_TOKEN: "never-show", FUSEBASE_READ_ONLY: "true" };
    const first = run(["--doctor", "--json"], env);
    expect(JSON.parse(first.stdout).hints.join(" ")).toContain("--starter");
    const starter = run(["--doctor", "--json", "--starter"], env);
    const result = JSON.parse(starter.stdout);
    expect(result.tools).toMatchObject({ activeTools: 20, readOnly: true, starter: true });
    expect(result.hints.join(" ")).not.toMatch(/--starter|excludes Dashboards/);
    expect(starter.stdout + starter.stderr).not.toContain("never-show");
  }, 18000);
  it("can list an exact tool selection before connecting", () => {
    const result = run(["--list-tools", "--json"], { FUSEBASE_TOOL_ALLOWLIST: "list_dashboards,get_page" });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ activeTools: 2, tools: [{ name: "get_page" }, { name: "list_dashboards" }] });
  }, 15000);
  it("fails before listening on a bad policy and never echoes unexpected CLI values", () => {
    const invalid = run(["--transport", "http", "--port", "0"], { FUSEBASE_TOOL_ALLOWLIST: "get_undefined" });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Unknown configured tool");
    const bad = run(["--token=private-do-not-display"]);
    expect(bad.status).toBe(1);
    expect(bad.stdout + bad.stderr).not.toContain("private-do-not-display");
  }, 18000);
});

describe("settings", () => {
  it("defaults to restricted HTTP tools with an explicit desktop compatibility setting", () => {
    const flags = parseCli(["--transport=http"]);
    expect(serverSettings(flags, {})).toMatchObject({ maxConcurrent: 16, policy: { remote: true } });
    expect(serverSettings(flags, { MCP_TRUSTED_LOCAL_CLIENT: "true", FUSEBASE_MAX_CONCURRENT_TOOLS: "4" }))
      .toMatchObject({ maxConcurrent: 4, policy: { remote: false } });
    expect(() => serverSettings(flags, { MCP_TRUSTED_LOCAL_CLIENT: "maybe" })).toThrow(/MCP_TRUSTED_LOCAL_CLIENT/);
    expect(serverSettings(parseCli([]), {}).policy.remote).toBe(false);
  });
  it("applies stateless mode to HTTP only, with the default HTTP restrictions", () => {
    const flags = parseCli(["--transport=http"]);
    expect(serverSettings(flags, { MCP_STATELESS: "1" })).toMatchObject({
      http: { stateless: true }, policy: { stateless: true, remote: true },
    });
    expect(serverSettings({}, { MCP_STATELESS: "1" }).policy.stateless).toBe(false);
    expect(() => serverSettings(flags, { MCP_STATELESS: "maybe" })).toThrow(/MCP_STATELESS/);
    expect(() => serverSettings(flags, { MCP_STATELESS: "1", MCP_TRUSTED_LOCAL_CLIENT: "true" })).toThrow(/MCP_TRUSTED_LOCAL_CLIENT/);
  });
  it("supports aliases, argument precedence and equals syntax", () => {
    const flags = parseCli(["--transport=sse", "--host=localhost", "--port=1234"]);
    expect(serverSettings(flags, { PORT: "3456" }).http).toMatchObject({ host: "localhost", port: 1234 });
    expect(resolveTransport(parseCli(["--sse"]), { MCP_TRANSPORT: "stdio" })).toBe("http");
    expect(resolveTransport(parseCli([]), {})).toBe("stdio");
  });
  it.each([
    ["--client-config", "json", "--doctor"], ["--client-config=vscode", "--transport=http"], ["--client-config=codex", "--starter"],
    ["--json"], ["--doctor", "--help"], ["--sse", "--transport", "stdio"], ["--port"],
    ["--host=bad"], ["--transport=stdi"], ["--unknown"], ["http"],
  ])("rejects invalid invocation %s", (...args) => {
    expect(() => serverSettings(parseCli(args), {})).toThrow();
  });
  it.each([
    ["FUSEBASE_TOOLS", "ext"], ["FUSEBASE_MAX_CONCURRENT_TOOLS", "0"], ["FUSEBASE_LOCK_PROFILE", "maybe"],
    ["FUSEBASE_TOOL_ALLOWLIST", ""], ["FUSEBASE_TOOL_DENYLIST", "x,,y"], ["GATE_MCP_MAX_RESPONSE_BYTES", "0"],
    ["GATE_MCP_URL", "invalid"], ["DASHBOARDS_MCP_URL", "ftp://gateway.test"], ["FUSEBASE_HOST", "https://host"],
  ])("rejects invalid %s", (name, value) => {
    expect(() => serverSettings(parseCli([]), { [name]: value })).toThrow(name);
  });
});
