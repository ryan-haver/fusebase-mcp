import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse } from "./helpers.js";

export function registerLabelsTools(server: McpServer, getClient: ClientProvider): void {
  // === Labels ===

  registerAnnotatedTool(server,
    "get_labels",
    "List the IDs, titles, colors and styles of workspace labels.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const labels = await client.getLabels(workspaceId);
        return jsonResponse(labels.map(label => ({
          id: label.globalId, title: label.title, color: label.color, style: label.style,
        })), "labels");
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
