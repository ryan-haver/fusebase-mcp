import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse } from "./helpers.js";

export function registerMentionEntitiesTools(server: McpServer, getClient: ClientProvider): void {
  // === Mention Entities ===

  registerAnnotatedTool(server,
    "get_mention_entities",
    "Get all mentionable entities (users, pages, folders) in a workspace for @-mention autocomplete. Includes member counts, workspace structure overview, and owner info. Useful for understanding workspace scope at a glance.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const entities = await client.getMentionEntities(workspaceId);
        return jsonResponse(entities, "entities");
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
