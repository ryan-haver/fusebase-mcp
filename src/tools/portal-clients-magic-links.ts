import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, namedResult } from "./helpers.js";
import { object, rejectedResult } from "../upstream-reply.js";

// The web API can return the URL itself or a record. An empty success response
// does not prove there is a link to give to the caller, and retrying can send mail.
function hasSignInLink(value: unknown): boolean {
  if (rejectedResult(value)) return false;
  const candidate = object(value)
    ? ("magicLink" in value ? value.magicLink : value.magicLinkUrl ?? value.link ?? value.url)
    : value;
  const url = typeof candidate === "string" && URL.parse(candidate);
  return Boolean(url && url.protocol === "https:" && !url.username && !url.password);
}

export function registerPortalClientsMagicLinksTools(server: McpServer, getClient: ClientProvider): void {
  // === Portal Clients & Magic Links ===

  registerAnnotatedTool(server,
    "list_portal_clients",
    "List invited external clients and members with portal access across the organization or for a specific portal.",
    {
      portalId: z.string().optional().describe("Optional portal ID to filter clients"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ portalId, profile }) => {
      const client = await getClient(profile);
      try {
        const clients = await client.listPortalClients(portalId);
        return namedResult(clients, "clients");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "invite_portal_client",
    "Invite a client through Gate. This may send email. The response can contain a private sign-in link or a null link. Requires an explicit choice of full or shared-only access. Refuses to change an existing non-client organization role. Link creation does not confirm email delivery.",
    {
      portalId: z.string().describe("Portal ID to invite the client to"),
      email: z.string().trim().pipe(z.email()).describe("Client's email address"),
      name: z.string().optional().describe("Client's full name"),
      isFullAccess: z.boolean().describe("Explicit access choice: true for all portal pages, false for shared/public pages only"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ portalId, email, name, isFullAccess, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.invitePortalClient(portalId, email, name, { isFullAccess });
        // A complete invitation may carry a private link. Only expose that link once.
        return {
          structuredContent: { portalId, userId: result.userId, hasSignInLink: Boolean(result.magicLink), isFullAccess },
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "create_portal_magic_link",
    "Generate a passwordless portal access link for an existing portal member. Requires Gate for membership verification and a session cookie for link creation. Does not confirm email delivery; use the returned expiry if present.",
    {
      portalId: z.string().describe("Portal ID"),
      email: z.string().trim().pipe(z.email()).describe("Client's email address"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ portalId, email, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.getPortalMagicLink(portalId, email);
        if (rejectedResult(result) || !hasSignInLink(object(result) && "data" in result ? result.data : result)) {
          throw new Error("FuseBase returned no usable sign-in link. Check the portal's active links before retrying. The request may already have sent an email.");
        }
        // Keep the sign-in URL in a single channel.
        return { structuredContent: { portalId, delivery: "text" },
          content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
