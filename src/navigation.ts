import type { CallToolResult, McpServer, ResourceLink } from "@modelcontextprotocol/server";
import { suggestions } from "./completion.js";
import { isGuideSegment } from "./guide-url.js";
import { object } from "./upstream-reply.js";

type Field = "workspaceId" | "pageId" | "taskId" | "databaseId" | "dashboardId" | "viewId" | "rowUuid" | "portalId";
const observed = new Set([
  "list_workspaces", "search_pages", "list_pages", "get_recent_pages", "search_guides", "list_portals",
  "search_tasks", "list_task_lists", "list_databases", "list_all_databases", "list_dashboards", "get_database_rows",
]);
type Seen = { field: Field; id: string; parent?: string; expires: number };
const memory = new WeakMap<McpServer, { profile: () => string | undefined; seen?: Map<string, Seen> }>();

export function enableNavigation(server: McpServer, profile: () => string | undefined, keepIds: boolean) {
  memory.set(server, { profile, seen: keepIds ? new Map() : undefined });
}
export function clearNavigation(server: McpServer) {
  memory.get(server)?.seen?.clear();
}

type Context = { arguments?: Record<string, string> };

/** Suggestions come from successful calls in this session only. No network or shared profile cache. */
export function completeId(server: McpServer, field: Field) {
  return (prefix: string, context?: Context) => {
    const args = context?.arguments;
    let parent: string | undefined;
    if (field === "pageId" || field === "taskId") {
      parent = id(args?.workspaceId);
      if (!parent) return [];
    } else if (field === "viewId" || field === "rowUuid") {
      parent = id(args?.dashboardId);
      if (!parent) return [];
      if (field === "rowUuid") {
        const view = id(args?.viewId);
        if (!view) return [];
        parent += "/" + view;
      }
    }
    const values: string[] = [];
    const session = memory.get(server);
    if (!session?.seen) return [];
    for (const [key, value] of session.seen) {
      if (value.expires <= Date.now()) session.seen.delete(key);
      else if (field === value.field && parent === value.parent) values.push(value.id);
    }
    return suggestions(values, prefix);
  };
}

function id(value: unknown) {
  // Keep suggestions and deep links to simple, single-segment FuseBase IDs.
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,255}$/.test(value) ? value : undefined;
}

function records(value: unknown) {
  return Array.isArray(value) ? value.slice(0, 500).filter(object) : [];
}

export function observeResults(server: McpServer, name: string, args: Record<string, unknown>) {
  const session = memory.get(server);
  if (!session || (!session.seen && !args.includeLinks) || !observed.has(name)) return;
  const profile = session.profile();
  if (args.profile && args.profile !== (profile ?? "default")) return;
  return (result: CallToolResult) => {
    const data = result.structuredContent;
    if (result.isError || !object(data) || session.profile() !== profile) return;
    const links: ResourceLink[] = [];
    const now = Date.now();
    const { seen } = session;
    function remember(field: Field, value: unknown, parent?: string) {
      const key = id(value);
      if (!key || !seen) return key;
      const index = [field, parent, key].join("/");
      seen.delete(index);
      seen.set(index, { field, parent, id: key, expires: now + 300_000 });
      if (seen.size > 500) seen.delete(seen.keys().next().value!);
      return key;
    }
    function link(uri: string, label: unknown, mimeType = "text/markdown") {
      if (!args.includeLinks || links.length >= 10 || links.some(item => item.uri === uri)) return;
      const title = typeof label === "string" && label.trim()
        ? label.trim().slice(0, 128).replace(/[\uD800-\uDBFF]$/, "") : "FuseBase resource";
      links.push({ type: "resource_link", uri, name: title, mimeType });
    }
    if (name === "list_workspaces") {
      for (const ws of records(data.workspaces)) remember("workspaceId", ws.workspaceId);
    } else if (name === "list_dashboards") {
      for (const table of records(data.dashboards)) {
        remember("databaseId", table.databaseId);
        const dash = remember("dashboardId", table.dashboardId);
        if (!dash) continue;
        const tableName = (typeof table.name === "string" && table.name.trim()) || dash;
        for (const view of records(table.views)) {
          const key = remember("viewId", view.viewId, dash);
          const viewName = (typeof view.name === "string" && view.name.trim()) || key;
          if (key) link(`fusebase://dashboards/${dash}/views/${key}/schema`, tableName + " / " + viewName, "application/json");
        }
      }
    } else if (name === "list_databases") {
      for (const table of records(data.databases)) {
        remember("databaseId", table.databaseId);
        const dash = remember("dashboardId", table.dashboardId);
        const view = dash && remember("viewId", table.viewId, dash);
        if (view) link(`fusebase://dashboards/${dash}/views/${view}/schema`, table.title, "application/json");
      }
    } else if (name === "list_all_databases") {
      for (const database of records(data.data)) {
        const key = remember("databaseId", database.global_id);
        if (key) link("fusebase://databases/" + key, database.title, "application/json");
      }
    } else if (name === "get_database_rows") {
      const dash = remember("dashboardId", args.dashboardId);
      const view = dash && remember("viewId", args.viewId, dash);
      if (!dash || !view) return;
      for (const row of records(data.rows)) {
        const key = remember("rowUuid", row.rowUuid, dash + "/" + view);
        if (key) link(`fusebase://dashboards/${dash}/views/${view}/rows/${key}`, "Row " + key, "application/json");
      }
    } else if (name === "list_portals") {
      for (const portal of records(data.portals)) {
        const key = remember("portalId", id(portal.globalId) ?? portal.id);
        if (key) link(`fusebase://portals/${key}/clients`, portal.name ?? portal.title ?? "Portal clients", "application/json");
      }
    } else if (name === "search_tasks" || name === "list_task_lists") {
      const ws = remember("workspaceId", args.workspaceId);
      if (!ws) return;
      for (const task of records(data.tasks)) {
        if (task.workspaceId && task.workspaceId !== ws) continue;
        const raw = task.globalId ?? task.taskId ?? task.id;
        const key = remember("taskId", Number.isSafeInteger(raw) ? String(raw) : raw, ws);
        if (key) link(`fusebase://workspaces/${ws}/tasks/${key}/description`, task.title ?? key, "application/json");
      }
    } else if (name === "search_guides") {
      for (const guide of records(data.results)) {
        if (isGuideSegment(guide.section) && isGuideSegment(guide.slug)) {
          link(`fusebase://guides/${guide.section}/${guide.slug}`, guide.title);
        }
      }
    } else {
      const ws = remember("workspaceId", args.workspaceId);
      if (!ws) return;
      for (const page of records(data.pages)) {
        if (page.workspaceId && page.workspaceId !== ws) continue;
        const key = remember("pageId", page.id, ws);
        const format = page.contentVersion === "markdown_v3" ? "markdown-v3" : "markdown";
        if (key) link(`fusebase://workspaces/${ws}/pages/${key}/${format}`, page.title || key);
      }
    }
    if (links.length) result.content = [...(result.content ?? []), ...links];
  };
}
