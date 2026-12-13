import { ProtocolError, ProtocolErrorCode, type CallToolResult, type McpServer } from "@modelcontextprotocol/server";
import { object } from "./upstream-reply.js";
import { mcp } from "./mcp-version.js";

const status = "fusebase://status";
const pageWrites = new Set(["create_page", "create_interactive_app_page", "attach_gate_file", "update_page", "update_page_content", "append_page_content", "move_page", "delete_page", "copy_page"]);
const schemaWrites = new Set([
  "add_database_column", "delete_database_column", "rename_database_column", "reorder_database_columns",
  "add_relation_column", "add_lookup_column", "set_column_width", "update_view", "delete_view",
  "set_view_representation", "set_view_grouping",
]);
const databaseWrites = new Set(["update_database", "delete_database", "create_dashboard_table"]);
const rowWrites = new Set(["update_database_cell", "move_kanban_card", "fusebase_swarm_task_transition", "add_database_row", "batch_put_database_data"]);
const taskWrites = new Set(["create_task", "update_task", "delete_task"]);
const supported = /^fusebase:\/\/(?:workspaces\/[^/?#]+\/(?:pages\/[^/?#]+(?:\/markdown(?:-v3)?)?|tasks\/[^/?#]+\/description)|databases\/[^/?#]+|dashboards\/[^/?#]+\/views\/[^/?#]+\/(?:schema|rows\/[^/?#]+)|portals\/[^/?#]+\/clients)$/;

function segment(value: unknown) {
  if (typeof value !== "string" || !value || value === "." || value === ".." || value.length > 512) return;
  try { return encodeURIComponent(value); } catch { return; }
}

/** Only invalidate resources we can identify. A notification carries a URI, never a tool payload. */
function affected(name: string, args: Record<string, unknown>, result: Record<string, unknown>) {
  const uris = new Set<string>();
  function page(workspace: unknown, id: unknown) {
    const ws = segment(workspace), pageId = segment(id);
    if (!ws || !pageId) return;
    const base = `fusebase://workspaces/${ws}/pages/${pageId}`;
    if (args.contentVersion !== "markdown_v3") {
      uris.add(base);
      uris.add(base + "/markdown");
    }
    if (args.contentVersion !== "v2") uris.add(base + "/markdown-v3");
  }
  if (pageWrites.has(name)) {
    if (name !== "copy_page") page(args.workspaceId, args.pageId);
    page(result.destinationWorkspaceId ?? result.workspaceId ?? args.targetWorkspaceId ?? args.workspaceId, result.pageId ?? result.id);
  } else if (name === "trash_workspace_items" && Array.isArray(result.itemIds)) {
    for (const id of result.itemIds) page(args.workspaceId, id);
  } else if (schemaWrites.has(name)) {
    const dash = segment(args.dashboardId), view = segment(args.viewId);
    if (dash && view) uris.add(`fusebase://dashboards/${dash}/views/${view}/schema`);
  } else if (taskWrites.has(name)) {
    const ws = segment(args.workspaceId), task = segment(result.taskId ?? args.taskId);
    if (ws && task) uris.add(`fusebase://workspaces/${ws}/tasks/${task}/description`);
  } else if (rowWrites.has(name)) {
    const dash = segment(result.dashboardId ?? args.dashboardId), view = segment(result.viewId ?? args.viewId);
    if (!dash || !view) return uris;
    const row = (id: unknown) => {
      const key = segment(id);
      if (key) uris.add(`fusebase://dashboards/${dash}/views/${view}/rows/${key}`);
    };
    row(result.rowUuid ?? args.rowUuid ?? args.rowId);
    if (Array.isArray(args.rows)) for (const item of args.rows) if (object(item)) row(item.root_index_value);
    if (Array.isArray(result.createdRowIds)) for (const id of result.createdRowIds) row(id);
  } else if (databaseWrites.has(name)) {
    const db = segment(args.databaseId ?? args.dashboardId);
    if (db) uris.add("fusebase://databases/" + db);
  } else if (name === "invite_portal_client") {
    const portal = segment(args.portalId);
    if (portal) uris.add(`fusebase://portals/${portal}/clients`);
  }
  return uris;
}

type Updates = {
  publish: (uri: string) => void;
  profile: () => string | undefined;
  statusOnly: boolean;
};
const updates = new WeakMap<McpServer, Updates>();

export function registerUpdates(server: McpServer, profile: Updates["profile"], statusOnly: boolean) {
  // Legacy subscriptions live on one session. In 2026 the SDK manages exact URI filters on listen streams.
  const subscribed = new Set<string>();
  server.server.setRequestHandler("resources/subscribe", request => {
    const uri = request.params.uri;
    if (uri.length > 4096 || (uri !== status && (statusOnly || !supported.test(uri)))) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "No local change notifications for this resource.");
    }
    if (subscribed.size >= 256 && !subscribed.has(uri)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unsubscribe a resource before adding another.");
    }
    subscribed.add(uri);
    return {};
  });
  server.server.setRequestHandler("resources/unsubscribe", request => {
    subscribed.delete(request.params.uri);
    return {};
  });
  updates.set(server, {
    profile, statusOnly,
    publish(uri) {
      if (!server.isConnected()) return;
      if (!subscribed.has(uri) && server.server.getNegotiatedProtocolVersion() !== mcp.modernProtocol) return;
      void server.server.sendResourceUpdated({ uri }).catch(() => {});
    },
  });
}

/** Per-request HTTP servers share only the handler's filtered 2026 notification streams. */
export function useHttpPublisher(server: McpServer, publish: Updates["publish"]) {
  const state = updates.get(server);
  if (state) state.publish = publish;
}

export function statusChanged(server: McpServer) {
  updates.get(server)?.publish(status);
}

export function trackWrite(server: McpServer, name: string, args: Record<string, unknown>) {
  const state = updates.get(server);
  if (!state || state.statusOnly) return;
  const profile = state.profile();
  if (args.profile && args.profile !== (profile ?? "default")) return;
  return (result: CallToolResult) => {
    const data = object(result.structuredContent) ? result.structuredContent : {};
    if (result.isError || data.success === false || data.confirmationRequired === true || profile !== state.profile()) return;
    for (const uri of affected(name, args, data)) {
      try { state.publish(uri); } catch { /* A disconnected listener cannot roll back an upstream write. */ }
    }
  };
}
