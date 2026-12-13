import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildClient, clientProvider, setProxyRelayUrl } from "../../src/client-factory.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { resolveTokens } from "../../src/config.js";
import { loadEncryptedCookie, loadEncryptedToken } from "../../src/crypto.js";
import { startServer } from "./helpers/server.js";

vi.mock("../../src/crypto.js", async (original) => ({
  ...await original<typeof import("../../src/crypto.js")>(),
  loadEncryptedCookie: vi.fn(),
  loadEncryptedToken: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(loadEncryptedCookie).mockReturnValue(null);
  vi.mocked(loadEncryptedToken).mockReturnValue(null);
  for (const key of ["FUSEBASE_GATE_TOKEN", "FUSEBASE_DASHBOARDS_TOKEN", "FUSEBASE_TOKEN", "GATE_MCP_TOKEN", "DASHBOARDS_MCP_TOKEN"]) vi.stubEnv(key, "");
  vi.stubEnv("FUSEBASE_HOST", "unit-profile.invalid");
  vi.stubEnv("FUSEBASE_ORG_ID", "unit-org");
  vi.stubEnv("FUSEBASE_COOKIE", "default-cookie-fixture");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
});

function identitiesForTests() {
  const rpc = vi.fn(async (_url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    if (method === "server/discover") return new Response("Missing session", { status: 400 });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const orgId = new Headers(init.headers).get("authorization")?.split(" ")[1];
    const result = method === "initialize" ? { protocolVersion: "2025-11-25" }
      : { structuredContent: { auth: { org: { id: orgId } } } };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  vi.stubGlobal("fetch", rpc);
  return rpc;
}

it("discovers the selected profile on demand, even without a web domain", async () => {
  for (const name of ["FUSEBASE_HOST", "FUSEBASE_ORG_ID", "FUSEBASE_COOKIE"]) vi.stubEnv(name, "");
  vi.mocked(loadEncryptedToken).mockImplementation(profile => ({ dashboardsToken: profile }));
  const rpc = identitiesForTests();
  const provide = clientProvider();
  expect(rpc).not.toHaveBeenCalled();
  const a = await provide("profile-a");
  const b = await provide("profile-b");
  expect(a.organizationId).toBe("profile-a");
  expect(b.organizationId).toBe("profile-b");
  expect(process.env.FUSEBASE_ORG_ID).toBe("");
  await expect(a.getOrgUsage()).rejects.toThrow(/web tenant/);
  expect(rpc).toHaveBeenCalledTimes(8);
});

it("does not combine identities from different organizations during discovery", async () => {
  vi.stubEnv("FUSEBASE_ORG_ID", "");
  vi.mocked(loadEncryptedToken).mockReturnValue({ gateToken: "primary-org", dashboardsToken: "other-org" });
  identitiesForTests();
  await expect(clientProvider()("profile-c")).rejects.toThrow(/tenant/);
});

it.each(["FUSEBASE_GATE_TOKEN", "FUSEBASE_DASHBOARDS_TOKEN"])("checks %s even with explicit tenant settings", async key => {
  vi.stubEnv(key, "wrong-tenant-" + key.toLowerCase());
  const rpc = identitiesForTests();
  await expect(clientProvider()()).rejects.toThrow(/tenant/);
  expect(rpc).toHaveBeenCalledTimes(4);
  expect(rpc.mock.calls.some(([url]) => url.includes("unit-profile.invalid"))).toBe(false);
});

it("does not treat contradictory identity fields as a temporary outage", async () => {
  vi.stubEnv("FUSEBASE_GATE_TOKEN", "contradiction");
  vi.spyOn(FusebaseGateBridge.prototype, "whoami").mockResolvedValue({
    auth: { org: { id: "unit-org" } }, org: { id: "different-org" },
  });
  await expect(clientProvider()()).rejects.toThrow(/one FuseBase organization/);
  expect(fetch).not.toHaveBeenCalled();
});

it("shares the first identity request across clients with explicit tenant settings", async () => {
  vi.stubEnv("FUSEBASE_GATE_TOKEN", "unit-org");
  const rpc = identitiesForTests();
  const provide = clientProvider();
  const clients = await Promise.all([provide(), provide(), provide()]);
  expect(clients.map(c => c.organizationId)).toEqual(["unit-org", "unit-org", "unit-org"]);
  expect(rpc).toHaveBeenCalledTimes(4);
  expect(clients[0].gateBridge).toBe(clients[2].gateBridge);
});

it.each(["gate", "dashboards"] as const)("keeps only verified routes during a %s outage and retries later", async failed => {
  vi.stubEnv("FUSEBASE_COOKIE", "");
  vi.stubEnv("FUSEBASE_TOKEN", "both-" + failed);
  const good = failed === "gate" ? "dashboards" : "gate";
  let unavailable = true;
  const probe = vi.spyOn(FusebaseGateBridge.prototype, "whoami").mockImplementation(async target => {
    if (target === failed && unavailable) throw new Error("Temporary outage");
    return { org: { id: "unit-org" } };
  });
  const provide = clientProvider();
  const first = await provide();
  expect(first.gateBridge?.hasGate).toBe(good === "gate");
  expect(first.gateBridge?.hasDashboards).toBe(good === "dashboards");
  expect(first.getTokens()).toEqual({ [good + "Token"]: "both-" + failed });
  await expect(first.gateBridge!.getIdentity(good)).resolves.toMatchObject({ orgId: "unit-org" });
  await expect(first.gateBridge!.toolsList(failed)).rejects.toThrow(/No token/);
  expect(probe).toHaveBeenCalledTimes(2);
  unavailable = false;
  const second = await provide();
  expect(second.gateBridge?.hasGate).toBe(true);
  expect(second.gateBridge?.hasDashboards).toBe(true);
  expect(probe).toHaveBeenCalledTimes(3);
  expect(probe).toHaveBeenLastCalledWith(failed);
});

it("keeps a configured Gate destination on identity failure, including implicit direct calls", async () => {
  vi.stubEnv("FUSEBASE_TOKEN", "route-selection");
  let unavailable = true;
  const whoami = vi.spyOn(FusebaseGateBridge.prototype, "whoami").mockImplementation(async target => {
    if (target === "gate" && unavailable) throw new Error("private upstream details");
    return { org: { id: "unit-org" }, server: { name: target } };
  });
  const send = vi.spyOn(FusebaseGateBridge.prototype, "toolCall").mockResolvedValue({ ok: true });
  const list = vi.spyOn(FusebaseGateBridge.prototype, "toolsList").mockResolvedValue([]);
  const session = await startServer(undefined, { tier: "all", buildClient: clientProvider() });
  try {
    for (const [tool, args] of [
      ["fusebase_gate_whoami", {}],
      ["fusebase_token_permission_catalog", {}],
      ["fusebase_discover_operations", {}],
      ["fusebase_direct_tool_call", { opId: "getHealth" }],
      ["fusebase_direct_tool_call", { opId: "getHealth", target: "gate" }],
    ] as const) {
      const result = await session.callText(tool, args);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("configured Gate identity");
      expect(result.text).not.toMatch(/private upstream details|FUSEBASE_GATE_TOKEN/);
    }
    expect(send).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    const explicit = await session.callText("fusebase_gate_whoami", { target: "dashboards" });
    expect(JSON.parse(explicit.text).server.name).toBe("dashboards");
    expect(whoami).toHaveBeenLastCalledWith("dashboards");
    unavailable = false;
    const recovered = await session.callText("fusebase_token_permission_catalog");
    expect(recovered.isError).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith("listPermissionCatalog", {});
  } finally { await session.close(); }
});

it("keeps Dashboards as the default when it is the only configured gateway", async () => {
  vi.stubEnv("FUSEBASE_DASHBOARDS_TOKEN", "only-dashboards");
  vi.spyOn(FusebaseGateBridge.prototype, "whoami").mockResolvedValue({ org: { id: "unit-org" } });
  const provide = clientProvider();
  const client = await provide(undefined, { requireGateway: "default" });
  expect(client.gateBridge?.hasGate).toBe(false);
  expect(client.gateBridge?.hasDashboards).toBe(true);
});

it("preserves a configured cookie without unverified tokens and fails closed for token-only users", async () => {
  vi.stubEnv("FUSEBASE_TOKEN", "no-service");
  vi.spyOn(FusebaseGateBridge.prototype, "whoami").mockRejectedValue(new Error("Cannot reach gateway"));
  const provide = clientProvider();
  const web = await provide();
  expect(web.getCookie()).toBe("default-cookie-fixture");
  expect(web.gateBridge).toBeUndefined();
  expect(web.getTokens()).toEqual({});
  vi.stubEnv("FUSEBASE_COOKIE", "");
  await expect(provide()).rejects.toThrow(/Cannot reach gateway/);
});

it("prevents automatic reauthentication in read-only sessions", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
  const client = await clientProvider(true)();
  const refresh = vi.spyOn(client, "refreshAuth").mockResolvedValue(false);
  await expect(client.listWorkspaces()).rejects.toThrow(/401/);
  expect(refresh).not.toHaveBeenCalled();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("REV-01: named profile credentials", () => {
  it("rejects a missing profile instead of borrowing the default cookie or tokens", () => {
    vi.stubEnv("FUSEBASE_GATE_TOKEN", "default-token-fixture");
    expect(() => buildClient("missing")).toThrow(/profile.*credentials/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps a named token-only profile cookieless and does not fill a missing gateway from env", async () => {
    vi.stubEnv("FUSEBASE_GATE_TOKEN", "default-gate-fixture");
    vi.stubEnv("FUSEBASE_DASHBOARDS_TOKEN", "default-dashboards-fixture");
    vi.mocked(loadEncryptedToken).mockReturnValue({ gateToken: "named-gate-fixture" });
    const client = buildClient("agent");
    expect(client.getCookie()).toBe("");
    expect(client.getTokens().gateToken).toBe("named-gate-fixture");
    expect(client.gateBridge?.hasDashboards).toBe(false);
    await client.getOrgUsage();
    const init = vi.mocked(fetch).mock.calls[0][1];
    expect(new Headers(init?.headers).get("cookie")).toBeNull();
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer named-gate-fixture");
  });

  it("keeps a named cookie-only profile free of environment tokens", () => {
    vi.stubEnv("FUSEBASE_TOKEN", "default-unified-fixture");
    vi.mocked(loadEncryptedCookie).mockReturnValue({ cookie: "named-cookie-fixture", meta: null, savedAt: new Date().toISOString() });
    const client = buildClient("agent");
    expect(client.getCookie()).toBe("named-cookie-fixture");
    expect(client.gateBridge).toBeUndefined();
    expect(client.getTokens().token).toBeUndefined();
  });

  it("uses both stored credentials for a named hybrid profile", () => {
    vi.mocked(loadEncryptedCookie).mockReturnValue({ cookie: "named-cookie-fixture", meta: null, savedAt: new Date().toISOString() });
    vi.mocked(loadEncryptedToken).mockReturnValue({ gateToken: "named-gate-fixture", host: "unit-profile.invalid", orgId: "unit-org" });
    const client = buildClient("agent");
    expect(client.getCookie()).toBe("named-cookie-fixture");
    expect(client.getTokens().gateToken).toBe("named-gate-fixture");
  });

  it.each([undefined, "default"])("preserves environment precedence for default profile %s", (profile) => {
    vi.stubEnv("FUSEBASE_GATE_TOKEN", "default-gate-fixture");
    const client = buildClient(profile);
    expect(client.getCookie()).toBe("default-cookie-fixture");
    expect(client.getTokens().gateToken).toBe("default-gate-fixture");
    expect(loadEncryptedCookie).not.toHaveBeenCalled();
    expect(loadEncryptedToken).not.toHaveBeenCalled();
  });

  it("still falls back to the default encrypted store without environment credentials", () => {
    vi.stubEnv("FUSEBASE_COOKIE", "");
    vi.mocked(loadEncryptedCookie).mockReturnValue({ cookie: "stored-default-fixture", meta: null, savedAt: new Date().toISOString() });
    vi.mocked(loadEncryptedToken).mockReturnValue({ gateToken: "stored-default-token-fixture" });
    expect(buildClient().getCookie()).toBe("stored-default-fixture");
    expect(resolveTokens().gateToken).toBe("stored-default-token-fixture");
  });

  it.each([{ host: "other.invalid" }, { orgId: "other-org" }])("rejects mismatched stored token tenant metadata %j", (metadata) => {
    vi.mocked(loadEncryptedToken).mockReturnValue({ gateToken: "named-gate-fixture", ...metadata });
    expect(() => buildClient("agent")).toThrow(/tenant|host|organization/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a cookie recorded for another host", () => {
    vi.mocked(loadEncryptedCookie).mockReturnValue({ cookie: "named-cookie-fixture", meta: { host: "other.invalid", cookieCount: 1, cookies: [] }, savedAt: new Date().toISOString() });
    expect(() => buildClient("agent")).toThrow(/host|tenant/i);
  });

  it("shares the relay pool across short-lived clients and disposes it when cleared", async () => {
    await setProxyRelayUrl("http://127.0.0.1:1");
    try {
      const send = vi.mocked(fetch);
      send.mockImplementation(async () => Response.json([]));
      const dispatch = async () => {
        await buildClient().listWebWorkspaces();
        const options = send.mock.calls.at(-1)?.[1] as RequestInit & { dispatcher?: { destroyed: boolean } };
        return options?.dispatcher;
      };
      const first = await dispatch();
      expect(first).toBeDefined();
      expect(await dispatch()).toBe(first);
      await setProxyRelayUrl(undefined);
      expect(first?.destroyed).toBe(true);
      expect(await dispatch()).toBeUndefined();
    } finally { await setProxyRelayUrl(undefined); }
  });

  it("validates profile names even when environment credentials are available", () => {
    vi.stubEnv("FUSEBASE_TOKEN", "default-token-fixture");
    expect(() => resolveTokens("../invalid")).toThrow(/Invalid profile/);
  });
});
