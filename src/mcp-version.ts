import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { DEFAULT_NEGOTIATED_PROTOCOL_VERSION, LATEST_PROTOCOL_VERSION, PROTOCOL_VERSION_META_KEY, type McpServer, type ServerContext } from "@modelcontextprotocol/server";

function installedVersion(name: string): string {
  // A bundled client may have the SDK code without its package metadata.
  // Diagnostics must still work when a manifest is unavailable.
  try {
    const path = findPackageJSON(name, import.meta.url);
    if (!path) return "unknown";
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && "version" in value && typeof value.version === "string"
      ? value.version : "unknown";
  } catch {
    return "unknown";
  }
}

// Read the resolved packages. A semver range from our manifest cannot identify the installed SDK.
export const mcp = {
  sdk: {
    server: installedVersion("@modelcontextprotocol/server"),
    client: installedVersion("@modelcontextprotocol/client"),
    node: installedVersion("@modelcontextprotocol/node"),
    apps: installedVersion("@modelcontextprotocol/ext-apps"),
    tasks: installedVersion("@modelcontextprotocol/ext-tasks"),
  },
  modernProtocol: "2026-07-28",
  legacyProtocol: LATEST_PROTOCOL_VERSION,
};

export function protocolInfo(server: McpServer, context: ServerContext) {
  const envelope = context.mcpReq.envelope;
  const claim = envelope && PROTOCOL_VERSION_META_KEY in envelope ? envelope[PROTOCOL_VERSION_META_KEY] : undefined;
  // A stateless legacy server never sees the initialization from the previous POST.
  const protocolVersion = typeof claim === "string" ? claim : server.server.getNegotiatedProtocolVersion() ??
    context.http?.req?.headers.get("mcp-protocol-version") ?? DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
  return { ...mcp, protocolVersion };
}
