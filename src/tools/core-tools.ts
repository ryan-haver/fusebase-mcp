import { sessionHealth } from "../session-health.js";
import { fileContent } from "./file-content.js";
import { decodeUpload } from "../attachments.js";
import { publicErrorMessage } from "../error-redaction.js";
import { connections } from "../tool-connections.js";
import type { ToolCatalog } from "../tool-catalog.js";
import { normalizeProfile } from "../config.js";
import { registerAnnotatedTool } from "./registry.js";
import { guidesAvailable as guidesAvailableNow, GUIDES_MISSING as GUIDES_MISSING_TEXT } from "../guide-loader.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";

import { createdPageId, folderTree, isoSeconds, pageVersion } from "../gate-notes.js";
import { assertValidProfile, loadEncryptedCookie, listConfiguredProfiles } from "../crypto.js";
import type { ContentBlock } from "../content-schema.js";
import { validateBlocks } from "../content-validation.js";
import { errorResult, guessMime, jsonResponse, jsonResult, resolveDownloadPath } from "./helpers.js";
import { contentVersionField, markdownReceipt, readContent, revisionField, writeMarkdown } from "./page-content.js";
import { textWindow, windowFields } from "./text-window.js";
import { connectionInfo } from "../mcp-features.js";
import { versionInfo } from "../version.js";

const gateFormatField = z.enum(["html", "text"]).optional().describe(
  "Classic token-only writes. Render Markdown as escaped HTML (default) or send the original source as literal text. Never accepts raw HTML.",
);

function checkGateFormat(format: string | undefined, cookie: string, version: string, markdown?: string, replace = false) {
  if (format !== undefined && (cookie || version !== "v2" || !markdown?.trim() || replace)) {
    throw new Error("gateFormat requires classic Markdown creation or append on a token-only profile.");
  }
}

function taskReceipt(result: unknown, workspaceId: string, id?: string) {
  const object = z.record(z.string(), z.unknown());
  if (result === undefined && id) return jsonResult({ workspaceId, taskId: id, success: true });
  const response = object.safeParse(result);
  const problem = "Task change was not confirmed. Inspect search_tasks before retrying.";
  if (!response.success || response.data.success === false) throw new Error(problem);
  const task = object.safeParse(response.data.task ?? response.data);
  if (!task.success || task.data.success === false) throw new Error(problem);
  const { globalId, taskId, id: localId, workspaceId: space } = task.data;
  const identifiers = [globalId, taskId, localId].flatMap(value => {
    if (typeof value === "number" && Number.isSafeInteger(value)) return [String(value)];
    if (typeof value === "string" && value.trim()) return [value.trim()];
    return [];
  });
  if (space && space !== workspaceId) throw new Error(problem);
  if (id && identifiers.length && !identifiers.includes(id)) throw new Error(problem);
  const resolved = identifiers[0] ?? id;
  if (!resolved) throw new Error("A task identifier was missing. Inspect search_tasks before creating the task again.");
  return jsonResult({ ...task.data, workspaceId, taskId: resolved, success: true });
}

function classicReceipt(workspaceId: string, id: string, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: { id, workspaceId, contentVersion: "v2", contentWritten: true },
  };
}

interface CoreToolsOptions {
  getCatalog: () => ToolCatalog;
  routingHeaders?: boolean;
  setActiveProfile?: (profile?: string) => void;
  getActiveProfile?: () => string | undefined;
}

