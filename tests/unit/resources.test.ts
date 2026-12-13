import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolRuntime, type ToolEvent } from "../../src/tool-runtime.js";
import { fakeClient, startServer } from "./helpers/server.js";

let session: Awaited<ReturnType<typeof startServer>>;
afterEach(async () => { await session?.close(); });
async function read(uri: string) {
  const { contents } = await session.mcp.readResource({ uri });
  if (!("text" in contents[0])) throw new Error("Expected a text resource");
  return contents[0];
}

describe("MCP resources and prompts", () => {
  it("preserves existing URLs, adds Markdown and emits the versioned schema without backend metadata", async () => {
    const readPageDocument = vi.fn(async () => ({ text: "<h1>Hello</h1>", format: "html" }));
    session = await startServer(fakeClient({
      readPageDocument, getDatabaseDetail: async (id: string) => ({ id }),
      getViewSchema: async () => ({ schemaHash: "hash", columns: [{ key: "column" }], rawSchema: { internal: true } }),
    }));
    const url = "fusebase://workspaces/ws/pages/pg";
    expect(await read(url)).toMatchObject({ mimeType: "text/html", text: "<h1>Hello</h1>" });
    expect(await read(url + "/markdown")).toMatchObject({ mimeType: "text/markdown", text: "# Hello" });
    expect(readPageDocument).toHaveBeenCalledWith("ws", "pg");
    expect(await read("fusebase://databases/db")).toMatchObject({ text: '{"id":"db"}' });
    const schema = await read("fusebase://dashboards/dash/views/view/schema");
    expect(JSON.parse(String(schema.text))).toEqual({ schemaHash: "hash", columns: [{ key: "column" }] });
  });

  it("reads a native Markdown resource and passes its revision through MCP metadata", async () => {
    const markdownNote = vi.fn(async () => ({ markdown: "# Native\n\n<source>\n", revision: 14 }));
    session = await startServer(fakeClient({ markdownNote }));
    const uri = "fusebase://workspaces/ws/pages/pg/markdown-v3";
    expect(await read(uri)).toEqual({ uri, mimeType: "text/markdown", text: "# Native\n\n<source>\n", _meta: { revision: 14 } });
    expect(markdownNote).toHaveBeenCalledExactlyOnceWith("ws", { action: "read", pageId: "pg" });
  });

  it("suggests MCP prompt arguments locally, including transformed string inputs", async () => {
    const buildClient = vi.fn(() => fakeClient());
    session = await startServer(undefined, { buildClient });
    expect(session.mcp.getServerCapabilities()?.completions).toEqual({});
    for (const [prompt, name, value, expected] of [
      ["token-waste-audit", "focusArea", "Da", "databases"],
      ["fullstack-app-architecture", "needsDatabase", "f", "false"],
      ["import-knowledge-base", "sourceType", "mark", "Markdown Directory"],
      ["build-relational-database", "relationType", "one", "one-to-many"],
      ["summarize-page", "contentVersion", "mark", "markdown_v3"],
      ["audit-page-governance", "contentVersion", "v", "v2"],
    ]) {
      const result = await session.mcp.complete({ ref: { type: "ref/prompt", name: prompt }, argument: { name, value } });
      expect(result.completion.values).toEqual([expected]);
    }
    expect(buildClient).not.toHaveBeenCalled();
  });

  it("links page hits to Markdown resources and completes only IDs from the active profile", async () => {
    const searchPages = vi.fn(async () => ({
      match: "text", pages: [
        { id: "p1", title: "Native", contentVersion: "markdown_v3" },
        { id: "p2", title: "Classic", contentVersion: "v2" },
        { id: "hidden/path", title: "No ambiguous links" },
      ],
    }));
    session = await startServer(fakeClient({
      searchPages, listWorkspaces: async () => [{ workspaceId: "ws", title: "Docs" }],
      markdownNote: async () => ({ markdown: "New", revision: 1 }),
      readPageDocument: async () => ({ format: "html", text: "<p>Classic</p>" }),
    }));
    const { mcp } = session;
    const ref = { type: "ref/prompt" as const, name: "summarize-page" };
    const complete = async (name: string, workspaceId = "") => (await mcp.complete({
      ref, argument: { name, value: "" }, context: { arguments: { workspaceId } },
    })).completion.values;
    expect(await complete("workspaceId")).toEqual([]);
    await session.callText("list_workspaces");
    expect(await complete("workspaceId")).toEqual(["ws"]);
    const args = { workspaceId: "ws", query: "pages", includeLinks: true };
    const { content } = await mcp.callTool({ name: "search_pages", arguments: args });
    const prefix = "fusebase://workspaces/ws/pages/";
    expect(content).toMatchObject([
      { type: "text" }, { type: "resource_link", uri: prefix + "p1/markdown-v3" }, { type: "resource_link", uri: prefix + "p2/markdown" },
    ]);
    expect((await read(prefix + "p1/markdown-v3")).text).toBe("New");
    expect((await read(prefix + "p2/markdown")).text).toBe("Classic");
    expect(await complete("pageId", "ws")).toEqual(["p1", "p2"]);
    expect(await complete("pageId", "elsewhere")).toEqual([]);
    expect(await complete("pageId")).toEqual([]);
    expect(searchPages).toHaveBeenCalledExactlyOnceWith("ws", { query: "pages", limit: 20, offset: 0 });
    await session.callText("switch_active_profile", { profile: "other" });
    expect(await complete("workspaceId")).toEqual([]);
    expect(await complete("pageId", "ws")).toEqual([]);
    const other = await mcp.callTool({ name: "search_pages", arguments: { ...args, profile: "default" } });
    expect(other.content).toHaveLength(1);
    expect(await complete("workspaceId")).toEqual([]);
  });

  it("offers the schema of a listed view, without a second dashboard query", async () => {
    const listDashboards = vi.fn(async () => ({
      dashboards: [{ dashboardId: "d", databaseId: "db", name: "Plan", views: [{ viewId: "v", name: "Grid" }] }],
      page: 1, limit: 25, total: 1, nextPage: null,
    }));
    session = await startServer(fakeClient({ listDashboards }), { tier: "all" });
    const { content } = await session.mcp.callTool({ name: "list_dashboards", arguments: { includeLinks: true } });
    expect(content[1]).toMatchObject({ type: "resource_link", uri: "fusebase://dashboards/d/views/v/schema" });
    for (const dashboardId of ["d", "unknown"]) {
      const response = await session.mcp.complete({
        ref: { type: "ref/resource", uri: "fusebase://dashboards/{dashboardId}/views/{viewId}/schema" },
        argument: { name: "viewId", value: "" }, context: { arguments: { dashboardId } },
      });
      expect(response.completion.values).toEqual(dashboardId === "d" ? ["v"] : []);
    }
    expect(listDashboards).toHaveBeenCalledOnce();
  });

  it("links exactly scoped row IDs and reads a fresh row only when requested", async () => {
    const args = { dashboardId: "table", viewId: "view" };
    const entry = { rowUuid: "row1", cells: { field: 0 } };
    const result = {
      rows: [entry], columnKeys: ["field"], nextPage: null, meta: { total: 1, page: 1, limit: 1, total_pages: 1 },
    };
    const getDatabaseRows = vi.fn().mockResolvedValue(result);
    session = await startServer(fakeClient({ getDatabaseRows }), { tier: "all" });
    const { mcp } = session;
    const { content } = await mcp.callTool({ name: "get_database_rows", arguments: { ...args, columnKeys: ["field"], includeLinks: true } });
    const uri = "fusebase://dashboards/table/views/view/rows/row1";
    expect(content[1]).toMatchObject({ type: "resource_link", uri, mimeType: "application/json" });
    expect(getDatabaseRows).toHaveBeenCalledExactlyOnceWith("table", "view", { columnKeys: ["field"] });
    for (const parent of [args, { ...args, viewId: "other" }, { ...args, dashboardId: "other" }, {}]) {
      const answer = await mcp.complete({
        ref: { type: "ref/resource", uri: "fusebase://dashboards/{dashboardId}/views/{viewId}/rows/{rowUuid}" },
        argument: { name: "rowUuid", value: "ro" }, context: { arguments: parent },
      });
      expect(answer.completion.values).toEqual(parent === args ? ["row1"] : []);
    }
    expect(getDatabaseRows).toHaveBeenCalledOnce();
    expect(JSON.parse((await read(uri)).text)).toEqual({ ...args, ...entry });
    expect(getDatabaseRows).toHaveBeenLastCalledWith("table", "view", { rowIds: ["row1"], limit: 1, resolveNames: false, cacheStrategy: "bypass" });
    getDatabaseRows.mockResolvedValueOnce({ ...result, rows: [{ ...entry, rowUuid: "other" }] });
    await expect(read(uri)).rejects.toThrow(/unavailable/);
  });

  it("returns stable task, portal and database links without activating other profiles or directories", async () => {
    const tasks = [{ id: 23, title: "Review" }, { globalId: "wrong", workspaceId: "another" }];
    const web = fakeClient({
      searchTasks: async () => ({ tasks, total: 2, limit: 2, offset: 0 }),
      listTaskLists: async () => ({ taskLists: [], tasks }),
      getTaskDescription: async () => "Verify the estimate",
      listPortals: async () => [{ id: 123, globalId: "portal", name: "Partners" }],
      listAllDatabases: async () => ({ success: true, data: [{ global_id: "db", title: "Sales" }] }),
      listDatabases: async () => [{ databaseId: "db", dashboardId: "table", viewId: "grid", title: "Leads" }],
      getRecentPages: async () => ({ count: 1, notes: [{ globalId: "page", title: "Budget", contentVersion: "markdown_v3" }] }),
    });
    session = await startServer(web, { tier: "all" });
    const task = "fusebase://workspaces/ws/tasks/23/description";
    const cases: [string, Record<string, unknown>, string][] = [
      ["search_tasks", { workspaceId: "ws" }, task],
      ["list_task_lists", { workspaceId: "ws" }, task],
      ["get_recent_pages", { workspaceId: "ws" }, "fusebase://workspaces/ws/pages/page/markdown-v3"],
      ["list_portals", {}, "fusebase://portals/portal/clients"],
      ["list_databases", {}, "fusebase://dashboards/table/views/grid/schema"],
      ["list_all_databases", {}, "fusebase://databases/db"],
    ];
    for (const [name, args, uri] of cases) {
      const response = await session.mcp.callTool({ name, arguments: { ...args, includeLinks: true } });
      expect(response.content, name).toMatchObject([{ type: "text" }, { type: "resource_link", uri }]);
    }
    expect(JSON.parse((await read(task)).text)).toEqual({ workspaceId: "ws", taskId: "23", description: "Verify the estimate" });
    const suggestion = await session.mcp.complete({
      ref: { type: "ref/resource", uri: "fusebase://portals/{portalId}/clients" }, argument: { name: "portalId", value: "" },
    });
    expect(suggestion.completion.values).toEqual(["portal"]);
    await session.close();
    session = await startServer(web, { allowTools: ["search_tasks"] });
    const res = await session.mcp.callTool({ name: "search_tasks", arguments: { workspaceId: "ws", includeLinks: true } });
    expect(res.content).toHaveLength(1);
    await expect(read(task)).rejects.toThrow();
  });

  it("marks example connectors when the automation catalog is unavailable", async () => {
    session = await startServer(fakeClient());
    const response = await read("fusebase://work/connectors");
    expect(JSON.parse(String(response.text))).toMatchObject({ featuredServicesAreExamples: true, available: false, automationPieces: [] });
  });

  it("protects resource and prompt errors and only audits registered names", async () => {
    const events: ToolEvent[] = [];
    const runtime = new ToolRuntime(2, event => events.push(event));
    const error = async () => { throw new Error("Upstream error. token=private"); };
    session = await startServer(fakeClient({ getDatabaseDetail: error, getPageContent: error }), { runtime });
    await expect(read("fusebase://databases/hidden")).rejects.toThrow(/redacted/);
    await expect(session.mcp.getPrompt({ name: "audit-page-governance", arguments: { workspaceId: "w", pageId: "hidden" } })).rejects.toThrow(/redacted/);
    expect(events.map(e => e.event)).toEqual(["resource_read", "prompt_get"]);
    expect(JSON.stringify(events)).not.toMatch(/hidden|private/);
    expect(runtime.snapshot("resource_read")).toMatchObject({ active: 0, error: 1 });
    expect(runtime.snapshot("prompt_get")).toMatchObject({ active: 0, error: 1 });
    expect(runtime.snapshot()).toMatchObject({ active: 0, error: 0 });
  });

  it("applies the same capacity to all handlers except local status", async () => {
    const runtime = new ToolRuntime(1);
    let start!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { start = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    session = await startServer(fakeClient({ listWorkspaces: async () => { start(); await waiting; return []; } }), { runtime });
    const result = read("fusebase://workspaces");
    try {
      await entered;
      expect(runtime.atCapacity()).toBe(true);
      await expect(session.mcp.getPrompt({ name: "create-sop", arguments: { title: "Test" } })).rejects.toThrow(/busy/);
      expect((await session.callText("list_workspaces")).isError).toBe(true);
      expect((await read("fusebase://status")).mimeType).toBe("application/json");
    } finally { release(); await result; }
    expect(runtime.atCapacity()).toBe(false);
  });

  it("accepts the MCP string argument false and omits database provisioning from the prompt", async () => {
    session = await startServer();
    const response = await session.mcp.getPrompt({ name: "fullstack-app-architecture", arguments: { appName: "example", needsDatabase: "false" } });
    expect(JSON.stringify(response.messages)).not.toContain("create_isolated_store");
    expect(JSON.stringify(response.messages)).toContain("does not need a database");
  });
});
