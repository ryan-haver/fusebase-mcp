import { it, vi } from "vitest";
import assert from "node:assert/strict";
import { mcp } from "../../src/mcp-version.js";

vi.mock("node:module", async (load) => {
  const actual = await load();
  return {
    ...actual,
    findPackageJSON(name, from) {
      if (name === "@modelcontextprotocol/node") throw new Error("resolution disabled in bundle");
      if (name === "@modelcontextprotocol/ext-tasks") return undefined;
      if (name === "@modelcontextprotocol/ext-apps") return "fixture/missing-version";
      if (name === "@modelcontextprotocol/client") return "fixture/malformed";
      return actual.findPackageJSON(name, from);
    },
  };
});
vi.mock("node:fs", async (load) => {
  const actual = await load();
  return {
    ...actual,
    readFileSync(file, ...args) {
      if (file === "fixture/missing-version") return '{"version":42}';
      if (file === "fixture/malformed") return "{";
      return actual.readFileSync(file, ...args);
    },
  };
});

it("retains real SDK version information even when bundled dependencies lack their metadata", () => {
  assert.match(mcp.sdk.server, /^2\./);
  for (const field of ["client", "apps", "node", "tasks"]) assert.equal(mcp.sdk[field], "unknown");
});
