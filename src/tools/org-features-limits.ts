import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse } from "./helpers.js";

export function registerOrgFeaturesLimitsTools(server: McpServer, getClient: ClientProvider): void {
  // === Org Features & Limits ===

  registerAnnotatedTool(server,
    "get_org_limits",
    "Get the organization's plan limits including maximum members, storage, traffic, AI credits, workspaces, and other quotas. Use alongside get_org_usage or get_usage_summary to compare current consumption against plan caps.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const limits = await client.getOrgLimits();
        return jsonResponse(limits, "limits");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_usage_summary",
    "Get a condensed snapshot of organization usage vs limits — lighter than get_org_usage. Returns current/max for overall usage, storage, and blots in a single response.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const summary = await client.getUsageSummary();
        return jsonResponse(summary, "summary");
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
