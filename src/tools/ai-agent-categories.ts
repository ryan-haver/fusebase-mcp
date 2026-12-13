import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse } from "./helpers.js";

export function registerAiAgentCategoriesTools(server: McpServer, getClient: ClientProvider): void {
  // === AI Agent Categories ===

  registerAnnotatedTool(server,
    "list_ai_agent_categories",
    "List all available AI agent categories defined in the organization (such as Sales, Support, Development, Content, etc.). Returns category names, descriptions, and global IDs.",
    {
      orgId: z.string().optional().describe("Optional organization ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ orgId, profile }) => {
      const client = await getClient(profile);
      try {
        const categories = await client.listAiAgentCategories(orgId);
        return jsonResponse(categories, "categories");
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
