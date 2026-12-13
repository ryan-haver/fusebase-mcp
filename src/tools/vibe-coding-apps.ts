import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { createAppPage } from "../app-page.js";
import { errorResult, jsonResult } from "./helpers.js";

export function registerVibeCodingAppsTools(server: McpServer, getClient: ClientProvider): void {
  // === Vibe Coding & Apps ===

  registerAnnotatedTool(server,
    "create_interactive_app_page",
    "Create a new FuseBase page embedding a full-width interactive web application, widget, or dashboard (FuseBase Vibe Coding/Apps). Uses a remote-frame block with allowOverWidth=true.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      title: z.string().trim().min(1).describe("Page title for the interactive app"),
      appUrl: z.url({ protocol: /^https?$/ }).describe("HTTP(S) URL of the hosted web application or preview"),
      description: z.string().optional().describe("Optional introductory markdown text above the embedded app"),
      folderId: z.string().optional().describe("Parent folder ID (default: root/default)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ profile, ...options }) => {
      try {
        const receipt = await createAppPage(await getClient(profile), options);
        return { ...jsonResult(receipt), ...(receipt.contentWritten ? {} : { isError: true }) };
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
