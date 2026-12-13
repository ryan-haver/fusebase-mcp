import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse } from "./helpers.js";

export function registerDatabaseEntityTemplatesTools(server: McpServer, getClient: ClientProvider): void {
  // === Database Entity Templates ===

  registerAnnotatedTool(server,
    "get_database_entity_templates",
    "Get schema templates for system and custom tables. The Dashboards token route returns nextPage. With a web session omit pagination to request the web catalog.",
    {
      page: z.number().int().positive().default(1).describe("Page number on the Dashboards gateway"),
      limit: z.number().int().min(1).max(100).default(20).describe("Maximum templates per page on the Dashboards gateway"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ profile, page, limit }) => {
      const client = await getClient(profile);
      try {
        const templates = await client.getDatabaseEntityTemplates(page, limit);
        return jsonResponse(templates, "templates");
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
