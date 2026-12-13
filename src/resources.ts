/** Read-only MCP resources. Template names never include workspace identifiers in logs. */
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { ToolCatalog } from "./tool-catalog.js";
import { toolRuntime } from "./tool-runtime.js";
import { completeId } from "./navigation.js";
import { connectionInfo } from "./mcp-features.js";
import { version } from "./version.js";
import { formatContent } from "./tools/page-content.js";
import type { ClientProvider } from "./client.js";
import { loadGuideIndex, listGuideSections, getGuideContent, guideSuggestions, GUIDES_MISSING } from "./guide-loader.js";

function resource(uri: URL, mimeType: string, text: string) {
  return { contents: [{ uri: uri.href, mimeType, text }] };
}

function json(uri: URL, data: unknown) {
  return resource(uri, "application/json", JSON.stringify(data));
}

function param(value: string | string[]) {
  if (Array.isArray(value) || !value) throw new Error("Expected one identifier per URI segment.");
  return value;
}

export function registerResources(server: McpServer, getClient: ClientProvider): void {
  const runtime = toolRuntime(server);

  server.registerResource("workspaces", "fusebase://workspaces", {
    title: "Workspaces", description: "Accessible FuseBase workspaces and their identifiers.",
    mimeType: "application/json",
  }, (uri, extra) => runtime.read(server, "resource_read", "workspaces", extra, async () => {
    const client = await getClient();
    return json(uri, await client.listWorkspaces());
  }));

  server.registerResource("guides-index", "fusebase://guides/index", {
    title: "Guide index", description: "Local documentation grouped by section.",
    mimeType: "text/markdown",
  }, (uri, extra) => runtime.read(server, "resource_read", "guides-index", extra, async () => {
    const index = loadGuideIndex();
    if (!index.length) return resource(uri, "text/markdown", GUIDES_MISSING);
    const lines = ["# FuseBase guides", ""];
    for (const section of listGuideSections(index)) {
      lines.push(`## ${section.name} (${section.count} guides)`, "");
      for (const guide of index) {
        if (guide.section === section.name) lines.push(`- [${guide.title}](fusebase://guides/${guide.section}/${guide.slug})`);
      }
      lines.push("");
    }
    return resource(uri, "text/markdown", lines.join("\n"));
  }));

  server.registerResource("guide-content", new ResourceTemplate("fusebase://guides/{section}/{slug}", {
    list: undefined,
    complete: {
      section: value => guideSuggestions("section", value),
      slug: (value, context) => guideSuggestions("slug", value, context?.arguments?.section),
    },
  }), {
    title: "Guide article", description: "Full Markdown text of a downloaded help article.",
    mimeType: "text/markdown",
  }, (uri, { section, slug }, extra) => runtime.read(server, "resource_read", "guide-content", extra, async () => {
    const content = getGuideContent(param(section), param(slug));
    if (!content) throw new Error(loadGuideIndex().length ? "Guide not found. Read fusebase://guides/index for available articles." : GUIDES_MISSING);
    return resource(uri, "text/markdown", content);
  }));

  const page = { workspaceId: completeId(server, "workspaceId"), pageId: completeId(server, "pageId") };
  for (const format of ["html", "markdown"] as const) {
    const name = format === "html" ? "page-content" : "page-markdown";
    const uriTemplate = "fusebase://workspaces/{workspaceId}/pages/{pageId}" + (format === "html" ? "" : "/markdown");
    const mimeType = "text/" + format;
    server.registerResource(name, new ResourceTemplate(uriTemplate, { list: undefined, complete: page }), {
      title: format === "html" ? "Page HTML" : "Page Markdown",
      description: format === "html" ? "Classic page as HTML. Gate Markdown is escaped." : "Classic page as compact Markdown.",
      mimeType,
    }, (uri, { workspaceId, pageId }, extra) => runtime.read(server, "resource_read", name, extra, async () => {
      const client = await getClient();
      const page = await client.readPageDocument(param(workspaceId), param(pageId));
      return resource(uri, mimeType, formatContent(page, format));
    }));
  }

  server.registerResource("page-markdown-v3", new ResourceTemplate(
    "fusebase://workspaces/{workspaceId}/pages/{pageId}/markdown-v3", { list: undefined, complete: page },
  ), {
    title: "Markdown page and revision", description: "Native Gate Markdown source with the current revision in _meta. Requires notes.markdown read access.",
    mimeType: "text/markdown",
  }, (uri, { workspaceId, pageId }, extra) => runtime.read(server, "resource_read", "page-markdown-v3", extra, async () => {
    const note = await (await getClient()).markdownNote(param(workspaceId), { action: "read", pageId: param(pageId) });
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: note.markdown, _meta: { revision: note.revision } }] };
  }));

  server.registerResource("database-detail", new ResourceTemplate("fusebase://databases/{databaseId}", { list: undefined, complete: { databaseId: completeId(server, "databaseId") } }), {
    title: "Database details", description: "Database metadata, dashboards and views.",
    mimeType: "application/json",
  }, (uri, { databaseId }, extra) => runtime.read(server, "resource_read", "database-detail", extra, async () => {
    const client = await getClient();
    return json(uri, await client.getDatabaseDetail(param(databaseId)));
  }));

  server.registerResource("view-schema", new ResourceTemplate("fusebase://dashboards/{dashboardId}/views/{viewId}/schema", {
    list: undefined, complete: { dashboardId: completeId(server, "dashboardId"), viewId: completeId(server, "viewId") },
  }), {
    title: "View schema", description: "Current view columns and schemaHash for guarded edits.",
    mimeType: "application/json",
  }, (uri, { dashboardId, viewId }, extra) => runtime.read(server, "resource_read", "view-schema", extra, async () => {
    const client = await getClient();
    const { columns, schemaHash } = await client.getViewSchema(param(dashboardId), param(viewId));
    return json(uri, { columns, schemaHash });
  }));

  server.registerResource("view-row", new ResourceTemplate("fusebase://dashboards/{dashboardId}/views/{viewId}/rows/{rowUuid}", {
    list: undefined, complete: {
      dashboardId: completeId(server, "dashboardId"), viewId: completeId(server, "viewId"), rowUuid: completeId(server, "rowUuid"),
    },
  }), {
    title: "Database row", description: "Read one row in a view by ID. Returns every available cell by key, with no separate schema query.",
    mimeType: "application/json",
  }, (uri, { dashboardId, viewId, rowUuid }, extra) => runtime.read(server, "resource_read", "view-row", extra, async () => {
    const id = param(rowUuid);
    const table = param(dashboardId), view = param(viewId);
    const result = await (await getClient()).getDatabaseRows(table, view, {
      rowIds: [id], limit: 1, resolveNames: false, cacheStrategy: "bypass",
    });
    if (result.rows.length !== 1 || result.rows[0].rowUuid !== id) {
      throw new Error("Row unavailable in this view. Refresh get_database_rows.");
    }
    return json(uri, { dashboardId: table, viewId: view, rowUuid: id, cells: result.rows[0].cells });
  }));

  server.registerResource("task-description", new ResourceTemplate("fusebase://workspaces/{workspaceId}/tasks/{taskId}/description", {
    list: undefined, complete: { workspaceId: completeId(server, "workspaceId"), taskId: completeId(server, "taskId") },
  }), {
    title: "Workspace task description", description: "Read a FuseBase task description and its properties by workspace and task ID.",
    mimeType: "application/json",
  }, (uri, { workspaceId, taskId }, extra) => runtime.read(server, "resource_read", "task-description", extra, async () => {
    const workspace = param(workspaceId), task = param(taskId);
    const description = await (await getClient()).getTaskDescription(workspace, task);
    return json(uri, { workspaceId: workspace, taskId: task, description: description ?? null });
  }));

  server.registerResource("work-connectors", "fusebase://work/connectors", {
    title: "Automation connectors", description: "Automation catalog if the account has access, plus illustrative integration categories.",
    mimeType: "application/json",
  }, (uri, extra) => runtime.read(server, "resource_read", "work-connectors", extra, async () => {
    const client = await getClient();
    const pieces = await client.listAutomationPieces().catch(() => null);
    return json(uri, {
      available: pieces != null,
      automationPieces: pieces ?? [],
      ...(pieces == null ? { note: "Automation catalog unavailable. Check the web session and automation permissions." } : {}),
      featuredServicesAreExamples: true,
      featuredServices: [
        { name: "Firecrawl", type: "web-scraping" },
        { name: "n8n", type: "workflow-automation" },
        { name: "Asana", type: "project-management" },
        { name: "Notion", type: "content-sync" },
        { name: "Stripe", type: "payments-billing" },
      ],
    });
  }));

  server.registerResource("portal-clients", new ResourceTemplate("fusebase://portals/{portalId}/clients", { list: undefined, complete: { portalId: completeId(server, "portalId") } }), {
    title: "Portal clients", description: "Invited clients for a specific portal.",
    mimeType: "application/json",
  }, (uri, { portalId }, extra) => runtime.read(server, "resource_read", "portal-clients", extra, async () => {
    const client = await getClient();
    return json(uri, await client.listPortalClients(param(portalId)));
  }));
}

/** Local diagnostics stay available for filtered sessions and while upstream slots are busy. */
export function registerStatus(server: McpServer, catalog: ToolCatalog): void {
  server.registerResource("status", "fusebase://status", {
    title: "Connection status", description: "Server and SDK versions, negotiated protocol, tool selection, policy limits and installed guide count. No upstream request.",
    mimeType: "application/json",
  }, async (uri, ctx) => json(uri, {
    project: "FuseBase MCP Server", version, mcp: connectionInfo(server, ctx), ...catalog.status(), documentationGuides: loadGuideIndex().length,
  }));
}
