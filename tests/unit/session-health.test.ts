import { afterEach, expect, it, vi } from "vitest";
import { clientProvider } from "../../src/client-factory.js";
import { gatewayIdentity } from "../../src/gate-bridge.js";
import { sessionHealth } from "../../src/session-health.js";
import { fakeClient } from "./helpers/server.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("probes both token routes freshly without hiding a failed web session", async () => {
  const whoami = vi.fn(async (name: string) => {
    if (name === "dashboards") throw new Error("403 Forbidden token=never-echo");
    return { auth: { org: { id: "unit-org" }, permissions: ["notes.read"] } };
  });
  const fallback = vi.fn();
  const client = fakeClient({
    gateBridge: { isConfigured: true, hasGate: true, hasDashboards: true, whoami, getIdentity: fallback },
    listWorkspaces: fallback,
    listWebWorkspaces: async () => { throw new Error("session expired"); },
  });
  const { structuredContent: result } = await sessionHealth(client, "unit-test-no-such-profile");
  expect(result).toMatchObject({
    status: "WARNING", gateConnected: true, dashboardsConnected: false,
    authenticated: true, permissionsCount: 1, authMode: "HYBRID",
    markdownV3Permissions: { read: false, write: false },
    routes: { gate: { state: "connected" }, dashboards: { state: "failed" }, web: { state: "failed" } },
  });
  expect(JSON.stringify(result)).not.toContain("never-echo");
  expect(whoami).toHaveBeenCalledTimes(2);
  expect(fallback).not.toHaveBeenCalled();
});

it.each([
  [["notes.markdown.read", "notes.write"], { read: true, write: false }],
  [["notes.markdown.write", "notes.read"], { read: false, write: true }],
  [["notes.markdown.read", "notes.markdown.write"], { read: true, write: true }],
  [undefined, undefined],
] as const)("reports explicit native Markdown grants separately from health %j", async (permissions, expected) => {
  const whoami = vi.fn(async () => ({ auth: { org: { id: "unit-org" }, permissions } }));
  const client = fakeClient({ getCookie: () => "", gateBridge: { isConfigured: true, hasGate: true, whoami } });
  const result = await sessionHealth(client);
  const payload = JSON.parse(result.content[0].text);
  expect(payload.status).toBe("HEALTHY");
  expect(payload.markdownV3Permissions).toEqual(expected);
  expect(whoami).toHaveBeenCalledExactlyOnceWith("gate");
});

it("handles Dashboards-only and distinguishes transport problems from expiry", async () => {
  const whoami = vi.fn().mockResolvedValueOnce({ org: { id: "unit-org" } }).mockRejectedValueOnce(new Error("timeout"));
  const client = fakeClient({ getCookie: () => "", gateBridge: { isConfigured: true, hasDashboards: true, whoami } });
  expect((await sessionHealth(client)).structuredContent).toMatchObject({ status: "HEALTHY", dashboardsConnected: true, gateConfigured: false });
  expect((await sessionHealth(client)).structuredContent).toMatchObject({ status: "UNREACHABLE", authenticated: false });
  expect(whoami).toHaveBeenCalledWith("dashboards");
});

it("marks identities for different organizations as a configuration warning", async () => {
  const client = fakeClient({ getCookie: () => "", gateBridge: {
    isConfigured: true, hasDashboards: true, hasGate: true, whoami: async (target: string) => ({ org: { id: target } }),
  } });
  expect((await sessionHealth(client)).structuredContent).toMatchObject({ status: "WARNING", tenantMismatch: true });
});

it("normalizes numeric user ids, org defaults and web host hints", () => {
  expect(gatewayIdentity({
    auth: { subject: { userId: 123 } }, defaults: { toolArgs: { orgId: "o" } }, hosts: { fusebaseWebClientHost: "example.test" },
  })).toMatchObject({ userId: "123", orgId: "o", orgDomain: "o.example.test" });
});

it("uses legacy scope hints only when authoritative organization fields are absent", () => {
  const defaults = { toolArgs: { scope_id: "legacy" } };
  expect(gatewayIdentity({ defaults }).orgId).toBe("legacy");
  expect(gatewayIdentity({ defaults, org: { id: "primary" } }).orgId).toBe("primary");
});

it("uses the single organization scope when a gateway omits top-level identity fields", () => {
  expect(gatewayIdentity({ auth: { scopes: [
    { scope_type: "client", scope_id: "app-1" }, { scope_type: "org", scope_id: "unit-org" },
  ] } }).orgId).toBe("unit-org");
});

it.each([
  { auth: {}, defaults: {} },
  { defaults: { toolArgs: { scope_type: "client", scope_id: "app-1" } } },
  { org: { id: "a" }, auth: { org: { id: "b" } } },
  { auth: { scopes: [{ scope_type: "org", scope_id: "a" }, { scope_type: "org", scope_id: "b" }] } },
])("rejects an ambiguous or absent organization %j", input => {
  expect(() => gatewayIdentity(input)).toThrow(/organization/);
});

it("never sends web health checks with a token or attempts a browser refresh", async () => {
  vi.stubEnv("FUSEBASE_GATE_TOKEN", "token-fixture");
  vi.stubEnv("FUSEBASE_HOST", "health.example.test");
  vi.stubEnv("FUSEBASE_ORG_ID", "unit-org");
  vi.stubEnv("FUSEBASE_COOKIE", "cookie-fixture");
  const request = vi.fn(async (_url: string, _init: RequestInit) => new Response("", { status: 401 }));
  vi.stubGlobal("fetch", request);
  const provide = clientProvider();
  const client = await provide(undefined, { probe: true });
  const refresh = vi.spyOn(client, "refreshAuth").mockResolvedValue(false);
  await expect(client.listWebWorkspaces()).rejects.toThrow(/401/);
  expect(refresh).not.toHaveBeenCalled();
  const headers = new Headers(request.mock.calls[0][1].headers);
  expect(headers.get("authorization")).toBeNull();
  expect(headers.get("cookie")).toBe("cookie-fixture");
});
