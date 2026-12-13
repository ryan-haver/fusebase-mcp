import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mcp } from "./mcp-version.js";

export const cardName = "io.github.ryan-haver/fusebase-mcp";
const repository = "https://github.com/ryan-haver/fusebase-mcp";
const cardType = "application/mcp-server-card+json";

/** Use the operator's canonical endpoint even when running behind a reverse proxy. */
export function publicEndpoint(value?: string, setting = "MCP_PUBLIC_URL"): string | undefined {
  if (!value) return;
  const error = new Error(setting + " must be an HTTPS domain and /mcp path without credentials, query or fragment.");
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?\/mcp\/?$/i.test(value)) throw error;
  let url: URL;
  try { url = new URL(value); } catch { throw error; }
  if (!/^([a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]*$/.test(url.hostname) ||
    !/^\/mcp\/?$/.test(url.pathname)) throw error;
  return url.origin + "/mcp";
}

function document(type: string, value: unknown) {
  const body = JSON.stringify(value);
  const etag = '"' + createHash("sha256").update(body).digest("hex") + '"';
  return (req: IncomingMessage, res: ServerResponse) => {
    const matched = req.headers["if-none-match"]?.split(",").some(tag =>
      tag.trim() === "*" || tag.trim().replace(/^W\//, "") === etag);
    res.writeHead(matched ? 304 : 200, {
      "Content-Type": type, "Cache-Control": "public, max-age=300", ETag: etag,
      "X-Content-Type-Options": "nosniff",
    }).end(matched || req.method === "HEAD" ? undefined : body);
  };
}

/** Static discovery intentionally contains no user, tool policy, secret or client-supplied fields. */
export function publicDocuments(endpoint: string | undefined, version: string, bearer: boolean) {
  const url = publicEndpoint(endpoint);
  if (!url) return;
  const catalog = document("application/ai-catalog+json", {
    specVersion: "1.0",
    entries: [{ identifier: `urn:air:${new URL(url).hostname}:mcp:fusebase`, type: cardType, url: url + "/server-card" }],
  });
  const card = document(cardType, {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: cardName, title: "FuseBase", version,
    description: "Work with FuseBase pages, tasks, files, databases, portals and automations.",
    websiteUrl: repository, repository: { url: repository, source: "github" },
    remotes: [{
      type: "streamable-http", url,
      supportedProtocolVersions: [mcp.modernProtocol, mcp.legacyProtocol, "2025-06-18", "2025-03-26"],
      ...(bearer && { headers: [{
        name: "Authorization", description: "Bearer token issued by the MCP server operator, including the Bearer prefix.",
        isRequired: true, isSecret: true,
      }] }),
    }],
  });
  return new Map([["/.well-known/ai-catalog.json", catalog], ["/mcp/server-card", card]]);
}
