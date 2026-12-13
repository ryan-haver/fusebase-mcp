import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResponse, namedResult } from "./helpers.js";

/** Legacy events use epoch seconds. Newer events may use milliseconds or ISO dates. */
function activityTime(value: unknown): number {
  if (typeof value !== "object" || !value) return NaN;
  const item = value as Record<string, unknown>;
  for (const key of ["time", "updatedAt", "updated", "createdAt", "created"]) {
    const raw = item[key];
    if (typeof raw !== "number" && (typeof raw !== "string" || !raw.trim())) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n < 10_000_000_000 ? n * 1000 : n;
    if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw)) {
      const date = Date.parse(raw);
      if (Number.isFinite(date)) return date;
    }
  }
  return NaN;
}

export function registerCollaborationCommunicationTools(server: McpServer, getClient: ClientProvider): void {
  // === Collaboration & Communication ===
  registerAnnotatedTool(server,
    "fusebase_poll_mentions",
    "Poll the Fusebase activity stream for new @mentions or comments directed at this profile. Use filterText to narrow results to only items mentioning a specific display name.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      since: z.number().int().nonnegative().optional().describe("Unix timestamp (ms). Only return activities occurring strictly after this timestamp."),
      filterText: z.string().optional().describe("Case-insensitive text filter. Only return items whose content contains this string (e.g. agent display name like 'Agent PM')."),
      profile: z.string().optional().describe("Agent profile to use for polling (e.g. agent-pm). Determines which account's feed is read."),
    }, async ({ workspaceId, since, filterText, profile }) => {
      const client = await getClient(profile);
      try {
        const stream = await client.getActivityStream(workspaceId);

        const result = { ...stream };
        const lower = filterText?.toLowerCase();
        for (const category of ["mentions", "comments", "notes"] as const) {
          const items = stream[category] ?? [];
          if (!Array.isArray(items)) throw new Error(`Invalid ${category} in the activity stream.`);
          result[category] = items.filter(item =>
            (since === undefined || activityTime(item) > since)
            && (!lower || JSON.stringify(item)?.toLowerCase().includes(lower)));
        }
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  registerAnnotatedTool(server,
    "fusebase_post_comment",
    "Create a new comment thread on a Fusebase page. The comment is anchored to a specific block (targetId) or to the page itself. Use this to leave feedback, ask questions, or communicate with human collaborators.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      noteId: z.string().optional().describe("Page (note) ID to comment on"),
      pageId: z.string().optional().describe("Page (note) ID to comment on (alias for noteId)"),
      text: z.string().describe("Plain text of the comment"),
      targetId: z.string().optional().describe("Block ID to anchor the comment to (e.g. 'b164359351_1'). Omit to comment on the page itself."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, noteId, pageId, text, targetId, profile }) => {
      const client = await getClient(profile);
      try {
        const effectiveNoteId = noteId || pageId;
        if (!effectiveNoteId) {
          return {
            content: [{ type: "text" as const, text: "Error: Either 'noteId' or 'pageId' must be provided." }],
            isError: true,
          };
        }
        const result = await client.postComment(workspaceId, effectiveNoteId, text, targetId);
        return {
          structuredContent: { workspaceId, pageId: effectiveNoteId, result: result ?? null },
          content: [
            { type: "text" as const, text: `Comment posted successfully.\n${JSON.stringify(result, null, 2)}` },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_reply_comment",
    "Reply to an existing comment thread on a Fusebase page. Use get_comment_threads first to find the thread ID, then reply to continue the conversation.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      threadId: z.string().describe("Thread ID to reply to (from get_comment_threads)"),
      text: z.string().describe("Plain text of the reply"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, threadId, text, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.replyToThread(workspaceId, threadId, text);
        return {
          structuredContent: { workspaceId, threadId, result: result ?? null },
          content: [
            { type: "text" as const, text: `Reply posted successfully.\n${JSON.stringify(result, null, 2)}` },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_resolve_thread",
    "Resolve (close) a comment thread after it has been addressed. Use get_comment_threads to find thread IDs.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      threadId: z.string().describe("Thread ID to resolve"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, threadId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.resolveThread(workspaceId, threadId);
        return {
          structuredContent: { workspaceId, threadId, result: result ?? null },
          content: [
            { type: "text" as const, text: `Thread resolved successfully.\n${JSON.stringify(result, null, 2)}` },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_task_usage",
    "Get usage counts and plan limits for deadline dates and reminders in a workspace. Check reached before scheduling more.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const usage = await client.getTaskUsage(workspaceId);
        return jsonResponse(usage, "usage");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_recently_updated_notes",
    "List recently updated notes across accessible workspaces in the organization.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const notes = await client.getRecentlyUpdatedNotes();
        return namedResult(notes, "notes");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_task_count",
    "Get the total number of tasks in a workspace as a single count. Lightweight alternative to search_tasks when you only need the quantity, not the task details.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.getTaskCount(workspaceId);
        return {
          structuredContent: { workspaceId, count: result.count },
          content: [
            {
              type: "text" as const,
              text: `Workspace ${workspaceId} has ${result.count} tasks.`,
            },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_workspace_detail",
    "Get full workspace metadata including internal IDs, organization binding, creator userId, and creation/update timestamps. Provides deeper detail than list_workspaces. Useful for debugging or workspace administration.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const detail = await client.getWorkspaceDetail(workspaceId);
        return jsonResponse(detail, "detail");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_workspace_emails",
    "Get email-to-note routing records for a workspace. Each includes a user ID and notesEmail, which can be an alias or a full address. If it is an alias, confirm the full address in FuseBase before using it.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const emails = await client.getWorkspaceEmails(workspaceId);
        // The web API also returns a single alias. Preserve text clients' existing shape.
        const records = Array.isArray(emails) ? emails : [emails];
        if (workspaceId !== "default" && records.some(record => record.workspaceId !== workspaceId)) {
          throw new Error("Email routing data returned for a different workspace. Check the requested ID.");
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(emails) }],
          structuredContent: { emails: records },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_file_count",
    "Get the total count of files stored across all workspaces in the organization, or in a specific workspace. Lightweight check for storage auditing — use list_files for detailed file listings.",
    {
      workspaceId: z.string().optional().describe("Optional workspace ID to filter file count"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.getFileCount({ workspaceId });
        return {
          structuredContent: { ...(workspaceId && { workspaceId }), count: result.count },
          content: [
            {
              type: "text" as const,
              text: `Total files: ${result.count}`,
            },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_ai_usage",
    "Get AI feature usage for the organization showing current consumption vs maximum allowed. Tracks AI credits used across all workspaces. Useful for monitoring AI quota before heavy AI operations.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const usage = await client.getAiUsage();
        return {
          structuredContent: { current: usage.current, max: usage.max },
          content: [
            {
              type: "text" as const,
              text: `AI Usage: ${usage.current}/${usage.max}`,
            },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_org_permissions",
    "Get comprehensive organization permissions including all workspace memberships, role assignments, user avatars, and per-member usage data. More detailed than get_members — includes cross-workspace permission mapping.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        // The full upstream response can include private pending invitation links.
        const { workspaceMembers, orgMembers, permissions, users, avatars, usage } = await client.getOrgPermissions();
        return jsonResponse({ workspaceMembers, orgMembers, permissions, users, avatars, usage });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_workspace_info",
    "Get workspace billing info including quota reset dates and plan details. Shows when usage counters reset and the organization's current billing cycle. Useful for understanding rate limits and renewal timing.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const info = await client.getWorkspaceInfo(workspaceId);
        return jsonResponse(info, "info");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_note_tags",
    "Get tags applied to a specific page/note. Unlike get_tags which returns workspace-wide tag vocabulary, this returns only the tags on one particular page. Use for checking a page's categorization.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      pageId: z.string().describe("Page (note) ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, profile }) => {
      const client = await getClient(profile);
      try {
        const tags = await client.getNoteTags(workspaceId, pageId);
        return jsonResponse(tags, "tags");
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
