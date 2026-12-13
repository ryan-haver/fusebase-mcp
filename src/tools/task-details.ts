import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, namedResult } from "./helpers.js";

export function registerTaskDetailsTools(server: McpServer, getClient: ClientProvider): void {
  // === Task Details ===

  registerAnnotatedTool(server,
    "get_task_description",
    "Get the full rich-text description and detailed properties of a specific task. Use this when search_tasks provides insufficient detail. Returns the task's complete content including formatted description.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      taskId: z.string().describe("Task ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, taskId, profile }) => {
      const client = await getClient(profile);
      try {
        const desc = await client.getTaskDescription(workspaceId, taskId);
        return namedResult(desc, "description");
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
