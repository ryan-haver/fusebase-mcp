import { describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";

function setup() {
  const gateBridge = new FusebaseGateBridge({ gateToken: "test", useEnvironment: false });
  const call = vi.spyOn(gateBridge, "toolCall").mockRejectedValue(new Error("Unexpected directory operation"));
  return { client: new FusebaseClient({ host: "unit.invalid", orgId: "o", gateBridge, autoRefresh: false }), call };
}
const portal = { id: "p", orgId: "o", workspaceId: "ws" };
const users = [{ id: 1, firstname: "Test", lastname: "User", role: "client", email: "fixture@example.com" }];
const member = { id: "u", userId: 1, orgRole: "client", role: "reader", magicLink: "private", privileges: [] };

describe("Gate directories", () => {
  it("uses orgId, not scope defaults, for users and roles", async () => {
    const { client, call } = setup();
    call.mockResolvedValue({ data: { users } });
    expect(await client.memberDirectory()).toEqual([{ name: "Test User", role: "client", userId: 1, email: "fixture@example.com" }]);
    expect(await client.getMemberRoles()).toEqual([{ userId: 1, role: "client" }]);
    expect(call).toHaveBeenCalledWith("listOrgUsers", { orgId: "o", includeMetadata: false }, "gate", { applyDefaults: false });
  });

  it("projects workspace members without links or extra fields", async () => {
    const { client, call } = setup();
    call.mockResolvedValue({ members: [member] });
    expect(await client.memberDirectory("ws")).toEqual([{ id: "u", userId: 1, role: "reader", privileges: [] }]);
    expect(call).toHaveBeenCalledExactlyOnceWith("listWorkspaceMembers", { orgId: "o", workspaceId: "ws" }, "gate", { applyDefaults: false });
  });

  it("maps workspace to portal and keeps only the selected portal's clients", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ data: { portals: [portal, { ...portal, workspaceId: "other", id: "p2" }] } })
      .mockResolvedValueOnce({ data: { ...portal, name: "Test" } })
      .mockResolvedValueOnce({ members: [member, { ...member, orgRole: "owner" }] });
    expect(await client.listPortalClients("ws")).toEqual([{ id: "u", userId: 1, orgRole: "client", role: "reader", privileges: [] }]);
    expect(call).toHaveBeenNthCalledWith(2, "getPortal", { orgId: "o", portalId: "p" }, "gate", { applyDefaults: false });
    expect(call).toHaveBeenLastCalledWith("listPortalMembers", { orgId: "o", workspaceId: "ws" }, "gate", { applyDefaults: false });
  });

  it("does not trust contradictory portal identities or fall back to organization membership", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ portals: [portal] }).mockResolvedValueOnce({ ...portal, workspaceId: "other" });
    await expect(client.listPortalClients("p")).rejects.toThrow(/does not match/);
    expect(call).toHaveBeenCalledTimes(2);
  });
});
