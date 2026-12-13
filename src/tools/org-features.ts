import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse } from "./helpers.js";

export function registerOrgFeaturesTools(server: McpServer, getClient: ClientProvider): void {
  // === Org Features ===

  registerAnnotatedTool(server,
    "get_org_features",
    "Get feature flags enabled for the organization. Each feature has an ID, name, and enabled status. Useful for checking what capabilities are available on the current plan.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const features = await client.getOrgFeatures();
        return jsonResponse(features, "features");
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
