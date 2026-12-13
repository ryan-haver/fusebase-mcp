import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { GateDirectory } from "../gate-directory.js";
import { errorResult, jsonResponse, namedResult, jsonResult } from "./helpers.js";

// Web and Gate sometimes include provisioning data beside ordinary portal metadata.
// Filter only portal records, before producing either representation for MCP clients.
export function portalMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(portalMetadata);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(?:setup(?:[-_]?(?:code|password|token|secret))?|password|(?:access|refresh|auth)[-_]?token|secret|api[-_]?key)$/i.test(key))
    .map(([key, item]) => [key, portalMetadata(item)]));
}

export function registerPortalsTools(server: McpServer, getClient: ClientProvider): void {
  // === Portals ===

  registerAnnotatedTool(server,
    "list_portals",
    "List client portals for the organization. Optionally filter by workspace. Client portals are shared, branded pages published externally for clients or stakeholders.",
    {
      workspaceId: z.string().optional().describe("Workspace ID to filter portals (optional)"),
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP portal client directory links when policy permits."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const portals = await client.listPortals(workspaceId);
        return jsonResponse(portalMetadata(portals), "portals");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_portal_pages",
    "Read the portal menu for a workspace, optionally filtered to one note. Gate includes nested items, visibility, pageId and noteId. Use list_portals first.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      portalId: z.string().trim().min(1).optional().describe("Gate portal ID to disambiguate when a workspace contains multiple portals"),
      noteId: z.string().optional().describe("Page/note ID to filter (optional)"),
      pageId: z.string().optional().describe("Page/note ID to filter (optional, alias for noteId)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, noteId, pageId, portalId, profile }) => {
      const client = await getClient(profile);
      try {
        if (noteId && pageId && noteId !== pageId) throw new Error("noteId and pageId disagree. Provide a single page.");
        const effectiveNoteId = noteId || pageId;
        const pages = await client.getPortalPages(workspaceId, effectiveNoteId, portalId);
        return jsonResponse(portalMetadata(pages), "pages");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const portalPage = {
    portalId: z.string().trim().min(1).describe("Opaque portal ID from list_portals"),
    pageId: z.string().trim().min(1).describe("Portal pageId from get_portal_pages. A workspace noteId is different."),
    profile: z.string().optional().describe("Named authentication profile"),
  };
  const directory = async (profile?: string) => {
    const client = await getClient(profile);
    if (!client.gateBridge?.hasGate) throw new Error("This operation requires Gate with portals.write access.");
    return new GateDirectory(client.gateBridge, client.organizationId);
  };

  registerAnnotatedTool(server,
    "list_portal_blocks",
    "Read page blocks in display order including draft-only blocks, their placement and supported edit operations. Gate requires portals.write even for this read.",
    portalPage, async ({ portalId, pageId, profile }) =>
      jsonResult({ portalId, pageId, blocks: await (await directory(profile)).blocks(portalId, pageId) }),
  );

  registerAnnotatedTool(server,
    "get_portal_block",
    "Inspect one portal block, including its current settings and draft state. Gate requires portals.write even for this read. No changes are made.",
    { ...portalPage, blockId: z.string().trim().min(1).describe("Block identifier from list_portal_blocks") },
    async ({ portalId, pageId, blockId, profile }) =>
      jsonResult(await (await directory(profile)).block(portalId, pageId, blockId)),
  );

  registerAnnotatedTool(server,
    "stage_portal_page",
    "Stage an existing workspace note in a Gate portal draft. The portal owner reviews and publishes in the customizer. Check draft changes before retrying. Requires portal read and write access.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace containing the portal and note"),
      portalId: portalPage.portalId,
      noteId: z.string().trim().min(1).describe("Existing workspace page ID from list_pages"),
      title: z.string().trim().min(1).max(100).optional().describe("Menu title. Defaults to the note title."),
      parentId: z.string().trim().min(1).optional().describe("Existing portal menu folder ID for a nested page"),
      positionType: z.enum(["top", "sidebar", "footer"]).optional().describe("Bar for a root page. Defaults to sidebar. Omit with parentId."),
      profile: portalPage.profile,
    },
    async ({ profile, ...input }) => jsonResult(await (await directory(profile)).stage(input)),
  );

  registerAnnotatedTool(server,
    "create_portal",
    "Create a v2 client portal through Gate. Requires a Gate token, full domain, and a workspace with no existing portal. Client portals are external, branded spaces for published pages, widgets, and dashboards.",
    {
      workspaceId: z.string().trim().min(1).describe("Workspace ID to associate the client portal with"),
      name: z.string().trim().min(1).describe("Display name for the portal (e.g. 'Client Onboarding Hub')"),
      domain: z.string().trim().toLowerCase().pipe(z.hostname()).describe("Full portal domain, e.g. client-name.p.nimbusweb.me"),
      theme: z.enum(["light_purple", "soft_light", "quite_green", "space_gray", "carbon", "oxford", "ultramarine", "milky_blue", "shades_of_green", "savvy_red", "light_orange", "light_blue", "lemon_drop"]).optional().describe("Portal color theme"),
      accessMode: z.enum(["open", "email", "invite-only", "email-verified"]).optional().describe("Initial portal access mode; omitted preserves the platform template default"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, name, domain, theme, accessMode, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.createPortal(workspaceId, name, domain, {
          ...(theme ? { theme } : {}), ...(accessMode ? { accessMode } : {}),
        });
        return {
          structuredContent: { ...result, workspaceId, portalId: result.id ?? result.globalId, success: true },
          content: [
            { type: "text" as const, text: `Portal "${name}" created successfully:\n${JSON.stringify(result, null, 2)}` },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_portal",
    "Read portal details by ID or workspace. Gate returns the portal record with its available style and header settings.",
    {
      portalId: z.string().describe("Portal ID from list_portals or an unambiguous workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ portalId, profile }) => {
      const client = await getClient(profile);
      try {
        const portal = await client.getPortal(portalId);
        return namedResult(portalMetadata(portal), "portal");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "publish_page_to_portal",
    "Change the web session portal share setting immediately. Check access before enabling sharing. To prepare a draft for review with Gate, use stage_portal_page.",
    {
      workspaceId: z.string().describe("Workspace ID containing the page"),
      pageId: z.string().describe("Page/note ID to publish or unpublish"),
      publish: z.boolean().describe("true to publish to the client portal, false to unpublish/hide"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ workspaceId, pageId, publish, profile }) => {
      const client = await getClient(profile);
      try {
        await client.setPagePortalShare(workspaceId, pageId, publish);
        return {
          structuredContent: { workspaceId, pageId, isPortalShare: publish, success: true },
          content: [
            {
              type: "text" as const,
              text: `Portal sharing for page ${pageId} set to ${publish ? "enabled" : "disabled"}. Verify the portal menu and client access.`,
            },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "check_portal_availability",
    "Check whether the organization account has the client portal feature enabled and available.",
    {
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const available = await client.checkPortalAvailability();
        return {
          structuredContent: { available },
          content: [
            {
              type: "text" as const,
              text: `Client portal availability: ${available ? "ENABLED" : "DISABLED"}`,
            },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_portal_theme",
    "Get client portal UI visual theme, dark/light branding colors, hero greeting banner, search bar settings, and sidebar options.",
    {
      workspaceId: z.string().optional().describe("Workspace ID associated with the portal"),
      portalId: z.string().optional().describe("Portal ID or global ID"),
      portalDomain: z.string().optional().describe("Custom domain or subdomain of the portal"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ workspaceId, portalId, portalDomain, profile }) => {
      const client = await getClient(profile);
      try {
        const theme = await client.getPortalTheme({ workspaceId, portalId, portalDomain });
        return namedResult(portalMetadata(theme), "theme");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_portal_navigation_menu",
    "Get the complete hierarchical sidebar navigation tree and page entities published in a workspace's client portal.",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const menu = await client.getPortalNavigationMenu(workspaceId);
        return namedResult(portalMetadata(menu), "menu");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_workspace_portal",
    "Resolve the primary client portal object bound to a workspace (portal ID, global ID, domain, creation timestamp).",
    {
      workspaceId: z.string().describe("Workspace ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ workspaceId, profile }) => {
      const client = await getClient(profile);
      try {
        const portal = await client.getWorkspacePortal(workspaceId);
        return namedResult(portalMetadata(portal), "portal");
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
