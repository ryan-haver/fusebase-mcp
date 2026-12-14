import { createHash } from "node:crypto";
import { portalMetadata } from "./portals.js";
import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResult, jsonResponse, namedResult } from "./helpers.js";
import { attachGateFile } from "../gate-attachments.js";
import { contentVersionField } from "./page-content.js";
import { downloadWorkspaceFile } from "../attachments.js";
import { fileContent } from "./file-content.js";
import { gatePayload } from "../gate-bridge.js";
import { rejectedResult } from "../upstream-reply.js";
import { permissionLookup } from "../gate-permissions.js";
import { listGateFiles, transferNote, trashItems } from "../gate-notes.js";

export function registerGateTokenDirectMcpBridgeToolsTools(server: McpServer, getClient: ClientProvider): void {
  // === Gate Token & Direct MCP Bridge Tools ===

  const id = z.string().trim().min(1).max(128);
  const gateClient = (profile?: string) => getClient(profile, { requireGateway: "gate" });
  registerAnnotatedTool(server,
    "copy_page",
    "Copy a classic or Markdown page through Gate. Omit the destination to duplicate in place. Choose a folder in this workspace or another workspace's Unsorted folder. Returns the new pageId.",
    {
      workspaceId: id.describe("Current workspace ID"),
      pageId: id.describe("Source page ID"),
      folderId: id.optional().describe("A folder in this workspace, or default for Unsorted"),
      targetWorkspaceId: id.optional().describe("Different workspace in the same organization"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ workspaceId, pageId, profile, ...destination }) => {
      const client = await gateClient(profile);
      const bridge = client.gateBridge?.hasGate ? client.gateBridge : undefined;
      const { pageId: newId, destinationWorkspaceId, destinationFolderId } =
        await transferNote(bridge, client.organizationId, "copy", workspaceId, pageId, destination);
      return jsonResult({ sourcePageId: pageId, pageId: newId, destinationWorkspaceId, destinationFolderId });
    },
  );

  registerAnnotatedTool(server,
    "trash_workspace_items",
    "[DESTRUCTIVE] Move up to 100 pages or folders to recoverable Trash via Gate. Verify the workspace and all IDs first. Already trashed items remain there. Check each item after a failed batch.",
    {
      workspaceId: id.describe("Workspace containing the selected items"),
      itemIds: z.array(id).min(1).max(100).describe("Unique page or folder IDs to move to Trash"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ workspaceId, itemIds, profile }) => {
      const client = await gateClient(profile);
      return jsonResult(await trashItems(client.gateBridge?.hasGate ? client.gateBridge : undefined, client.organizationId, workspaceId, itemIds));
    },
  );

  registerAnnotatedTool(server,
    "list_folder_files",
    "List files placed alongside pages in one workspace folder via Gate. Excludes Trash, portal shares and attachments inside notes. Use list_files for web storage or get_page_attachments for one note.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID"),
      folderId: z.string().trim().min(1).default("default").describe("Folder ID from list_folders, default for the root"),
      offset: z.number().int().nonnegative().default(0).describe("Offset from the previous nextOffset"),
      limit: z.number().int().min(1).max(100).default(25).describe("Maximum results per page (1–100)"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ workspaceId, folderId, offset, limit, profile }) => {
      const bridge = (await gateClient(profile)).gateBridge;
      if (!bridge?.hasGate) throw new Error("Listing folder files requires FUSEBASE_GATE_TOKEN.");
      return jsonResult(await listGateFiles(bridge, workspaceId, folderId, offset, limit));
    },
  );

  registerAnnotatedTool(server,
    "download_folder_file",
    "Read a workspace file from list_folder_files with Gate. Returns an inline image or base64 up to 10 MiB and a SHA-256 checksum. Use download_attachment for a file embedded in a page.",
    {
      workspaceId: id.describe("Workspace ID from list_workspaces"),
      fileId: id.describe("File ID from list_folder_files"),
      expectedSha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe("Optional SHA-256 checksum to verify before returning the file"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ workspaceId, fileId, expectedSha256, profile }) => {
      const client = await gateClient(profile);
      if (!client.gateBridge?.hasGate) throw new Error("Downloading folder files requires FUSEBASE_GATE_TOKEN.");
      const { fileName, result } = await downloadWorkspaceFile(client.gateBridge, client.organizationId, workspaceId, fileId, expectedSha256);
      return fileContent(fileName, result);
    },
  );

  registerAnnotatedTool(server,
    "attach_gate_file",
    "Append a file or image to a page with Gate. Prefer an existing storedFileUUID. A new upload creates a PUBLIC file even if the page is private. Never upload confidential files. Check the page before retrying.",
    {
      workspaceId: id.describe("Workspace ID from list_workspaces"),
      pageId: id.describe("Existing page ID in that workspace"),
      contentVersion: contentVersionField,
      storedFileUUID: id.optional().describe("Stored file identifier from completeMultipartFileUpload. Omit when uploading new bytes."),
      upload: z.strictObject({
        filename: z.string().min(1).max(255),
        content: z.string().min(1).describe("Standard base64, up to 32 MiB decoded. Omit any data URL prefix."),
        mime: z.string().trim().max(255).regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/).default("application/octet-stream"),
        confirmPublic: z.literal(true).describe("Explicit consent for public file hosting is required"),
      }).optional().describe("New public upload only. Provide filename, base64 content, optional MIME type and confirmPublic=true."),
      alt: z.string().optional().describe("Image alt text or link label for a markdown_v3 page"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ profile, ...input }) => {
      const client = await gateClient(profile);
      if (!client.gateBridge?.hasGate) throw new Error("A Gate token is required. For web sessions use upload_file.");
      const result = await attachGateFile(client.gateBridge, client.organizationId, input);
      return result.success ? jsonResult(result) : { ...jsonResult(result), isError: true };
    },
  );

  registerAnnotatedTool(server,
    "set_page_favorite",
    "Add or remove a page from the signed-in user's favorites using Gate.",
    {
      workspaceId: id.describe("Workspace ID"),
      pageId: id.describe("Page ID from list_pages or search_pages"),
      favorite: z.boolean().describe("True to add the page to favorites, false to remove it"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ workspaceId, pageId, favorite, profile }) => {
      const client = await gateClient(profile);
      if (!client.gateBridge?.hasGate) throw new Error("Changing favorites requires FUSEBASE_GATE_TOKEN.");
      const op = favorite ? "addWorkspaceNoteFavorite" : "removeWorkspaceNoteFavorite";
      const args = { orgId: client.organizationId, workspaceId, noteId: pageId };
      const res = await client.gateBridge.toolCall(op, args, "gate", { applyDefaults: false });
      if (gatePayload(res).success !== true) throw new Error("Gate did not confirm the favorite change.");
      return jsonResult({ workspaceId, pageId, favorite });
    },
  );

  registerAnnotatedTool(server,
    "create_workspace_tag",
    "Create a workspace tag or reuse an existing tag with the same name. Use update_page_tags with mode=add to apply a tag to a page.",
    {
      workspaceId: id.describe("Workspace ID"),
      tag: z.string().trim().min(1).max(128).describe("Tag name, 1 to 128 characters"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ workspaceId, tag, profile }) => {
      const client = await gateClient(profile);
      if (!client.gateBridge?.hasGate) throw new Error("Creating workspace tags requires FUSEBASE_GATE_TOKEN.");
      const args = { orgId: client.organizationId, workspaceId, body: { tag } };
      const res = await client.gateBridge.toolCall("createWorkspaceTag", args, "gate", { applyDefaults: false });
      if (gatePayload(res).success !== true) throw new Error("Gate did not confirm the tag.");
      return jsonResult({ workspaceId, tag, success: true });
    },
  );

  registerAnnotatedTool(server,
    "fusebase_token_list",
    "List all FuseBase API tokens belonging to the organization / user with scopes, provisioning source, and expiry via FuseBase Gate.",
    {
      tokenSource: z.enum(["manual", "app"]).optional().describe("Filter by provisioning source ('manual' for user-created, 'app' for app-provisioned)"),
      includeExpired: z.boolean().optional().describe("When true, returns expired tokens (hidden by default)"),
      page: z.number().int().min(1).optional().describe("Pagination page number (default 1)"),
      limit: z.number().int().min(1).max(100).optional().describe("Page size limit (default 20, max 100)"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ tokenSource, includeExpired, page, limit, profile }) => {
      const client = await gateClient(profile);
      try {
        const result = await client.listTokens({
          token_source: tokenSource,
          include_expired: includeExpired,
          page,
          limit,
        });
        return namedResult(result, "tokens");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_token_create",
    "Create a new FuseBase API token with specified scopes and permissions (secret token returned only once) via FuseBase Gate.",
    {
      name: z.string().trim().min(1).describe("Human-readable name or purpose for the token"),
      scopes: z.array(z.object({
        scope_type: z.string().trim().min(1).describe("Scope type (e.g. 'org' or 'client')"),
        scope_id: z.string().trim().min(1).describe("Scope target ID (e.g. organization ID or app client ID)"),
      })).describe("Resource scopes to bind the token to. An empty list uses the verified organization scope."),
      permissions: z.array(z.string().trim().min(1)).describe("Permission strings (e.g. ['health.read', 'notes.read', 'isolated_store.read'])"),
      expiresAt: z.iso.datetime({ offset: true }).optional().describe("Optional ISO 8601 expiration timestamp with a timezone"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ name, scopes, permissions, expiresAt, profile }) => {
      const client = await gateClient(profile);
      try {
        const result = await client.createToken({
          name,
          scopes,
          permissions,
          expires_at: expiresAt ?? null,
        });
        // Gate can wrap the operation's { success, data } a second time in { ok, data }.
        const receipt = gatePayload(result);
        const payload = gatePayload(receipt);
        if (rejectedResult(result) || rejectedResult(receipt) || rejectedResult(payload) ||
            typeof payload.token !== "string" || !payload.token.trim()) {
          throw new Error("Gate returned no usable token. Check fusebase_token_list for the requested name and revoke any unusable token before retrying.");
        }
        // Do not duplicate a one-time credential in structured output.
        return { structuredContent: { delivery: "text", permissionCount: permissions.length, scopeCount: scopes.length || 1 },
          content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_token_get",
    "Retrieve details of a specific FuseBase API token by its global ID via FuseBase Gate.",
    {
      tokenId: z.string().describe("Global ID of the token to retrieve"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ tokenId, profile }) => {
      const client = await gateClient(profile);
      try {
        const result = await client.getToken(tokenId);
        return namedResult(result, "token");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_token_revoke",
    "Permanently revoke (soft delete) a FuseBase API token so it can no longer be used for authentication.",
    {
      tokenId: z.string().describe("Global ID of the token to revoke"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ tokenId, profile }) => {
      const client = await gateClient(profile);
      try {
        const result = await client.revokeToken(tokenId);
        return namedResult(result, "revocation");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_token_permission_catalog",
    "List the Gate permission catalog or pass operations to look up their required permissions. This reads the registry without running the operations or checking your grants.",
    {
      operations: z.array(z.string().trim().min(1).max(256)).min(1).max(256).optional()
        .describe("Gate operation IDs or upstream MCP names. Unknown names appear in missing. Omit for the full catalog."),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ profile, operations }) => {
      const client = await gateClient(profile);
      try {
        const result = operations
          ? permissionLookup(await client.resolveOperationPermissions(operations), operations)
          : await client.listPermissionCatalog();
        return namedResult(result, "catalog");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_gate_whoami",
    "Query the authenticated token identity, tenant organization ID, custom domain, default workspace, and granted scopes/permissions from FuseBase Gate or Dashboards MCP.",
    {
      target: z.enum(["gate", "dashboards"]).optional().describe("Gateway to check. Defaults to Gate if configured, otherwise Dashboards."),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ target, profile }) => {
      const client = await getClient(profile, { requireGateway: target ?? "default" });
      try {
        const result = await client.gateWhoami(target);
        const selected = target ?? (client.gateBridge?.hasGate ? "gate" : "dashboards");
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: { ...result, target: selected, protocolVersion: client.gateBridge?.protocolVersion(selected) },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_discover_operations",
    "Discover current Gate or Dashboards API operations without registering their schemas as local tools. Omit opId to list/search compact summaries; provide opId for its schema. Pass promptGroups from requiredPrompts to load domain guidance before fusebase_direct_tool_call.",
    {
      opId: z.string().trim().min(1).max(256).optional().describe("Operation name to describe; omit to list/search operations"),
      schemaMode: z.enum(["input", "output", "both", "summary", "full"]).default("input").describe("Schema detail for opId; input is compact, both includes output, full can be large"),
      promptGroups: z.array(z.string().min(1)).min(1).max(20).optional().describe("Fetch domain guidance for these requiredPrompts groups, e.g. ['authz','notes']; may accompany opId"),
      query: z.string().trim().min(1).max(200).optional().describe("Case-insensitive words in operation names and descriptions"),
      compact: z.boolean().optional().describe("List names, schema versions and danger flags without descriptions"),
      expectedCatalogHash: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().describe("Pass the first page's catalogHash on later pages of the same search to detect changes"),
      limit: z.number().int().min(1).max(200).default(30).describe("Maximum operation summaries returned per page"),
      offset: z.number().int().min(0).default(0).describe("Offset into filtered operation summaries"),
      target: z.enum(["gate", "dashboards"]).optional().describe("Upstream gateway; defaults to Gate if configured, otherwise Dashboards"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ opId, schemaMode, promptGroups, query, compact, expectedCatalogHash, limit, offset, target, profile }) => {
      try {
        if ((query || compact || expectedCatalogHash) && (opId || promptGroups)) {
          throw new Error("Use query, compact and expectedCatalogHash only for lists, or supply opId and promptGroups for details.");
        }
        const bridge = (await getClient(profile, { requireGateway: target ?? "default" })).gateBridge;
        if (!bridge) throw new Error("Operation discovery requires a Gate or Dashboards MCP token.");
        const gateway = target ?? (bridge.hasGate ? "gate" : "dashboards");
        let result: unknown;
        if (opId) result = await bridge.toolsDescribe(opId, target, schemaMode);
        else if (promptGroups) result = undefined;
        else {
          const terms = (query ?? "").toLowerCase().split(/\s+/);
          const all = (await bridge.toolsList(target)).filter(tool => {
            const text = `${tool.name} ${tool.title ?? ""} ${tool.description ?? ""}`.toLowerCase();
            return terms.every(term => text.includes(term));
          });
          // Preserve gateway order. A reorder changes the meaning of the next offset.
          const records = all.map(({ name, title, description, schemaVersion, dangerous }) =>
            [name, title, description, schemaVersion, dangerous]);
          const catalogHash = createHash("sha256").update(JSON.stringify([gateway, terms, records])).digest("hex");
          if (expectedCatalogHash && expectedCatalogHash.toLowerCase() !== catalogHash) {
            throw new Error("Operation catalog or search changed. Restart from offset 0 without expectedCatalogHash.");
          }
          result = {
            total: all.length, offset, nextOffset: offset + limit < all.length ? offset + limit : null, catalogHash,
            operations: all.slice(offset, offset + limit).map(({ name, title, description, schemaVersion, dangerous }) => {
              const item = { name, schemaVersion, dangerous };
              const short = description && description.length > 320 ? description.slice(0, 319) + "\u2026" : description;
              return compact ? item : { ...item, title, description: short };
            }),
          };
        }
        if (promptGroups) result = { operation: result, guidance: await bridge.promptsSearch(promptGroups, target) };
        const response = jsonResponse(result);
        return {
          ...response,
          structuredContent: {
            ...response.structuredContent, target: gateway,
            mode: opId ? "operation" : promptGroups ? "guidance" : "list",
          },
        };
      } catch (error) { return errorResult(error); }
    },
  );

  registerAnnotatedTool(server,
    "fusebase_direct_tool_call",
    "Execute an official Gate or Dashboards operation. Discover its schema with fusebase_discover_operations first; set applyDefaults=false to send exactly the supplied arguments for strict or newly added operations.",
    {
      opId: z.string().trim().min(1).max(256).describe("Operation identifier (e.g. 'listIsolatedStores', 'listTokens', 'sendOrgEmail', 'listPortals')"),
      args: z.record(z.string(), z.unknown()).optional().describe("Operation argument payload object"),
      applyDefaults: z.boolean().optional().describe("Inject legacy org/workspace defaults (default true); false preserves the exact discovered argument contract"),
      target: z.enum(["gate", "dashboards"]).optional().describe("Gateway to call. Defaults to Gate if configured, otherwise Dashboards."),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ opId, args, applyDefaults, target, profile }) => {
      const client = await getClient(profile, { requireGateway: target ?? "default" });
      try {
        if (!client.gateBridge) {
          throw new Error("Direct operations require a Gate or Dashboards token.");
        }
        const raw = await client.gateBridge.toolCall(opId, args || {}, target, { applyDefaults, acceptJsonValue: true });
        const result = /^(?:listPortals|getPortal|createPortal|updatePortal)$/i.test(opId) ? portalMetadata(raw) : raw;
        // Arbitrary API responses can contain reserved fields. Give every response a predictable envelope.
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result ?? null) }],
          structuredContent: { result: result ?? null },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
