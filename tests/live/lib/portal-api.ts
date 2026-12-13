import { z } from "zod";
import { FusebaseApiError } from "../../../src/write-safety.js";
import { buildClient } from "../../../src/client-factory.js";
import { gateList, gatePayload } from "../../../src/gate-bridge.js";
import { assert } from "./harness.js";
import type { PortalFixtureApi } from "./portal-fixture.js";

export function portalApi() {
  const client = buildClient();
  const orgId = client.organizationId;
  assert(Boolean(orgId) && orgId === process.env.FUSEBASE_ORG_ID, "fixture organization matches configured organization");
  assert(Boolean(client.gateBridge?.hasGate && client.getCookie()), "portal lifecycle needs Gate and cookie authentication");
  const gate = (op: string, args: Record<string, unknown>) =>
    client.gateBridge!.toolCall(op, { orgId, ...args }, "gate", { applyDefaults: false });
  // Test-only adapter for documented admin endpoints without a named MCP wrapper.
  const request = (path: string, options?: RequestInit) => client["request"]<unknown>(path, options);
  const linkSchema = z.object({ magicLinks: z.array(z.object({ id: z.union([z.string(), z.number()]) })) });
  const readLinks = async (workspaceId: string) => {
    const url = `/v2/api/workspaces/${encodeURIComponent(workspaceId)}/details?orgId=${encodeURIComponent(orgId)}`;
    return linkSchema.parse(await request(url)).magicLinks;
  };
  const api: PortalFixtureApi = {
    users: async () => {
      const result = await gate("listOrgUsers", { includeMetadata: false });
      return z.array(z.object({ id: z.number(), email: z.string(), role: z.string() }))
        .parse(gateList(result, "users", "listOrgUsers"));
    },
    pending: async address => {
      const invites = z.array(z.object({ email: z.string() })).parse(gateList(await gate("listOrgInvites", {}), "invites", "listOrgInvites"));
      return invites.some(i => i.email.trim().toLowerCase() === address);
    },
    clients: async workspaceId => {
      const members = gateList(await gate("listPortalMembers", { workspaceId }), "members", "listPortalMembers");
      return z.array(z.object({
        userId: z.number(), email: z.string().nullish(), orgRole: z.string(),
        isFullAccess: z.boolean().nullish(), isPortalManager: z.boolean().nullish(),
      })).parse(members).filter(user => user.orgRole === "client");
    },
    linkCount: async workspaceId => (await readLinks(workspaceId)).length,
    createWorkspace: async title => {
      const result = await gate("createWorkspace", { body: { title } });
      return z.object({ id: z.string().min(1), orgId: z.literal(orgId), title: z.literal(title), isDefault: z.literal(false).optional() })
        .parse(gatePayload(result)).id;
    },
    workspace: async id => {
      try {
        const detail = z.object({
          globalId: z.string(), orgId: z.string(), title: z.string().optional(), name: z.string().optional(),
        }).parse(await client.getWorkspaceDetail(id));
        assert(detail.globalId === id && detail.orgId === orgId, "owned workspace belongs to configured organization");
        const title = detail.title ?? detail.name;
        if (!title) throw new Error("Workspace detail omitted its title; refusing cleanup");
        return { id: detail.globalId, title };
      } catch (error) {
        if (error instanceof FusebaseApiError && error.status === 404) return undefined;
        throw error;
      }
    },
    workspaces: async () => (await client.listWorkspaces()).map(w => ({ id: w.workspaceId, title: w.title })),
    createPortal: async (workspaceId, title) => {
      await client.createPortal(workspaceId, title, `${title.toLowerCase()}.p.nimbusweb.me`, {
        theme: "soft_light", accessMode: "invite-only",
      });
    },
    portals: async () => {
      const portals = z.array(z.object({
        globalId: z.string(), workspaceId: z.string(), domain: z.string().optional(),
      })).parse(await client.listPortals());
      return portals.map(p => ({ id: p.globalId, workspaceId: p.workspaceId, domain: p.domain }));
    },
    invite: async (id, address) => (await client.invitePortalClient(id, address, undefined, { isFullAccess: false })).userId,
    magicLink: async (id, address) => { await client.getPortalMagicLink(id, address); },
    revokeLinks: async workspaceId => {
      const links = await readLinks(workspaceId);
      if (links.length) {
        const query = new URLSearchParams({ orgId });
        for (const link of links) query.append("id", String(link.id));
        await request(`/v2/api/workspaces/${encodeURIComponent(workspaceId)}/magic-links?${query}`, { method: "DELETE" });
      }
      assert((await readLinks(workspaceId)).length === 0, "issued links revoked by fresh read");
    },
    removeMember: async (userId, expectedJoinedAfter) => {
      await gate("removeOrgMember", {
        userId, expectedRole: "client", expectedJoinedAfter: Math.floor(Date.parse(expectedJoinedAfter) / 1000), confirm: true,
      });
    },
    deletePortal: async id => {
      await request(`/v4/api/portal/delete?portalId=${encodeURIComponent(id)}&keepSyncedItems=true`, { method: "DELETE" });
    },
    deleteWorkspace: async id => { await request(`/v1/workspaces/${encodeURIComponent(id)}`, { method: "DELETE" }); },
  };
  return { client, api, orgId };
}
