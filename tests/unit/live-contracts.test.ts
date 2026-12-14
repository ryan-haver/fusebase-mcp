import { expect, it } from "vitest";
import { checkLiveSource } from "../../scripts/lib/live-contracts.js";
import { beforeLive, offlineEnvironment } from "../../scripts/lib/test-stage-policy.js";

const signatures = new Map([["get_page", { name: "get_page", parameters: ["workspaceId", "pageId"], required: ["workspaceId", "pageId"] }]]);

it("checks literal tools, empty calls and keys even in partially computed arguments", () => {
  const report = checkLiveSource("fixture.ts", [
    'callTool(client, "get_pgae", {});',
    'callTool(client, "get_page", { workspaceId, typo: pageId });',
    'callTool(client, "get_page");',
    'callTool(client, "get_page", { ...ids, ["bad"]: "x" });',
    'callTool(client, "get_page", { workspaceId, [key]: "x" });',
    'callTool(client, "get_page", { workspaceId, "pageId": "p" });',
    'callTool(client, dynamicName, unknown);',
    'callTool(client, "get_page", ids);',
    'client.callTool({ name: "direct", arguments: {} });',
  ].join("\n"), signatures);
  expect(report.checked).toBe(5);
  expect(report.problems).toEqual([
    "fixture.ts:1 get_pgae is not registered.",
    "fixture.ts:2 get_page has unknown arguments typo.",
    "fixture.ts:2 get_page is missing pageId.",
    "fixture.ts:3 get_page is missing workspaceId, pageId.",
    "fixture.ts:4 get_page has unknown arguments bad.",
  ]);
});

it("keeps the sandbox closed after failed checks or a checkout change", () => {
  const source = { commit: "a", sourceHash: "b", dirty: true };
  expect(beforeLive([], source, source)).toBeUndefined();
  expect(beforeLive([{ passed: true }], source, source)).toBeUndefined();
  expect(beforeLive([{ passed: false }], source, source)).toMatch(/failed/);
  expect(beforeLive([], source, { ...source, sourceHash: "changed" })).toMatch(/changed/);
  expect(beforeLive([], source, { ...source, commit: "moved" })).toMatch(/changed/);
});

it("keeps authenticated shell settings out of direct Vitest runs", () => {
  expect(process.env.FUSEBASE_NO_DOTENV).toBe("1");
  for (const key of ["FUSEBASE_HOST", "FUSEBASE_COOKIE", "FUSEBASE_GATE_TOKEN", "MCP_AUTH_TOKEN",
    "FUSEBASE_TEST_NATIVE_MARKDOWN", "OP_SERVICE_ACCOUNT_TOKEN", "LIVE_TOKEN_COVERAGE"]) {
    expect(process.env[key], key).toBeUndefined();
  }
});

it("isolates offline tools from real profile directories, test-run controls and account settings", () => {
  const env = offlineEnvironment({
    FUSEBASE_GATE_TOKEN: "fake", FUSEBASE_OP_ENVIRONMENT_ID: "fake", MCP_AUTH_TOKEN: "fake", PATH: "bin",
    FUSEBASE_DATA_DIR: "profile", GATE_MCP_TOKEN: "fake", LIVE_TOKEN_COVERAGE: "1",
    OP_SERVICE_ACCOUNT_TOKEN: "fake", FUSEBASE_TEST_ARTIFACT_DIR: "artifacts",
  });
  expect(env).toMatchObject({
    PATH: "bin", FUSEBASE_DATA_DIR: expect.stringContaining("artifacts"), FUSEBASE_NO_DOTENV: "1",
    FUSEBASE_GUIDES_DIR: expect.stringContaining("artifacts"),
  });
  expect(Object.values(env)).not.toContain("fake");
  expect(env.LIVE_TOKEN_COVERAGE).toBeUndefined();
});
