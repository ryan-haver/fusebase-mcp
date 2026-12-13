import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { FusebaseClient } from "../../src/client.js";
import { startServer } from "./helpers/server.js";

const exact = { applyDefaults: false };
const gate = new FusebaseGateBridge({ gateToken: "example", dashboardsToken: "example", useEnvironment: false });
const client = new FusebaseClient({ host: "example.invalid", orgId: "org", gateBridge: gate, autoRefresh: false });
const portal = { id: "p", workspaceId: "ws", orgId: "org", domain: "demo.invalid" };
const menu = { id: "root", name: "Docs", type: "notesFolder", visible: true, index: 0, positionType: "top", slug: "docs" };
const page = { ...menu, id: "leaf", type: "portalPage", pageId: "page", children: [] };
const block = { blockId: "b", draftOnly: true, editOperation: null, place: "center", templateType: null, title: "Title", type: "heading" };
const column = { columnName: "key", dataType: "text", isNullable: false, ordinalPosition: 1 };
const table = { tableName: "orders", schemaName: "public", columns: [column] };
let server: Awaited<ReturnType<typeof startServer>> | undefined;

function spy() {
  return vi.spyOn(gate, "toolCall").mockRejectedValue(new Error("Extra upstream call"));
}

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

describe("Gate permission registry", () => {
  const tool = "fusebase_token_permission_catalog";
  const required = { requested: "getWorkspaceMarkdownNote", found: true, operation_id: "getWorkspaceMarkdownNote", required_permission: "notes.markdown.read" };
  const free = { requested: "getHealth", found: true, operation_id: "getHealth", required_permission: null };
  const unknown = { requested: "unknown", found: false, operation_id: null, required_permission: null };
  const data = { permissions: ["notes.markdown.read"], missing: ["unknown"], operations: [required, free, unknown, required] };
  const operations = data.operations.map(item => item.requested);

  it("preserves the full catalog and looks up named operations in read-only mode without executing them", async () => {
    const catalog = { ok: true, data: { permissions: ["notes.read"] } };
    const calls = spy().mockResolvedValueOnce(catalog).mockResolvedValueOnce({
      ok: true, data: { success: true, data: { ...data, unrelated: "omit" } },
    });
    server = await startServer(client, { tier: "all", readOnly: true });
    const all = await server.mcp.callTool({ name: tool, arguments: {} });
    expect(all.structuredContent).toEqual({ catalog });
    expect(all.content).toMatchObject([{ text: JSON.stringify(catalog) }]);
    const match = await server.mcp.callTool({ name: tool, arguments: { operations: operations.map(item => " " + item) } });
    const expected = { permissions: data.permissions, missing: data.missing, operations: data.operations.map(item => ({
      requested: item.requested, found: item.found, operationId: item.operation_id, requiredPermission: item.required_permission,
    })) };
    expect(match.structuredContent).toEqual({ catalog: expected });
    expect(match.content).toMatchObject([{ text: JSON.stringify(expected) }]);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(calls).toHaveBeenNthCalledWith(1, "listPermissionCatalog", {});
    expect(calls).toHaveBeenNthCalledWith(2, "resolveOperationPermissions", { body: { operations } }, "gate", exact);
  });

  it("rejects unusable names before contacting Gate", async () => {
    const calls = spy();
    server = await startServer(client, { tier: "all" });
    for (const inputs of [[], [" "], ["x".repeat(257)], Array(257).fill("x")]) {
      expect((await server.callText(tool, { operations: inputs })).isError).toBe(true);
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it("never interprets incomplete or contradictory registry results as public access", async () => {
    const calls = spy();
    server = await startServer(client, { tier: "all" });
    for (const invalid of [
      {}, { ...data, missing: [] }, { ...data, permissions: [] },
      { ...data, permissions: [...data.permissions, ...data.permissions] },
      { ...data, permissions: ["notes.write"] }, { ...data, operations: [required] },
      { ...data, operations: [free, required, unknown, required] },
      { ...data, operations: [required, { ...free, required_permission: undefined }, unknown, required] },
      { ...data, operations: [required, free, { ...unknown, operation_id: "unknown" }, required] },
    ]) {
      calls.mockResolvedValueOnce({ data: invalid });
      const result = await server.callText(tool, { operations });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("inconsistent Gate permission lookup");
    }
  });
});

describe("portal reads", () => {
  it("keeps setup fields out of both MCP representations without changing the source", async () => {
    const privateRecord = { ...portal, setupCode: "private-marker", settings: { setup_password: "private-marker", theme: "dark" } };
    vi.spyOn(client, "listPortals").mockResolvedValue([privateRecord]);
    vi.spyOn(client, "getPortal").mockResolvedValue(privateRecord);
    vi.spyOn(client, "getWorkspacePortal").mockResolvedValue({ portals: [privateRecord] });
    spy().mockResolvedValue({ portals: [privateRecord] });
    server = await startServer(client, { tier: "all" });
    for (const params of [
      { name: "list_portals", arguments: {} },
      { name: "get_portal", arguments: { portalId: "p" } },
      { name: "get_workspace_portal", arguments: { workspaceId: "ws" } },
      { name: "fusebase_direct_tool_call", arguments: { opId: "listPortals" } },
    ]) {
      const result = await server.mcp.callTool(params);
      expect(result.isError).not.toBe(true);
      for (const output of [result.content, result.structuredContent]) {
        expect(JSON.stringify(output)).toContain("dark");
        expect(JSON.stringify(output)).not.toMatch(/private-marker|setupCode|setup_password/);
      }
    }
    expect(privateRecord.settings.setup_password).toBe("private-marker");
  });
  it("returns the nested tree, matching leaf or projected header and style for the correct portal", async () => {
    const items = [{ ...menu, children: [page] }];
    const calls = spy()
      .mockResolvedValueOnce({ portals: [portal] }).mockResolvedValueOnce({ data: { items } })
      .mockResolvedValueOnce({ portals: [portal] }).mockResolvedValueOnce({ items })
      .mockResolvedValueOnce({ portals: [portal] }).mockResolvedValueOnce({ data: { ...portal, style: { theme: "light" } } });
    expect(await client.getPortalNavigationMenu("ws")).toEqual(items);
    expect(await client.getPortalPages("ws", "page")).toEqual([page]);
    expect(await client.getPortalTheme({ portalDomain: "DEMO.INVALID" })).toEqual({ portalId: "p", workspaceId: "ws", header: null, style: { theme: "light" } });
    expect(calls).toHaveBeenNthCalledWith(2, "listPortalContent", { orgId: "org", portalId: "p" }, "gate", exact);
  });

  it("stops on ambiguous, conflicting or missing portal references", async () => {
    const calls = spy().mockResolvedValue({ portals: [portal, { ...portal, id: "second" }] });
    await expect(client.getPortal("ws")).rejects.toThrow(/Several/);
    await expect(client.getWorkspacePortal("ws")).rejects.toThrow(/Several/);
    await expect(client.getPortalPages("ws", undefined, "third")).rejects.toThrow(/No portal/);
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("reads draft identities and details via fixed endpoints under a read-only policy", async () => {
    const detail = { ...block, layout: {}, kind: null, settings: null };
    const calls = spy().mockResolvedValueOnce({ blocks: [{ ...block, internal: "omit" }] })
      .mockResolvedValueOnce({ data: detail }).mockResolvedValueOnce({ ...detail, blockId: "other" });
    server = await startServer(client, { tier: "all", readOnly: true });
    const args = { portalId: "p", pageId: "page" };
    expect(JSON.parse((await server.callText("list_portal_blocks", args)).text)).toEqual({ ...args, blocks: [block] });
    expect(JSON.parse((await server.callText("get_portal_block", { ...args, blockId: "b" })).text)).toEqual(detail);
    expect((await server.callText("get_portal_block", { ...args, blockId: "b" })).isError).toBe(true);
    expect(calls).toHaveBeenNthCalledWith(2, "getPortalBlock", { ...args, blockId: "b", orgId: "org" }, "gate", exact);
  });
});

describe("portal draft changes", () => {
  const name = "stage_portal_page";
  const target = { portalId: "p", workspaceId: "ws", noteId: "note" };
  const staged = {
    noteId: "note", menuItemId: "entry", pageId: "new", blockId: "b", branchId: "draft",
    url: "/docs", seqs: [21, 22, 23], staged: true,
  };
  it("checks the workspace and published menu, stages an existing note and never publishes", async () => {
    const calls = spy().mockResolvedValueOnce(portal).mockResolvedValueOnce({ items: [{ ...menu, children: [] }] })
      .mockResolvedValueOnce({ data: staged });
    server = await startServer(client, { tier: "all" });
    const result = await server.mcp.callTool({ name, arguments: { ...target, title: "Guide", parentId: "root" } });
    expect(result.structuredContent).toEqual({ ...staged, ...target, published: false });
    expect(calls.mock.calls.map(([op]) => op)).toEqual(["getPortal", "listPortalContent", "addPortalInternalSpacePage"]);
    expect(calls).toHaveBeenLastCalledWith("addPortalInternalSpacePage", {
      orgId: "org", portalId: "p", body: { title: "Guide", parentId: "root", noteId: "note" },
    }, "gate", exact);
  });

  it("stops before changing a different workspace or duplicating a menu item", async () => {
    const calls = spy().mockResolvedValueOnce({ ...portal, workspaceId: "other" })
      .mockResolvedValueOnce(portal).mockResolvedValueOnce({ items: [{ ...menu, children: [{ ...page, noteId: "note" }] }] });
    server = await startServer(client, { tier: "all" });
    expect((await server.callText(name, { ...target, parentId: "root", positionType: "top" })).isError).toBe(true);
    expect(calls).not.toHaveBeenCalled();
    expect((await server.callText(name, target)).text).toMatch(/does not match/);
    expect((await server.callText(name, target)).text).toMatch(/already/);
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("won't confirm a different note or an unverified draft", async () => {
    const calls = spy().mockResolvedValueOnce(portal).mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ ...staged, noteId: "other" });
    server = await startServer(client, { tier: "all" });
    expect(await server.callText(name, target)).toMatchObject({ isError: true, text: expect.stringContaining("customizer") });
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("exposes portal IDs without unknown setup fields or admin data", async () => {
    spy().mockResolvedValueOnce({ portal: { ...portal, setupPassword: "hidden" }, setup: "private" })
      .mockResolvedValueOnce({ portal: { ...portal, orgId: "another" } });
    server = await startServer(client, { tier: "all" });
    const params = { name: "create_portal", arguments: { workspaceId: "ws", name: "Demo", domain: "demo.invalid" } };
    const created = await server.mcp.callTool(params);
    expect(created.structuredContent).toMatchObject({ success: true, portalId: "p", workspaceId: "ws" });
    expect(JSON.stringify(created)).not.toMatch(/private|hidden/);
    expect((await server.mcp.callTool(params)).isError).toBe(true);
  });

  it("handles an invitation with no returned sign-in link and refuses ambiguous responses", async () => {
    const calls = spy().mockResolvedValueOnce({ users: [] }).mockResolvedValueOnce({ userId: 22, magicLink: null })
      .mockResolvedValueOnce({ users: [] }).mockResolvedValueOnce({});
    server = await startServer(client, { tier: "all" });
    const args = { portalId: "p", email: "user@example.org", isFullAccess: false };
    expect((await server.callText("invite_portal_client", { ...args, email: "no-domain" })).isError).toBe(true);
    expect(calls).not.toHaveBeenCalled();
    expect(JSON.parse((await server.callText("invite_portal_client", args)).text)).toEqual({ userId: 22, magicLink: null });
    expect((await server.callText("invite_portal_client", args)).isError).toBe(true);
    expect(calls).toHaveBeenCalledTimes(4);
  });
});

describe("stage and SQL inspection", () => {
  it("projects stages, defaults to compact counts and describes one table", async () => {
    const stage = { globalId: "s", storeGlobalId: "db", stage: "dev", status: "active", createdAt: "today", updatedAt: "today" };
    const stats = { databaseName: "orders", schemaName: "public", totalRowCount: 2, tableCount: 1, tables: [{ ...table, rowCount: 2, tableType: "table" }] };
    const calls = spy().mockResolvedValueOnce({ stages: [{ ...stage, bindingConfig: { omit: true } }] })
      .mockResolvedValueOnce({ data: stats }).mockResolvedValueOnce(stats).mockResolvedValueOnce({ table });
    server = await startServer(client, { tier: "all", readOnly: true });
    expect(JSON.parse((await server.callText("list_isolated_store_stages", { storeId: "db" })).text)).toEqual({ storeId: "db", stages: [stage] });
    const args = { storeId: "db", stage: "dev" };
    const summary = JSON.parse((await server.callText("get_isolated_sql_stats", args)).text);
    expect(summary.tables[0]).toEqual({ tableName: "orders", schemaName: "public", tableType: "table", rowCount: 2, columnCount: 1 });
    expect(JSON.parse((await server.callText("get_isolated_sql_stats", { ...args, includeColumns: true })).text).tables[0].columns).toEqual([column]);
    expect(JSON.parse((await server.callText("describe_isolated_sql_table", { ...args, table: "orders" })).text)).toEqual({ ...args, ...table });
    expect(calls).toHaveBeenLastCalledWith("describeIsolatedStoreSqlTable", { ...args, orgId: "org", tableName: "orders" }, "gate", exact);
  });

  it("rejects incomplete or mismatched metadata and requires a stage before the request", async () => {
    const calls = spy().mockResolvedValueOnce({ table: { ...table, tableName: "other" } }).mockResolvedValueOnce({});
    server = await startServer(client, { tier: "all" });
    const args = { storeId: "db", stage: "dev" };
    expect((await server.callText("get_isolated_sql_stats", { storeId: "db" })).isError).toBe(true);
    expect((await server.callText("describe_isolated_sql_table", { ...args, table: "orders" })).isError).toBe(true);
    expect((await server.callText("get_isolated_sql_stats", args)).isError).toBe(true);
    expect(calls).toHaveBeenCalledTimes(2);
  });
});

describe("Gate stage history and structured conditions", () => {
  const args = { storeId: "db", stage: "dev" };
  const revision = {
    globalId: "r1", storeGlobalId: "db", stage: "dev", kind: "checkpoint", label: "Before changes",
    revisionNumber: 1, snapshotRef: "hidden", metadata: { private: true }, createdAt: "t", updatedAt: "t",
  };

  it("uses the same structured operations for selection and counts", async () => {
    const calls = spy().mockResolvedValueOnce({ data: { count: 0 } }).mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ count: 3 });
    const filters = [
      { column: "id", operator: "in", value: [1, 3] }, { column: "title", operator: "ilike", value: "%test%" },
      { column: "time", operator: "is_not_null" }, { column: "amount", operator: "gte", value: 0 },
    ];
    server = await startServer(client, { tier: "all", readOnly: true });
    const input = { ...args, table: "orders", filters };
    const res = await server.callText("count_isolated_sql_rows", input);
    expect(JSON.parse(res.text)).toEqual({ ...args, tableName: "orders", count: 0 });
    expect(calls).toHaveBeenCalledWith("countIsolatedStoreSqlRows", {
      ...args, orgId: "org", body: { tableName: "orders", filters },
    }, "gate", exact);
    const selected = await server.callText("select_isolated_sql_rows", input);
    expect(JSON.parse(selected.text)).toEqual({ rows: [], nextOffset: null });
    expect(calls.mock.calls[1][1]?.body).toMatchObject({ tableName: "orders", filters });
    await server.callText("count_isolated_sql_rows", { ...args, table: "orders", where: { quiet: false, empty: null } });
    expect(calls.mock.calls[2][1]?.body).toEqual({ tableName: "orders", filters: [
      { column: "quiet", operator: "eq", value: false }, { column: "empty", operator: "is_null" },
    ] });
  });

  it("checks conditions and rejects inconsistent result counts and offsets", async () => {
    const calls = spy().mockResolvedValueOnce({ count: -1 })
      .mockResolvedValueOnce({ rows: [], page: { limit: 50, offset: 9, rowCount: 0 } });
    server = await startServer(client, { tier: "all" });
    const target = { ...args, table: "orders" };
    for (const filters of [
      [{ column: "id", operator: "in", value: [] }], [{ column: "id", operator: "lt" }],
      [{ column: "id", operator: "is_null", value: 5 }], [{ column: "id", operator: "unsupported" }],
    ]) expect((await server.callText("count_isolated_sql_rows", { ...target, filters })).isError).toBe(true);
    expect((await server.callText("count_isolated_sql_rows", {
      ...target, filters: [{ column: "id", operator: "eq", value: 1 }], where: { id: 1 },
    })).isError).toBe(true);
    expect(calls).not.toHaveBeenCalled();
    expect((await server.callText("count_isolated_sql_rows", target)).isError).toBe(true);
    expect((await server.callText("select_isolated_sql_rows", target)).isError).toBe(true);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("pages through validated revisions newest first without returning provider metadata", async () => {
    const revisions = [revision, { ...revision, revisionNumber: 2, globalId: "r2", snapshotRef: null }];
    const calls = spy().mockResolvedValue({ revisions });
    server = await startServer(client, { tier: "all", readOnly: true });
    const res = await server.callText("list_isolated_store_revisions", { ...args, limit: 1 });
    expect(JSON.parse(res.text)).toMatchObject({ ...args, total: 2, nextOffset: 1, revisions: [{ globalId: "r2", hasSnapshot: false }] });
    const more = await server.callText("list_isolated_store_revisions", { ...args, offset: 1 });
    expect(more.text).not.toMatch(/hidden|private|metadata|snapshotRef/);
    expect(JSON.parse(more.text)).toMatchObject({ nextOffset: null, revisions: [{ globalId: "r1", hasSnapshot: true }] });
    expect(calls).toHaveBeenCalledWith("listIsolatedStoreRevisions", { ...args, orgId: "org" }, "gate", exact);
    calls.mockResolvedValueOnce({ revisions: [{ ...revision, stage: "prod" }] });
    expect((await server.callText("list_isolated_store_revisions", args)).isError).toBe(true);
    const tools = (await server.mcp.listTools()).tools.map(tool => tool.name);
    for (const write of ["create_isolated_store_checkpoint", "attach_gate_file", "stage_portal_page"]) expect(tools).not.toContain(write);
  });

  it("creates checkpoints only on explicit confirmation and verifies the returned stage", async () => {
    const name = "create_isolated_store_checkpoint";
    const calls = spy().mockResolvedValueOnce({ data: { revision } })
      .mockResolvedValueOnce({ revision: { ...revision, storeGlobalId: "elsewhere" } });
    server = await startServer(client, { tier: "all" });
    const request = { ...args, label: "Before changes" };
    expect((await server.callText(name, request)).isError).toBe(true);
    expect(calls).not.toHaveBeenCalled();
    const receipt = await server.callText(name, { ...request, confirm: true });
    expect(JSON.parse(receipt.text)).toMatchObject({ revision: { hasSnapshot: true, globalId: "r1" } });
    expect(receipt.text).not.toMatch(/private|hidden/);
    expect(calls).toHaveBeenCalledExactlyOnceWith("createIsolatedStoreCheckpoint", {
      ...args, orgId: "org", body: { label: request.label },
    }, "gate", exact);
    expect((await server.callText(name, { ...request, confirm: true })).isError).toBe(true);
  });
});

describe("Dashboards metadata", () => {
  it("looks up Dashboards identity when no Gate token exists", async () => {
    const bridge = new FusebaseGateBridge({ dashboardsToken: "example", useEnvironment: false });
    const whoami = vi.spyOn(bridge, "whoami").mockResolvedValue({ org: { id: "org" } });
    server = await startServer(new FusebaseClient({ host: "", orgId: "org", gateBridge: bridge }), { tier: "all" });
    expect((await server.callText("fusebase_gate_whoami", { target: "dashboards" })).isError).toBe(false);
    expect(whoami).toHaveBeenCalledWith("dashboards");
  });

  it("uses dashboard IDs for relations in either direction and never expands the row mappings", async () => {
    const row = { global_id: "rel", source_dashboard_id: "a", target_dashboard_id: "b" };
    const calls = spy().mockResolvedValueOnce({ success: true, data: [row] }).mockResolvedValueOnce({ success: true, data: null })
      .mockResolvedValueOnce({ success: true, data: [row] });
    expect((await client.listRelations("a")).data).toEqual([row]);
    expect(calls).toHaveBeenCalledWith("findRelationsByDashboardIds",
      { target_dashboard_id: "a", inversive_search: true, include_rows: false }, "dashboards", exact);
    expect((await client.listRelations("empty")).data).toEqual([]);
    await expect(client.listRelations("other")).rejects.toThrow(/outside/);
    await expect(client.listRelations("a", "v")).rejects.toThrow(/dashboard-wide/);
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("paginates entity templates without adding org or scope fields", async () => {
    const row = { global_id: "t", root_entity: "client", name: "Clients", schema: {} };
    const calls = spy().mockResolvedValue({ ok: true, data: { success: true, data: [row] } });
    expect(await client.getDatabaseEntityTemplates(1, 1)).toMatchObject({ data: [row], nextPage: 2 });
    expect(calls).toHaveBeenCalledExactlyOnceWith("getTemplates", { page: 1, limit: 1 }, "dashboards", exact);
  });
});
