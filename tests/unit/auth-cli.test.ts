import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAuthArgs, verifyProfileTokens, main } from "../../src/auth.js";
import { FusebaseGateBridge, type GateIdentity } from "../../src/gate-bridge.js";

vi.mock("../../src/config.js", async original => ({
  ...await original<typeof import("../../src/config.js")>(), loadEnvironment: async () => {},
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("fusebase-auth", () => {
  it("supports existing argument spellings and preserves padding", () => {
    expect(parseAuthArgs(["--gate-token=abc==", "--profile", "first"])).toEqual({ "gate-token": "abc==", profile: "first" });
    expect(parseAuthArgs(["--profile=second", "--no-proxy", "--auto"])).toMatchObject({ "no-proxy": true, auto: true, profile: "second" });
  });

  it.each([["--profile"], ["--auto", "--from-env"], ["--host", "https://example.invalid"],
    ["--gate-token="], ["--from-env", "--token", "example"], ["--token", "--profile", "test"],
  ])("rejects invalid options before loading a store (%s)", (...args) => {
    expect(() => parseAuthArgs(args)).toThrow();
  });

  it("reports option errors without printing the missing or unexpected argument", () => {
    expect(() => parseAuthArgs(["--wrong=opaque"])).toThrow(/^((?!opaque).)*$/);
  });

  it("requires tokens for the explicit environment import", async () => {
    vi.stubEnv("FUSEBASE_NO_DOTENV", "1");
    for (const k of ["FUSEBASE_GATE_TOKEN", "FUSEBASE_DASHBOARDS_TOKEN", "FUSEBASE_TOKEN", "GATE_MCP_TOKEN",
      "DASHBOARDS_MCP_TOKEN", "FUSEBASE_OP_ENVIRONMENT_ID", "FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN", "FUSEBASE_PROFILE"]) vi.stubEnv(k, undefined);
    await expect(main(["--from-env"])).rejects.toThrow("No FuseBase tokens");
  });

  const identity: GateIdentity = {
    orgId: "example", orgDomain: "example.invalid", serverName: "Gate", serverVersion: "1", permissions: [],
  };

  it("checks each configured endpoint before allowing a profile save", async () => {
    vi.stubEnv("FUSEBASE_TOKEN", "unrelated-default");
    const probe = vi.spyOn(FusebaseGateBridge.prototype, "getIdentity").mockResolvedValue(identity);
    await expect(verifyProfileTokens({ dashboardsToken: "d" }, {})).resolves.toEqual({
      dashboardsToken: "d", orgId: "example", host: "example.invalid",
    });
    expect(probe.mock.calls).toEqual([["dashboards"]]);
    probe.mockResolvedValueOnce(identity).mockResolvedValueOnce({ ...identity, orgId: "different" });
    await expect(verifyProfileTokens({ gateToken: "g", dashboardsToken: "d" }, {})).rejects.toThrow("same FuseBase organization");
    await expect(verifyProfileTokens({ token: "combined" }, { orgId: "wrong" })).rejects.toThrow("same FuseBase organization");
  });
});
