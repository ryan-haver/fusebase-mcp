import { afterEach, describe, expect, it, vi } from "vitest";
import { GateGroups } from "../../src/gate-groups.js";
import { fakeClient, startServer } from "./helpers/server.js";

const group = { orgId: "org", id: "team.7", name: "Operations", memberCount: 3, workspaceCount: 1 };
const row = { orgId: "org", groupId: "team.7", workspaceId: "w", type: "partial", role: "manager" };
const window = { offset: 0, limit: 50 };
function setup() {
  const toolCall = vi.fn().mockRejectedValue(new Error("Unexpected call"));
  const groups = new GateGroups({ toolCall }, "org");
  const client = fakeClient({ organizationId: "org", gateBridge: { hasGate: true, toolCall } });
  return { groups, toolCall, client };
}

let session: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => { await session?.close(); session = undefined; });

describe("Gate group directory", () => {
  it("sorts and pages validated matches before returning a small result", async () => {
    const { groups, toolCall } = setup();
    toolCall.mockResolvedValue({ data: { groups: [
      { ...group, id: "z", name: "Regional Operations" },
      { ...group, id: "b", name: "Billing" }, group,
    ] } });
    const first = await groups.list({ query: "OPERA", offset: 0, limit: 1 });
    expect(first).toMatchObject({ total: 2, nextOffset: 1, groups: [{ id: group.id, memberCount: 3 }] });
    expect(await groups.list({ query: "OPERA", offset: 1, limit: 1 })).toMatchObject({ nextOffset: null, groups: [{ id: "z" }] });
    expect(toolCall).toHaveBeenCalledWith("listOrgGroups", { orgId: "org" }, "gate", { applyDefaults: false });
  });

  it("intersects workspace and user membership without disclosing other groups", async () => {
    const { client, toolCall } = setup();
    toolCall.mockResolvedValueOnce({ workspaceGroups: [row, { ...row, groupId: "other" }] })
      .mockResolvedValueOnce({ groups: [{ ...group, userId: 123, extra: "private" }, { ...group, id: "nonmember" }] });
    session = await startServer(client, { tier: "all", readOnly: true });
    const result = await session.mcp.callTool({ name: "list_org_groups", arguments: { userId: 55, workspaceId: "w" } });
    expect(result.structuredContent).toMatchObject({
      workspaceId: "w", userId: 55, total: 1, nextOffset: null,
      groups: [{ id: "team.7", role: "manager", type: "partial", name: "Operations" }],
    });
    expect(JSON.stringify(result)).not.toMatch(/private|123|nonmember/);
    expect(toolCall.mock.calls.map(args => args.slice(0, 2))).toEqual([
      ["listWorkspaceGroups", { orgId: "org", workspaceId: "w" }],
      ["listUserOrgGroups", { orgId: "org", userId: 55 }],
    ]);
  });

  it("does not request the org directory for an empty assignment list", async () => {
    const { groups, toolCall } = setup();
    toolCall.mockResolvedValueOnce({ workspaceGroups: [] });
    expect(await groups.list({ workspaceId: "w", ...window })).toMatchObject({ groups: [], total: 0, nextOffset: null });
    await expect(groups.list({ workspaceId: "default", ...window })).rejects.toThrow(/exact workspace/);
    expect(toolCall).toHaveBeenCalledOnce();
  });

  it("defaults to workspace roles and never copies private workspace metadata or member IDs", async () => {
    const { client, toolCall } = setup();
    toolCall.mockResolvedValueOnce({ group }).mockResolvedValueOnce({ workspaceGroups: [{
      ...row, addedByUserId: 55, workspace: { id: "w", orgId: "org", title: "Help", defaultEncryptionKeyId: "private" },
    }] });
    session = await startServer(client, { tier: "all" });
    const result = await session.mcp.callTool({ name: "get_group_access", arguments: { groupId: "team.7" } });
    expect(result.structuredContent).toMatchObject({
      view: "workspaces", total: 1, nextOffset: null, group: { id: group.id },
      assignments: [{ workspaceId: "w", workspaceTitle: "Help", type: "partial", role: "manager" }],
    });
    expect(JSON.stringify(result)).not.toMatch(/private|addedByUserId|members|defaultEncryption/);
    expect(toolCall.mock.calls.map(args => args.slice(0, 2))).toEqual([
      ["getOrgGroup", { orgId: "org", groupId: group.id }],
      ["listOrgGroupWorkspaces", { orgId: "org", groupId: group.id, workspace: true }],
    ]);
  });

  it("returns just the selected member IDs on an explicit request", async () => {
    const { client, toolCall } = setup();
    toolCall.mockResolvedValueOnce({ data: { group } }).mockResolvedValueOnce({ members: [5, 2, 3].map(userId => ({
      userId, orgId: "org", groupId: "team.7", addedByUserId: 10, email: "private",
    })) });
    session = await startServer(client, { allowTools: ["get_group_access"], readOnly: true });
    const res = await session.callText("get_group_access", { groupId: group.id, view: "members", offset: 1, limit: 1 });
    expect(res.isError).toBe(false);
    const data = JSON.parse(res.text);
    expect(data).toMatchObject({ total: 3, offset: 1, nextOffset: 2, view: "members" });
    expect(data.members).toEqual([{ userId: 3 }]);
    expect(data.assignments).toBeUndefined();
    expect(toolCall).toHaveBeenLastCalledWith("listOrgGroupMembers", { orgId: "org", groupId: group.id }, "gate", { applyDefaults: false });
  });

  it("rejects mismatched memberships, groups, workspace details and duplicates outside the first page", async () => {
    const { groups, toolCall } = setup();
    toolCall.mockResolvedValueOnce({ groups: [group, { ...group, id: "b", orgId: "wrong" }] });
    await expect(groups.list({ offset: 0, limit: 1 })).rejects.toThrow(/outside/);
    for (const value of [{ orgId: "other" }, { id: "wrong" }]) {
      toolCall.mockResolvedValueOnce({ group: { ...group, ...value } });
      await expect(groups.access(group.id, "members", window)).rejects.toThrow(/unexpected group/);
    }
    toolCall.mockResolvedValueOnce({ group }).mockResolvedValueOnce({ members: [{ orgId: "org", groupId: "other", userId: 4 }] });
    await expect(groups.access(group.id, "members", window)).rejects.toThrow(/outside/);
    for (const rows of [[{ ...row, workspace: { id: "other" } }], [row, row], [{ ...row, type: "unknown" }]]) {
      toolCall.mockResolvedValueOnce({ group }).mockResolvedValueOnce({ workspaceGroups: rows });
      await expect(groups.access(group.id, "workspaces", window)).rejects.toThrow(/outside|duplicate|invalid/);
    }
    toolCall.mockResolvedValueOnce({ workspaceGroups: [row] }).mockResolvedValueOnce({ groups: [] });
    await expect(groups.list({ workspaceId: "w", ...window })).rejects.toThrow(/disagree/);
  });

  it("requires Gate and refuses invalid fields before any request", async () => {
    session = await startServer(undefined, { tier: "all" });
    expect((await session.callText("list_org_groups")).text).toContain("requires a Gate token");
    expect((await session.callText("get_group_access", { groupId: " " })).isError).toBe(true);
    expect((await session.callText("list_org_groups", { userId: 1.5 })).isError).toBe(true);
  });
});
