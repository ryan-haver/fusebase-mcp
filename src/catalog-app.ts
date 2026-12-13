import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { toolRuntime } from "./tool-runtime.js";

const enabled = new WeakSet<McpServer>();
const results = new Set(["list_pages", "get_recent_pages", "search_pages", "list_dashboards", "get_database_schema", "get_database_rows"]);
const explorerUri = "ui://fusebase/tool-explorer.html";
const resultsUri = "ui://fusebase/results.html";
const assets = new Map<string, Promise<string>>();

/** Apps may call the metadata search. Workspace reads are exclusively model initiated. */
export function appMetadata(server: McpServer, name: string) {
  if (!enabled.has(server)) return;
  if (name === "search_tools") return { resourceUri: explorerUri, visibility: ["model" as const, "app" as const] };
  if (results.has(name)) return { resourceUri: resultsUri, visibility: ["model" as const] };
}

function load(file: string) {
  let html = assets.get(file);
  if (!html) {
    html = readFile(new URL("../dist/" + file + ".html", import.meta.url), "utf8").catch(() => {
      assets.delete(file);
      throw new Error("FuseBase app is missing. Run npm run build or reinstall the package.");
    });
    assets.set(file, html);
  }
  return html;
}

export function registerApps(server: McpServer) {
  enabled.add(server);
  const ui = { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, prefersBorder: true };
  for (const [name, resource, file, description] of [
    ["FuseBase tool explorer", explorerUri, "tool-explorer", "Browse the permitted catalog, filter connection types and inspect tool schemas."],
    ["FuseBase results", resultsUri, "results", "Filter returned pages, dashboards and columns or sort rows locally. No additional calls."],
  ] as const) {
    const config = {
      description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui },
      cacheHint: { cacheScope: "private" as const, ttlMs: 300_000 },
    };
    registerAppResource(server, name, resource, config, (uri, extra) => toolRuntime(server).read(server, "resource_read", file, extra, async () => ({
      contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: await load(file), _meta: { ui } }],
    })));
  }
}
