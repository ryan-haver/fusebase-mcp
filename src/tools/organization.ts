import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { GateGroups } from "../gate-groups.js";
import { errorResult, namedResult, jsonResult } from "./helpers.js";

export function registerOrganizationTools(server: McpServer, getClient: ClientProvider): void {
  const groups = async (profile?: string) => {
    const client = await getClient(profile);
    if (!client.gateBridge?.hasGate) throw new Error("Group inspection requires a Gate token with directory access.");
    return new GateGroups(client.gateBridge, client.organizationId);
  };
  const paging = {
    offset: z.number().int().nonnegative().default(0).describe("Start at this zero-based position. Use nextOffset from the previous call."),
    limit: z.number().int().min(1).max(200).default(50).describe("Maximum number of records to return, up to 200"),
    profile: z.string().optional().describe("Agent profile to use for authentication"),
  };
  registerAnnotatedTool(server,
    "list_org_groups",
    "Find organization groups with Gate. Filter by group name, user membership or workspace assignment. Workspace matches include group roles, not effective user permissions.",
    {
      query: z.string().trim().min(1).max(256).optional().describe("Case-insensitive group name substring"),
      userId: z.number().int().nonnegative().optional().describe("Only groups containing this numeric user ID from get_members"),
      workspaceId: z.string().trim().min(1).optional().describe("Only groups assigned to this exact workspace ID from list_workspaces"),
      ...paging,
    }, async ({ profile, ...filter }) => jsonResult(await (await groups(profile)).list(filter)),
  );

  registerAnnotatedTool(server,
    "get_group_access",
    "Review an organization's group assignments with Gate. Choose workspace roles (default) or member IDs. Other access paths may exist.",
    {
      groupId: z.string().trim().min(1).describe("Exact opaque group ID from list_org_groups"),
      view: z.enum(["workspaces", "members"]).default("workspaces").describe("List assigned workspaces or group members by user ID"),
      ...paging,
    }, async ({ profile, groupId, view, ...window }) => jsonResult(await (await groups(profile)).access(groupId, view, window)),
  );

  registerAnnotatedTool(server,
    "get_org_usage",
    "Get organization-wide usage statistics including storage, traffic, member counts, AI credits, and workspace quotas. Each metric shows current vs max values. Useful for monitoring plan limits and resource consumption.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const usage = await client.getOrgUsage();
        return namedResult(usage, "usage");
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