export function registerCoreTools(
  server: McpServer,
  getClient: ClientProvider,
  options: CoreToolsOptions
): void {

  // A gateway can route by a small public enum without inspecting page text or recording tenant IDs.
  const versionField = options.routingHeaders
    ? contentVersionField.meta({ ...contentVersionField.meta(), "x-mcp-header": "Content-Version" })
    : contentVersionField;

  // === Auth ===

  registerAnnotatedTool(server,
    "refresh_auth",
    "Refresh Fusebase authentication cookies by re-launching a Playwright browser session. Use this when other tools return 401/auth errors. Set interactive=true to open a visible browser window for manual login. Reports cookie age when available.",
    {
      interactive: z
        .boolean()
        .optional()
        .describe(
          "If true, opens a visible browser for manual login. If false (default), tries headless session reuse.",
        ),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ interactive, profile }) => {
      const client = await getClient(profile);
      try {
        const success = interactive
          ? await client.refreshAuthInteractive()
          : await client.refreshAuth(true); // forceFresh=true to always re-auth
        if (success) {
          // Report cookie age when available
          let cookieInfo = "Authentication refreshed successfully. Cookies updated.";
          try {
            const stored = loadEncryptedCookie(normalizeProfile(profile || options.getActiveProfile?.()));
            if (stored?.savedAt) {
              const ageMs = Date.now() - new Date(stored.savedAt).getTime();
              const ageMin = Math.round(ageMs / 60_000);
              cookieInfo += ` Cookie age: ${ageMin}min.`;
              if (stored.meta?.cookieCount) {
                cookieInfo += ` ${stored.meta.cookieCount} cookies stored.`;
              }
            }
          } catch { /* crypto unavailable */ }
          return {
            structuredContent: { refreshed: true },
            content: [{ type: "text" as const, text: cookieInfo }],
          };
        }
        return {
          content: [{
            type: "text" as const,
            text: "Authentication refresh failed. Try: (1) fusebase-auth --no-proxy, or (2) set interactive=true on this tool.",
          }],
          isError: true,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        let hint = "";
        if (msg.includes("Timeout") || msg.includes("timeout")) {
          hint = " Hint: The proxy may be unreachable — try: fusebase-auth --no-proxy";
        }
        return errorResult(`${msg}${hint}`);
      }
    },
  );

  registerAnnotatedTool(server,
    "list_agent_profiles",
    "List local token and cookie profiles, including cookie age when available. This reflects stored files only. Use check_session_health to verify a connection.",
    {},
    async () => {
      try {
        const profiles = listConfiguredProfiles();
        return jsonResult({ activeProfile: options.getActiveProfile?.() || "default", profiles });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "switch_active_profile",
    "Switch the active default agent authentication profile for subsequent tool calls in this session.",
    {
      profile: z.string().trim().min(1).describe("Agent profile name (e.g. 'agent-architect', 'agent-dev', or 'default')"),
    },
    async ({ profile }) => {
      try {
        const next = profile === "default" ? undefined : profile;
        assertValidProfile(next);
        if (options.setActiveProfile) {
          options.setActiveProfile(next);
        }
        return {
          structuredContent: { activeProfile: profile },
          content: [
            {
              type: "text" as const,
              text: `Active profile switched to '${profile}'.`,
            },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "check_session_health",
    "Check Gate, Dashboards and the web session independently without launching a browser. Reports each gateway's negotiated MCP version, explicit Markdown v3 grants, configuration issues and cookie age when available.",
    {
      profile: z.string().optional().describe("Active profile by default"),
    },
    async ({ profile }) => {
      const selected = normalizeProfile(profile || options.getActiveProfile?.());
      return sessionHealth(await getClient(profile, { probe: true }), selected);
    },
  );

  // === Workspaces ===

  registerAnnotatedTool(server,
    "list_workspaces",
    "List all workspaces in your Fusebase organization with their IDs, titles, and colors. Use this first to discover workspace IDs needed by most other tools.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        return jsonResponse(await client.listWorkspaces(), "workspaces");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // === Pages ===

  registerAnnotatedTool(server,
    "search_pages",
    "Find pages by keyword in titles and body text (Gate, ranked with snippets), exact tag (Gate), or title substring (web session). The default is text with Gate, title otherwise. Use returned page ids with get_page_content. Follow nextOffset even on empty title pages.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID from list_workspaces"),
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP page resource links when available for this profile and policy."),
      query: z.string().trim().min(1).optional().describe("Search words, title substring, or exact tag name. Omit to ask interactively on clients with form input."),
      match: z.enum(["text", "title", "tag"]).optional().describe("Search method. Full text includes nested folders. Tag covers the whole workspace."),
      folderId: z.string().trim().min(1).optional().describe("Optional folder for text or title search"),
      limit: z.number().int().min(1).max(100).default(20).describe("Maximum matches to return (1–100)"),
      offset: z.number().int().nonnegative().default(0).describe("Previous nextOffset for title or tag searches. Full text returns the top matches only."),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ workspaceId, profile, query, includeLinks: _links, ...options }) => {
      if (!query) return errorResult("Provide a search query.");
      return jsonResult(await (await getClient(profile)).searchPages(workspaceId, { ...options, query }));
    },
  );

  registerAnnotatedTool(server,
    "list_pages",
    "List compact page summaries with nextOffset. Without folderId the web session lists the workspace and Gate lists the default folder. Use search_pages for workspace-wide keyword search.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP page resource links when available for this profile and policy."),
      folderId: z
        .string()
        .optional()
        .describe("Folder ID to filter by (default: root)"),
      parentId: z
        .string()
        .optional()
        .describe("Parent folder ID to filter by (alias for folderId)"),
      limit: z
        .number().int().positive()
        .optional()
        .default(100)
        .describe("Max pages to return (default: 100)"),
      offset: z.number().int().nonnegative().optional().default(0).describe("Pagination offset (default: 0)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, folderId, parentId, limit, offset, profile }) => {
      const client = await getClient(profile);
      try {
        if (folderId && parentId && folderId !== parentId) throw new Error("folderId and parentId disagree. Provide one folder.");
        const effectiveFolderId = folderId || parentId || "root";
        const result = await client.listPages(workspaceId, {
          rootId: effectiveFolderId,
          limit,
          offset,
        });
        const next = offset + result.items.length;
        const scope = result.scope ?? (effectiveFolderId === "root" ? "workspace" : "folder");
        return jsonResult({
          total: result.total, scope,
          ...(scope === "folder" ? { folderId: result.folderId ?? effectiveFolderId } : {}),
          nextOffset: next > offset && next < result.total ? next : null,
          pages: result.items.map((n) => ({
            id: n.globalId, title: n.title, parentId: n.parentId,
            ...pageVersion(n.contentVersion),
            createdAt: isoSeconds(n.createdAt), updatedAt: isoSeconds(n.updatedAt),
            size: n.size, favorite: n.favorite, shared: n.shared, emoji: n.emoji,
          })),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_page",
    "Read page metadata by ID. Gate supplies a summary. Size, sharing and emoji metadata require a web session.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      pageId: z.string().describe("Page (note) ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, profile }) => {
      const client = await getClient(profile);
      try {
        return jsonResponse(await client.getPage(workspaceId, pageId), "page");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_recent_pages",
    "Get recently accessed pages in a workspace, sorted by last access time. Useful for finding what the user was last working on. Returns up to the specified limit (default 10).",
    {
      workspaceId: z.string().describe("Workspace ID"),
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP page links for the active profile under an unfiltered policy."),
      limit: z.number().int().positive().default(10).describe("Max pages to return (default 10)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, limit, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.getRecentPages(workspaceId, limit);
        return jsonResult({
          count: result.count,
          pages: result.notes.map(n => ({
            id: n.globalId, title: n.title, updatedAt: isoSeconds(n.updatedAt), size: n.size,
            ...pageVersion(n.contentVersion),
          })),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "create_page",
    "Create a page, optionally in a folder with initial Markdown or classic blocks. For native Markdown and revision-checked writes use contentVersion='markdown_v3' with a supported Gate token.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      title: z.string().trim().min(1).describe("Page title"),
      contentVersion: versionField,
      gateFormat: gateFormatField,
      folderId: z
        .string().trim().min(1)
        .optional()
        .describe("Parent folder ID (default: root/default)"),
      parentId: z
        .string().trim().min(1)
        .optional()
        .describe("Parent folder ID (alias for folderId)"),
      markdown: z
        .string()
        .optional()
        .describe("Markdown string for initial page content. Auto-converted to Fusebase format. Supports # headings, **bold**, *italic*, ~~strikethrough~~, `code`, [links](url), - lists, 1. numbered, ---, > blockquotes, ```code```. For advanced blocks use 'blocks' instead."),
      blocks: z
        .array(z.unknown())
        .optional()
        .describe("Structured ContentBlock[] array for initial page content. Supports all block types: paragraph, heading, list, code, blockquote, divider, toggle, hint, collapsible-heading, image, file, bookmark, remote-frame, outline, button, step, step-aggregator, table, and grid."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, title, folderId, parentId, markdown, blocks, contentVersion, gateFormat, profile }) => {
      const client = await getClient(profile);
      try {
        if (folderId && parentId && folderId !== parentId) throw new Error("folderId and parentId disagree. Provide one destination.");
        if (markdown !== undefined && blocks !== undefined) throw new Error("Provide only one of markdown or blocks.");
        checkGateFormat(gateFormat, client.getCookie(), contentVersion, markdown);
        const effectiveFolderId = folderId || parentId;
        if (contentVersion === "markdown_v3") {
          if (blocks !== undefined) throw new Error("Markdown v3 accepts markdown only. Omit blocks.");
          const note = await client.markdownNote(workspaceId, { action: "create", title, parentId: effectiveFolderId, markdown });
          return markdownReceipt(workspaceId, note);
        }
        const cookie = client.getCookie();
        if (blocks && !cookie) throw new Error("Structured blocks require a session cookie. No page was created.");
        const initialBlocks = blocks ? validateBlocks(blocks)
          : markdown && cookie ? (await import("../markdown-parser.js")).markdownToSchema(markdown) : [];
        if (cookie && markdown?.trim() && !initialBlocks.length) throw new Error("Initial Markdown produced no blocks. No page was created.");
        const preparedGate = !cookie && markdown?.trim()
          ? (await import("../gate-content.js")).prepareGateContent(markdown, gateFormat) : undefined;
        const page = await client.createPage(workspaceId, title, effectiveFolderId);
        const id = createdPageId(page, workspaceId);
        const result: Record<string, unknown> = {
          id,
          contentVersion: "v2",
          title: page.title,
          parentId: page.parentId,
          workspaceId: page.workspaceId || workspaceId,
          createdAt: isoSeconds(page.createdAt),
        };

        // Write initial content if provided
        if (markdown?.trim() || initialBlocks.length) {
          let writeResult: { success: boolean; error?: string };
          try {
            writeResult = cookie
              ? await (await import("../yjs-ws-writer.js")).writeContentViaWebSocket(client.host, workspaceId, id, cookie, initialBlocks, { replace: true, timeout: 20000 })
              : await client.appendPageContent(workspaceId, id, { markdown, preparedGate });
          } catch (error) {
            writeResult = { success: false, error: publicErrorMessage(error) };
          }

          result.contentWritten = writeResult.success;
          if (!writeResult.success) {
            // A page exists. An interrupted content write has an unknown outcome.
            result.contentError = publicErrorMessage(writeResult.error ?? "Write unconfirmed");
            return {
              content: [{ type: "text" as const, text: `Page created. Verify its content before retrying. ${JSON.stringify(result, null, 2)}` }],
              structuredContent: result,
              isError: true,
            };
          }
        }

        return jsonResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "update_page",
    "Rename a page or folder, move it, or do both with a web session. With a Gate token alone, only page moves are supported. Use move_page for cross-workspace moves.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      pageId: z.string().trim().min(1).describe("Page or folder ID to update"),
      title: z
        .string().trim().min(1)
        .optional()
        .describe("New title/name for the page or folder"),
      parentId: z
        .string().trim().min(1)
        .optional()
        .describe("New parent folder ID to move the page into"),
      folderId: z
        .string().trim().min(1)
        .optional()
        .describe("New parent folder ID to move the page into (alias for parentId)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, title, parentId, folderId, profile }) => {
      const client = await getClient(profile);
      try {
        if (folderId && parentId && folderId !== parentId) throw new Error("folderId and parentId disagree. Provide one destination.");
        const effectiveParentId = parentId || folderId;
        if (!title?.trim() && !effectiveParentId?.trim()) throw new Error("Provide a title or destination folder.");
        if (!client.getCookie() && client.gateBridge?.hasGate) {
          if (title) throw new Error("Renaming a classic page needs a web session. Omit title to move with Gate.");
          return jsonResult({ success: true, ...await client.movePageAndResolve(workspaceId, pageId, { folderId: effectiveParentId }) });
        }
        const updates: { title?: string; parentId?: string } = {};
        if (title) updates.title = title;
        if (effectiveParentId) updates.parentId = effectiveParentId;
        await client.upsertPage(workspaceId, pageId, updates);
        const actions = [];
        if (title) actions.push(`renamed to "${title}"`);
        if (effectiveParentId) actions.push(`moved to folder ${effectiveParentId}`);
        return {
          content: [
            {
              type: "text" as const,
              text: `Page ${pageId} updated: ${actions.join(", ")}.`,
            },
          ],
          structuredContent: { success: true, workspaceId, pageId, ...updates },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_page",
    "[DESTRUCTIVE] Delete a page through the web session. Treat as irreversible. Verify the page ID first. Use trash_workspace_items with Gate for a recoverable alternative.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      pageId: z.string().trim().min(1).describe("Page (note) ID to delete"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, profile }) => {
      const client = await getClient(profile);
      try {
        await client.deletePage(workspaceId, pageId);
        return {
          content: [
            {
              type: "text" as const,
              text: `Page ${pageId} deleted successfully.`,
            },
          ],
          structuredContent: { success: true, workspaceId, pageId },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "move_page",
    "Move a page. Omit folderId for Unsorted. With Gate, a cross-workspace move always lands in Unsorted. Use the returned pageId for future calls because the ID may change.",
    {
      workspaceId: z.string().trim().min(1).describe("Source workspace ID"),
      pageId: z.string().trim().min(1).describe("Page to move"),
      targetWorkspaceId: z.string().trim().min(1).optional().describe("Destination workspace, if different"),
      folderId: z.string().trim().min(1).optional().describe("Destination folder, or root for Unsorted"),
      parentId: z.string().trim().min(1).optional().describe("Alias for folderId"),
      previewVersion: z.string().trim().min(1).max(128).optional()
        .describe("Gate private-space move only. Use the exact preview version after reviewing access changes and obtaining explicit user approval."),
      profile: z.string().optional().describe("Named authentication profile"),
    }, async ({ workspaceId, pageId, targetWorkspaceId, folderId, parentId, previewVersion, profile }) => {
      if (folderId && parentId && folderId !== parentId) throw new Error("folderId and parentId disagree. Provide one destination.");
      const client = await getClient(profile);
      const effectiveFolder = folderId || parentId;
      const moved = await client.movePageAndResolve(workspaceId, pageId, {
        targetWorkspaceId, folderId: effectiveFolder, ...(previewVersion ? { previewVersion } : {}),
      });
      return jsonResult({
        success: true, ...moved,
        message: moved.idChanged ? `Page moved. Use its new ID ${moved.pageId}.` : `Page ${pageId} moved.`,
        destinationWorkspaceId: moved.destinationWorkspaceId || targetWorkspaceId || workspaceId,
        destinationFolderId: moved.destinationFolderId || effectiveFolder || "root",
      });
    },
  );

  // === Folders ===

  registerAnnotatedTool(server,
    "list_folders",
    "List all visible workspace folders as a nested tree with child folders and available icons. Use folder IDs to filter list_pages or as parentId when creating pages.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const folders = await client.listFolders(workspaceId);
        return jsonResponse(folderTree(folders), "folders");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "create_folder",
    "Create a new folder in a Fusebase workspace for organizing pages. Can be created at the root or nested inside an existing parent folder.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      title: z.string().trim().min(1).describe("Folder name"),
      parentId: z
        .string().trim().min(1)
        .optional()
        .describe("Parent folder ID for nesting (default: workspace root)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, title, parentId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.createFolder(
          workspaceId,
          title,
          parentId,
        );
        const id = result?.globalId || (result && "id" in result && result.id);
        if (typeof id !== "string" || !id.trim() || (result.workspaceId && workspaceId !== "default" && result.workspaceId !== workspaceId)) {
          throw new Error("Folder creation returned a missing ID or unexpected workspace. Check list_folders before retrying.");
        }
        return jsonResult({ ...result, workspaceId: result.workspaceId || workspaceId, id });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // === Attachments & Files ===

  registerAnnotatedTool(server,
    "get_page_attachments",
    "Get all attachments (images, files, audio recordings) embedded in a specific page. Returns file names, MIME types, sizes, and UUIDs. Useful for auditing media content or finding downloadable assets.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      pageId: z.string().describe("Page (note) ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, profile }) => {
      const client = await getClient(profile);
      try {
        const attachments = await client.getAttachments(workspaceId, pageId);
        return jsonResponse(attachments.map(a => ({
          id: a.globalId, name: a.displayName, type: a.type, mime: a.mime, size: a.size, role: a.role,
        })), "attachments");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "list_files",
    "List all uploaded files across a workspace with names, sizes, formats, and URLs. Supports pagination with limit and offset. Different from get_page_attachments — this covers workspace-wide file storage.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      limit: z.number().int().positive().default(25).describe("Max files to return (default 25)"),
      offset: z.number().int().nonnegative().default(0).describe("Starting index for pagination"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, limit, offset, profile }) => {
      const client = await getClient(profile);
      try {
        const files = await client.listFiles(workspaceId, limit, offset);
        return jsonResponse(files.map(f => ({
          id: f.globalId, filename: f.filename, format: f.format, size: f.size, type: f.type, url: f.url, createdAt: isoSeconds(f.createdAt),
        })), "files");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "upload_file",
    "Upload base64 file content through a web session and associate it with a page. Returns the attachment ID and URL path. For stored files with Gate use attach_gate_file.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      pageId: z.string().describe("Page (note) ID to attach the file to"),
      content: z.string().describe("File content as standard base64, up to 32 MiB decoded. Omit any data URL prefix."),
      filename: z.string().describe("File name with extension (e.g. 'report.pdf')"),
      mime: z.string().optional().describe("MIME type (auto-detected from extension if omitted)"),
      role: z.enum(["attachment", "inline"]).optional().describe("'attachment' (default) or 'inline' for embedded images"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, content, filename, mime, role, profile }) => {
      try {
        const buffer = decodeUpload(content, filename);
        const client = await getClient(profile);
        const detectedMime = mime || guessMime(filename);
        const result = await client.uploadFile(
          workspaceId,
          pageId,
          buffer,
          filename,
          detectedMime,
          role || "attachment",
        );
        return jsonResult({ success: true, ...result, size: buffer.length });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "download_attachment",
    "Download a file attachment from a FuseBase page. Supports native MCP image rendering, local file downloading to disk (saving LLM context), or base64 data. Use get_page_attachments to find attachment IDs first.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      attachmentId: z.string().describe("Attachment ID (from get_page_attachments)"),
      filename: z.string().describe("Original filename of the attachment"),
      saveToDisk: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, writes the file to local disk and returns the local file path instead of large base64 text"),
      overwrite: z.boolean().optional().describe("Replace an existing file only after a complete and verified download. Defaults to false."),
      expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe("Reject a download unless the SHA-256 checksum matches this value."),
      outputPath: z.string().min(1).optional().describe("Optional destination file name or relative path inside the download directory (data/downloads, or FUSEBASE_DOWNLOAD_DIR). Paths outside it are rejected."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, attachmentId, filename, saveToDisk, outputPath, overwrite, expectedSha256, profile }) => {
      try {
        const toFile = saveToDisk || outputPath ? resolveDownloadPath(filename, outputPath) : undefined;
        if (toFile && options.getCatalog().remote) throw new Error("Saving downloads on this HTTP server is disabled. Request inline content instead.");
        if (overwrite && !toFile) throw new Error("Set saveToDisk=true or outputPath to use overwrite.");
        const client = await getClient(profile);
        const result = await client.downloadAttachment(workspaceId, attachmentId, filename, { toFile, overwrite, expectedSha256 });
        return fileContent(filename, result, toFile);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // === Tags & Labels ===

  registerAnnotatedTool(server,
    "get_tags",
    "Get all tags in a workspace. Supply pageId with a web session to get only the tags applied to that page. Use update_page_tags to change them.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      pageId: z
        .string()
        .optional()
        .describe("Page ID (if omitted, returns workspace tags)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, profile }) => {
      const client = await getClient(profile);
      try {
        if (pageId) return jsonResponse(await client.getPageTags(workspaceId, pageId), "tags");
        const result = await client.getTags(workspaceId);
        if (result.workspaceId !== workspaceId && workspaceId !== "default") {
          throw new Error("Workspace tags returned for a different workspace. Check the requested ID.");
        }
        // Gate returns strings. Preserve web tag metadata for text clients and expose the same
        // string list through structuredContent on either route.
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: { workspaceId: result.workspaceId, tags: result.tags.map(t => typeof t === "string" ? t : t.tag) },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "update_page_tags",
    "Add or remove named tags through Gate or a web session, preserving other tags. Default replace mode requires a web session. An empty array in replace mode removes every tag.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      pageId: z.string().trim().min(1).describe("Page ID"),
      tags: z.array(z.string().trim().min(1).max(128)).describe("Tag names to add, remove or set"),
      mode: z.enum(["replace", "add", "remove"]).default("replace").describe("Change only these tags or replace the entire set"),
      profile: z.string().optional().describe("Named authentication profile"),
    }, async ({ workspaceId, pageId, tags, mode, profile }) => {
      const client = await getClient(profile);
      if (mode !== "replace") return jsonResult(await client.changePageTags(workspaceId, pageId, tags, mode));
      const result = await client.updatePageTags(workspaceId, pageId, tags);
      return jsonResult({ pageId, mode, ...result });
    },
  );

  // === Members (core) ===

  registerAnnotatedTool(server,
    "get_members",
    "Get members of a workspace or the entire organization if workspaceId is omitted. Workspace members include roles and privileges; org members include user profiles with emails. Useful for finding collaborators or checking permissions.",
    {
      workspaceId: z
        .string()
        .optional()
        .describe("Workspace ID (if omitted, returns org members)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        return jsonResponse(await client.memberDirectory(workspaceId), "members");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // === Page Content (core) ===

  registerAnnotatedTool(server,
    "get_page_content",
    "Read a page. Prefer Markdown for compact output. For large documents use maxLength, then pass the returned nextOffset as offset plus contentHash to detect edits. For native Markdown pass contentVersion='markdown_v3' to get the current revision.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      pageId: z.string().trim().min(1).describe("Page (note) ID"),
      contentVersion: versionField,
      format: z.enum(["html", "markdown"]).optional().describe("Defaults to HTML for classic pages and Markdown for v3"),
      ...windowFields,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile, ...args }) => readContent(await getClient(profile), args),
  );

  registerAnnotatedTool(server,
    "append_page_content",
    "Append to a classic page or native Markdown v3 note. For v3, supply the last revision to avoid writing after a concurrent edit.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      pageId: z.string().trim().min(1).describe("Page (note) ID to append to"),
      contentVersion: versionField,
      revision: revisionField,
      gateFormat: gateFormatField,
      markdown: z
        .string()
        .optional()
        .describe("Markdown content to append (headings, lists, code, tables, bold, links, etc.)"),
      blocks: z
        .array(z.unknown())
        .optional()
        .describe("Structured ContentBlock[] array to append. Supports all block types including table (with text titles, progress bars, singleselect badges, date timestamps), toggle, hint, code, etc."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ workspaceId, pageId, markdown, blocks, contentVersion, revision, gateFormat, profile }) => {
      const client = await getClient(profile);
      try {
        checkGateFormat(gateFormat, client.getCookie(), contentVersion, markdown);
        if (contentVersion === "markdown_v3") return await writeMarkdown(() => client, workspaceId, { pageId, markdown, blocks, revision, replace: false });
        if (revision !== undefined) throw new Error("Revision checks require contentVersion='markdown_v3'.");
        if (markdown !== undefined && blocks !== undefined) throw new Error("Provide only one of markdown or blocks.");
        if (!markdown?.trim() && !blocks?.length) {
          return {
            content: [{ type: "text" as const, text: "Error: Either 'markdown' or 'blocks' must be provided." }],
            isError: true,
          };
        }

        if (blocks && !client.getCookie()) throw new Error("Structured blocks require a session cookie. Use markdown for Gate.");
        const result = await client.appendPageContent(workspaceId, pageId, {
          markdown,
          ...(gateFormat && markdown ? { preparedGate: (await import("../gate-content.js")).prepareGateContent(markdown, gateFormat) } : {}),
          blocks: blocks ? validateBlocks(blocks) : undefined,
        });

        if (!result.success) {
          return {
            content: [{ type: "text" as const, text: `Append failed: ${publicErrorMessage(result.error)}` }],
            isError: true,
          };
        }

        return classicReceipt(workspaceId, pageId, `Successfully appended content to page ${pageId}.`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "update_page_content",
    "Replace a page, or append with replace=false. Classic replacement uses the session editor. For native Markdown v3 replacement, supply the revision from get_page_content to preview. Repeat with confirm=true only after explicit approval. Re-read and reconcile conflicts.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      pageId: z.string().trim().min(1).describe("Page (note) ID"),
      contentVersion: versionField,
      revision: revisionField,
      gateFormat: gateFormatField,
      markdown: z
        .string()
        .optional()
        .describe("Markdown string to write. Auto-converted to Fusebase format. Supports # headings, **bold**, *italic*, ~~strikethrough~~, `code`, [links](url), - lists, 1. numbered, ---, > blockquotes, ```code```. For advanced blocks (toggle, hint, image, table), use the 'blocks' parameter instead."),
      blocks: z
        .array(z.unknown())
        .optional()
        .describe("Structured ContentBlock[] array for programmatic control. Supports all block types: paragraph, heading, list, code, blockquote, divider, toggle, hint, collapsible-heading, image, file, bookmark, remote-frame, outline, button, step, step-aggregator, table, and grid. For tables, support columns with text title, columnType ('text', 'progress', 'singleselect', 'multiselect', 'date', 'checkbox', 'rating', 'number', 'currency') and dbSelect options."),
      replace: z
        .boolean()
        .optional()
        .default(true)
        .describe("Replace existing content (default true), or set false to append"),
      confirm: z.boolean().optional().describe("Native Markdown replacement only. Omit to preview. Set true only after explicit approval of this target, revision and complete draft."),
      allowEmpty: z
        .boolean()
        .optional()
        .describe("Set true to deliberately clear the page when replacing with empty content. Without it, an empty replace is refused."),
      expectedContentHash: z.string().regex(/^[0-9a-f]{64}$/).optional()
        .describe("For a classic replacement, compare the contentHash from get_page_content immediately before writing. Choose the same hashFormat as the read."),
      hashFormat: z.enum(["html", "markdown"]).optional().describe("Format used to read expectedContentHash. Defaults to html."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, markdown, blocks, replace, allowEmpty, confirm, contentVersion, revision, gateFormat, expectedContentHash, hashFormat, profile }) => {
      try {
        if (confirm !== undefined && (contentVersion !== "markdown_v3" || !replace)) {
          throw new Error("confirm is only supported for native Markdown replacement.");
        }
        if (hashFormat && !expectedContentHash) throw new Error("hashFormat requires expectedContentHash.");
        if (expectedContentHash && (contentVersion !== "v2" || !replace)) {
          throw new Error("expectedContentHash is only supported for classic page replacement. Use revision for native Markdown v3.");
        }
        if (contentVersion === "markdown_v3") {
          if (gateFormat !== undefined) throw new Error("gateFormat requires a classic page.");
          return await writeMarkdown(() => getClient(profile), workspaceId, { pageId, markdown, blocks, revision, replace, allowEmpty, confirm });
        }
        const client = await getClient(profile);
        checkGateFormat(gateFormat, client.getCookie(), contentVersion, markdown, replace);
        if (revision !== undefined) throw new Error("Revision checks require contentVersion='markdown_v3'.");
        if (markdown !== undefined && blocks !== undefined) throw new Error("Provide only one of markdown or blocks.");
        if (!client.getCookie()) {
          if (replace) {
            return errorResult(
              "Replacing page content needs a session cookie (the Y.js editor). " +
              "Use replace: false with markdown to append through Gate, or run fusebase-auth to add a session.",
            );
          }
          if (!markdown?.trim()) return errorResult("Token-only appends require nonempty markdown.");
          const appended = await client.appendPageContent(workspaceId, pageId, {
            markdown, ...(gateFormat ? { preparedGate: (await import("../gate-content.js")).prepareGateContent(markdown, gateFormat) } : {}),
          });
          if (!appended.success) return errorResult(`Append via Gate failed: ${appended.error}`);
          return classicReceipt(workspaceId, pageId, "Content appended via Gate (token mode).");
        }
        let contentBlocks: ContentBlock[];

        if (markdown !== undefined) {
          contentBlocks = (await import("../markdown-parser.js")).markdownToSchema(markdown);
        } else if (blocks) {
          contentBlocks = validateBlocks(blocks);
        } else {
          return {
            content: [
              {
                type: "text" as const,
                text: "Error: Provide either 'markdown' or 'blocks'",
              },
            ],
            isError: true,
          };
        }

        const replacing = replace !== false;

        // CON-9a: whitespace-only markdown parses to no blocks; replacing with that erases the page.
        if (contentBlocks.length === 0) {
          if (!replacing) return errorResult("Nothing to append: the content parsed to no blocks.");
          if (!allowEmpty) {
            return errorResult("Refusing to replace the page with empty content, which would erase it. Pass allowEmpty: true to clear the page deliberately.");
          }
        }

        const { writeContentViaWebSocket } = await import("../yjs-ws-writer.js");
        const result = await writeContentViaWebSocket(
          client.host,
          workspaceId,
          pageId,
          client.getCookie(),
          contentBlocks,
          { replace: replacing, timeout: 20000, expectedContentHash, hashFormat },
        );

        if (result.success) {
          return classicReceipt(workspaceId, pageId, `Content written successfully via Y.js WebSocket (${contentBlocks.length} blocks).`);
        } else {
          return {
            content: [
              {
                type: "text" as const,
                text: `Write failed: ${publicErrorMessage(result.error)}`,
              },
            ],
            isError: true,
          };
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // === Tasks (core) ===

  registerAnnotatedTool(server,
    "search_tasks",
    "Search tasks in a workspace with full task details, assignees, labels, and board info. Optionally filter by page to see only tasks linked to a specific note, and by text in the task title (query). Supports pagination with offset and limit. The response includes nextOffset; follow it until null because total includes lists and boards as well as tasks.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP task description links for the active profile under an unfiltered policy."),
      query: z.string().optional().describe("Only tasks whose title contains this text (case-insensitive)"),
      pageId: z
        .string()
        .optional()
        .describe("Page ID to filter tasks by"),
      limit: z.number().int().min(1).max(500).default(50).describe("Max results per page (1–500)"),
      offset: z.number().int().nonnegative().default(0).describe("Pagination offset from nextOffset"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, query, limit, offset, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.searchTasks(workspaceId, { noteId: pageId, query, limit, offset });
        const nextOffset = result.limit < result.total ? result.limit : null;
        if (nextOffset !== null && nextOffset <= offset) throw new Error("Task pagination did not advance. Try a different filter.");
        return jsonResult({ total: result.total, offset: result.offset, limit: result.limit, nextOffset, tasks: result.tasks });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // === Task Lists & Creation (core) ===

  registerAnnotatedTool(server,
    "list_task_lists",
    "List task lists (kanban boards) in a workspace with their associated tasks, assignees, and reminders. Optionally filter to a specific task list by ID. Task list IDs are needed for create_task.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP task description links for the active profile under an unfiltered policy."),
      taskListId: z
        .string()
        .optional()
        .describe("Filter to a specific task list ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, taskListId, profile }) => {
      const client = await getClient(profile);
      try {
        return jsonResponse(await client.listTaskLists(workspaceId, { taskListId }), "lists");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "create_task",
    "Create a task with a title, optional description and priority. Use list_task_lists to get a taskListId. Reuse the returned taskId for changes.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      title: z.string().trim().min(1).describe("Task title"),
      taskListId: z.string().trim().min(1).describe("Task list ID to add the task to"),
      description: z.string().optional().describe("Task description"),
      priority: z
        .string().trim().min(1)
        .optional()
        .describe("Task priority (e.g. 'high', 'medium', 'low')"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, title, taskListId, description, priority, profile }) => {
      const client = await getClient(profile);
      try {
        return taskReceipt(await client.createTask(workspaceId, { title, taskListId, description, priority }), workspaceId);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "update_task",
    "Change a task's completion status, priority, title or description. Only specified fields are updated.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      taskId: z.string().trim().min(1).describe("Task ID to update"),
      title: z.string().trim().min(1).optional().describe("New task title"),
      description: z.string().optional().describe("New task description"),
      priority: z
        .string().trim().min(1)
        .optional()
        .describe("New priority (e.g. 'high', 'medium', 'low')"),
      completed: z
        .boolean()
        .optional()
        .describe("Set to true to mark task as complete"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, taskId, title, description, priority, completed, profile }) => {
      const client = await getClient(profile);
      try {
        const updates: Record<string, unknown> = {};
        if (title !== undefined) updates.title = title;
        if (description !== undefined) updates.description = description;
        if (priority !== undefined) updates.priority = priority;
        if (completed !== undefined) updates.done = completed;
        if (!Object.keys(updates).length) throw new Error("Provide at least one change to the task.");
        return taskReceipt(await client.updateTask(workspaceId, taskId, updates), workspaceId, taskId);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_task",
    "[DESTRUCTIVE] Delete a task permanently from a workspace. This action is irreversible.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      taskId: z.string().trim().min(1).describe("Task ID to delete"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, taskId, profile }) => {
      const client = await getClient(profile);
      try {
        await client.deleteTask(workspaceId, taskId);
        return {
          content: [
            {
              type: "text" as const,
              text: `Task ${taskId} deleted successfully.`,
            },
          ],
          structuredContent: { success: true, workspaceId, taskId },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // === Version Check (core) ===

  registerAnnotatedTool(server,
    "check_version",
    "Return the installed package and SDK versions and this connection's MCP protocol and features offline. Set checkForUpdates=true to query the latest stable GitHub release. No automated updates.",
    {
      checkForUpdates: z.boolean().default(false).describe("Contact GitHub for the latest stable release"),
      profile: z.string().optional().describe("Accepted for compatibility. Version checks use no profile credentials."),
    }, async ({ checkForUpdates }, ctx) => jsonResult({
      ...await versionInfo(checkForUpdates), mcp: connectionInfo(server, ctx),
    }),
  );

  // === FuseBase Guides (core) ===

  registerAnnotatedTool(server,
    "search_guides",
    "Search downloaded FuseBase help offline by title, slug, section or text. Paste a guide URL, resource URI or section/slug to find a specific article. Returns excerpts and slugs for get_guide.",
    {
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP resource links to local guides when available."),
      query: z.string().trim().min(1).max(1024).describe("Keywords, slug, section/slug, cached path, FuseBase guide URL or fusebase://guides URI"),
      limit: z.number().int().min(1).max(50).default(10).describe("Maximum results per page"),
      offset: z.number().int().nonnegative().default(0).describe("Start at the previous nextOffset"),
    }, async ({ query, limit, offset }) => {
      try {
        const { searchGuidePage } = await import("../guide-loader.js");
        const { results, total, nextOffset, available, indexed } = searchGuidePage(query, limit, offset);
        if (!available) return errorResult(GUIDES_MISSING_TEXT);
        return jsonResult({
          query, count: results.length, total, nextOffset, available, indexed,
          results: results.map(({ title, section, slug, relativePath, snippet, url }) => ({
            title, section, slug, path: relativePath, snippet, ...(url ? { url } : {}),
          })),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_guide",
    "Read the local Markdown guide identified by section and slug from search_guides. Use maxLength, nextOffset as offset and contentHash for longer guides.",
    {
      section: z.string().describe("Guide section (e.g. 'basics', 'page-editor', 'client-portal')"),
      slug: z.string().describe("Guide slug without .md extension (e.g. 'hint-object', 'toggles')"),
      ...windowFields,
    }, async ({ section, slug, ...window }) => {
      try {
        const { getGuideContent } = await import("../guide-loader.js");
        if (!guidesAvailableNow()) return { content: [{ type: "text" as const, text: GUIDES_MISSING_TEXT }], isError: true };
        const content = getGuideContent(section, slug);
        if (!content) return errorResult("Guide not found. Use search_guides to find a valid section and slug.");
        return textWindow(content, window, { section, slug, format: "markdown" });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "list_guide_sections",
    "List installed documentation sections and their guide counts.",
    {}, async () => {
      try {
        const { listGuideSections, loadGuideIndex } = await import("../guide-loader.js");
        const index = loadGuideIndex();
        if (!index.length) return errorResult(GUIDES_MISSING_TEXT);
        return jsonResult({ total_guides: index.length, sections: listGuideSections(index) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // ─── Tool Tier Management ───────────────────────────────────────

  registerAnnotatedTool(server,
    "search_tools",
    "Find tools by keyword, connection or read-only hint. Get an exact name for schemas. Connection hints describe supported routes. Check actual access with check_session_health.",
    {
      query: z.string().trim().min(1).max(200).optional().describe("Keywords to match in the name or description, e.g. database rows"),
      name: z.string().trim().min(1).max(128).optional().describe("Exact tool name instead of query"),
      readOnly: z.boolean().optional().describe("Filter by read-only hint"),
      connection: z.enum(connections).optional().describe("Find tools with a matching route. gate+web requires both. Some options need additional permissions."),
      limit: z.number().int().min(1).max(25).default(8).describe("Number of matching tools per result page"),
      offset: z.number().int().nonnegative().default(0).describe("Starting index from the previous nextOffset"),
    },
    async args => jsonResult(options.getCatalog().search(args)),
  );

  registerAnnotatedTool(server,
    "set_tool_tier",
    "Select core tools, core plus focused tools, or the full catalog for this session.",
    {
      tier: z.enum(["all", "core", "focused"]).describe("Use core for everyday tasks, focused for a subset or all for every permitted tool"),
      tools: z.array(z.string().trim().min(1).max(128)).min(1).max(256).optional()
        .describe("For focused mode only. Extended tool names to enable alongside core."),
    }, async ({ tier, tools }) => {
      const status = options.getCatalog().setTier(tier, tools);
      return {
        content: [{ type: "text" as const, text: `Current tier: ${tier} (${status.activeTools} tools active). ${status.changed ? "Tool list updated." : "Already active. No change."}` }],
        structuredContent: status,
      };
    },
  );
}
