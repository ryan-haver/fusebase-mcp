import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse } from "./helpers.js";

export function registerCommentsTools(server: McpServer, getClient: ClientProvider): void {
  // === Comments ===

  registerAnnotatedTool(server,
    "get_comment_threads",
    "List page comment threads and their comments in plain text. Set includeComments to false for a fast overview of counts and resolved status.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      pageId: z.string().describe("Page (note) ID"),
      includeComments: z.boolean().default(true).describe("Fetch individual comments for each thread"),
      offset: z.number().int().nonnegative().optional().describe("Number of threads to skip before fetching comments"),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum number of threads to return. Omit for all threads."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, includeComments, offset, limit, profile }) => {
      const client = await getClient(profile);
      try {
        const threads = await client.getCommentThreads(workspaceId, pageId);
        if (!Array.isArray(threads) || threads.some(t => !t || typeof t !== "object" || Array.isArray(t))) {
          throw new Error("Comments returned an invalid thread list.");
        }
        const start = offset ?? 0;
        const page = threads.slice(start, limit === undefined ? undefined : start + limit);
        const results = [];
        // Keep the client's request queue short, even on long-lived review pages.
        for (let i = 0; i < page.length; i += 4) {
          results.push(...await Promise.all(page.slice(i, i + 4).map(async thread => {
            if (!includeComments) return thread;
            const threadId = thread.thread?.globalId || thread.threadId;
            if (typeof threadId !== "string" || !threadId) {
              throw new Error("A comment thread has no ID. Set includeComments to false to inspect the thread summaries.");
            }
            return { ...thread, commentList: await client.getThreadComments(workspaceId, threadId) };
          })));
        }
        const result = jsonResponse(results, "threads");
        if (limit !== undefined || offset !== undefined) {
          const next = start + page.length;
          Object.assign(result.structuredContent, { total: threads.length, nextOffset: next < threads.length ? next : null });
        }
        return result;
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
