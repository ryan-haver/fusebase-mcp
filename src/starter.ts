import { fileURLToPath } from "node:url";

/** Small, fixed set of reads for a first connection with either FuseBase gateway. */
export const starterTools: ReadonlySet<string> = new Set([
  "check_session_health", "check_version", "search_tools",
  "list_workspaces", "list_folders", "list_pages", "search_pages", "get_page", "get_page_content",
  "list_folder_files", "list_dashboards", "list_databases", "get_database_schema", "get_database_rows",
  "list_database_row_ids", "list_database_relations", "get_tags", "get_members", "list_portals", "get_portal_pages",
]);

/** No settings or credentials are read while rendering configuration. */
export function starterConfig(format: string) {
  const command = process.execPath;
  const args = [fileURLToPath(new URL("./index.js", import.meta.url)), "--transport", "stdio", "--starter"];
  let value;
  switch (format) {
    case "json":
      value = { mcpServers: { fusebase: { command, args } } };
      break;
    case "vscode":
      value = { servers: { fusebase: { type: "stdio", command, args } } };
      break;
    case "opencode":
      value = { mcp: { servers: { fusebase: { type: "local", command: [command, ...args], pool: false } } } };
      break;
    case "codex": {
      // JSON string escapes also work in TOML basic strings, except the DEL control character.
      const quote = (item: string) => JSON.stringify(item).replaceAll(String.fromCharCode(127), "\\u007f");
      return [
        "[mcp_servers.fusebase]",
        "command = " + quote(command),
        "args = [" + args.map(quote).join(", ") + "]",
        'env_vars = ["FUSEBASE_GATE_TOKEN", "FUSEBASE_DASHBOARDS_TOKEN", "FUSEBASE_TOKEN"]',
      ].join("\n");
    }
    default:
      throw new Error("Choose --client-config json, codex, vscode or opencode.");
  }
  return JSON.stringify(value, null, 2);
}
