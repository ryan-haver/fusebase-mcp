import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { startServer } from "./helpers/server.js";

const exact = { applyDefaults: false };
const view = { global_id: "v", name: "Table", default_view: true };
const dashboard = { global_id: "dash", root_entity: "custom", name: "Table", views: [view], alias: "orders" };
const database = { global_id: "db", title: "Billing", dashboards: [dashboard] };
const ok = (data: unknown, extra = {}) => ({ ok: true, data: { success: true, message: "", data, ...extra } });

let session: Awaited<ReturnType<typeof startServer>> | undefined;
function setup() {
  const gateBridge = new FusebaseGateBridge({ dashboardsToken: "test", useEnvironment: false });
  const call = vi.spyOn(gateBridge, "toolCall").mockRejectedValue(new Error("Unexpected Dashboards operation"));
  const client = new FusebaseClient({ host: "unit.invalid", orgId: "o", gateBridge, autoRefresh: false });
  return { client, call };
}

afterEach(async () => {
  await session?.close();
  session = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("custom dashboard row IDs", () => {
  const row = { dashboard_id: "d", row_uuid: "r1", created_at: "yesterday" };
  it("reads just IDs and pages with the requested offset in Dashboards", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce(ok([row])).mockResolvedValueOnce(ok([]));
    session = await startServer(client, { tier: "all", readOnly: true });
    const result = await session.mcp.callTool({ name: "list_database_row_ids", arguments: { dashboardId: "d", offset: 2, limit: 1 } });
    expect(result.structuredContent).toEqual({ dashboardId: "d", rowIds: ["r1"], offset: 2, limit: 1, nextOffset: 3 });
    expect(call).toHaveBeenCalledExactlyOnceWith("listDashboardRows", { dashboardId: "d", start_from: 2, limit: 1 }, "dashboards", exact);
    expect(await client.listDatabaseRowIds("d", 3, 1)).toMatchObject({ rowIds: [], nextOffset: null });
  });
  it("uses the documented web endpoint for a session and checks dashboard and row identity", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ success: true, data: [row] }))
      .mockResolvedValueOnce(Response.json({ success: true, data: [{ ...row, dashboard_id: "other" }] }))
      .mockResolvedValueOnce(Response.json({ success: true, data: [row, row] }));
    vi.stubGlobal("fetch", fetch);
    const client = new FusebaseClient({ host: "unit.invalid", orgId: "o", cookie: "fixture", autoRefresh: false });
    expect(await client.listDatabaseRowIds("d", 0, 2)).toMatchObject({ rowIds: ["r1"], nextOffset: null });
    expect(String(fetch.mock.calls[0][0])).toContain("/dashboards/d/rows?start_from=0&limit=2");
    await expect(client.listDatabaseRowIds("d", 0, 2)).rejects.toThrow(/inconsistent/);
    await expect(client.listDatabaseRowIds("d", 0, 2)).rejects.toThrow(/inconsistent/);
  });
});

describe("token-only dashboard routes", () => {
  it("discovers compact dashboards even when a token cannot see their parent databases", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce(ok([dashboard], { page: 1, total: 2, next_page: 2 }));
    session = await startServer(client, { tier: "all" });
    const result = await session.mcp.callTool({ name: "list_dashboards", arguments: { limit: 1 } });
    expect(call).toHaveBeenCalledExactlyOnceWith("getDashboards",
      { scope_id: "o", scope_type: "org", compact: true, page: 1, limit: 1 }, "dashboards", exact);
    expect(result.structuredContent).toMatchObject({ nextPage: 2, total: 2, dashboards: [
      { dashboardId: "dash", databaseId: null, views: [{ viewId: "v", isDefault: true }] },
    ] });
  });

  it("uses SDK catalog routes for web sessions, including standalone tables and multi-page databases", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: true, data: [{ ...dashboard, views: [view] }], total: 1 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: [dashboard] }))
      .mockResolvedValueOnce(Response.json({ success: true, data: [{ ...database, global_id: "other" }], next_page: 2 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: [database], total: 2, page: 2 }));
    vi.stubGlobal("fetch", fetch);
    const client = new FusebaseClient({ host: "catalog.invalid", cookie: "web", orgId: "o" });
    expect(await client.listDashboards(1, 10, "db")).toMatchObject({ dashboards: [{ dashboardId: "dash", databaseId: "db" }] });
    expect(await client.listDatabases()).toEqual([{ entity: "custom", dashboardId: "dash", viewId: "v", title: "Table" }]);
    expect((await client.listAllDatabases()).data.map(d => d.global_id)).toEqual(["other", "db"]);
    const urls = fetch.mock.calls.map(([url]) => new URL(url));
    expect(urls.map(u => u.pathname.split("/").at(-1))).toEqual(["dashboards", "dashboards", "databases", "databases"]);
    expect(urls.map(u => u.searchParams.get("page"))).toEqual(["1", "1", "1", "2"]);
    expect(urls[0].searchParams.get("compact")).toBe("true");
    expect(urls[1].searchParams.has("compact")).toBe(false);
    expect(urls[2].searchParams.get("include_expanded")).toBe("true");
  });

  it("retries only an expired catalog read, once, on the same page", async () => {
    const client = new FusebaseClient({ host: "catalog-retry.invalid", cookie: "web", orgId: "o" });
    const timeout = new DOMException("slow", "TimeoutError");
    const fetch = vi.fn().mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(Response.json({ success: true, data: [dashboard] }))
      .mockRejectedValueOnce(new DOMException("cancelled", "AbortError"))
      .mockRejectedValue(timeout);
    vi.stubGlobal("fetch", fetch);
    await expect(client.listDatabases()).resolves.toMatchObject([{ dashboardId: "dash" }]);
    expect(fetch.mock.calls[1][0]).toBe(fetch.mock.calls[0][0]);
    await expect(client.listDatabases()).rejects.toThrow("cancelled");
    expect(fetch).toHaveBeenCalledTimes(3);
    await expect(client.listDatabases()).rejects.toThrow("slow");
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("rejects organization mismatches, unexpected database IDs and incomplete compact listings", async () => {
    const { client, call } = setup();
    await expect(client.listDatabases("other")).rejects.toThrow(/organization ID/);
    await expect(client.getDatabaseEntity("custom", {}, "other")).rejects.toThrow(/organization ID/);
    await expect(client.addDatabaseRow("custom", { orgId: "other" })).rejects.toThrow(/organization ID/);
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValueOnce(ok([{ ...dashboard, database_id: "wrong" }]))
      .mockResolvedValueOnce(ok([dashboard], { total: 3, page: 1 }));
    await expect(client.listDashboards(1, 10, "db")).rejects.toThrow(/outside/);
    await expect(client.listDashboards(1, 10)).rejects.toThrow(/Incomplete/);
  });

  it("follows full expanded pages without metadata and rejects repeated sets", async () => {
    const { client, call } = setup();
    const dbs = Array.from({ length: 50 }, (_, i) => ({ ...database, global_id: String(i) }));
    call.mockResolvedValueOnce(ok(dbs)).mockResolvedValueOnce(ok(dbs));
    await expect(client.listAllDatabases()).rejects.toThrow(/duplicate id/i);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("walks complete catalogs, honors the default view, and unwraps bare service data", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce(ok([dashboard], { next_page: 2, total: 2 }))
      .mockResolvedValueOnce({ success: true, data: [{ ...dashboard, global_id: "standalone", views: [
        { ...view, global_id: "other", default_view: false }, view,
      ] }], total: 2, next_page: null });
    const result = await client.listDatabases();
    expect(result).toMatchObject([{ dashboardId: "dash", viewId: "v" }, { dashboardId: "standalone", viewId: "v" }]);
    expect(call).toHaveBeenNthCalledWith(2, "getDashboards", expect.objectContaining({ page: 2 }), "dashboards", exact);
  });

  it("walks expanded database pages before alias matching and uses the real alias", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce(ok([{ global_id: "first", title: "First", dashboards: [] }], { next_page: 2 }))
      .mockResolvedValueOnce(ok([database], { total: 2, next_page: null }));
    expect(await client.resolveDatabaseAlias("orders")).toMatchObject({ found: true, dashboardId: "dash", viewId: "v" });
    expect(call).toHaveBeenLastCalledWith("getAllDatabases", expect.objectContaining({ include_expanded: true, page: 2 }), "dashboards", exact);
  });

  it.each([
    { failure: "pagination", result: ok([dashboard], { next_page: 1 }) },
    { failure: "Incomplete", result: ok([dashboard], { total: 2, next_page: null }) },
    { failure: "different page", result: ok([dashboard], { page: 3 }) },
    { failure: "invalid", result: ok([{ name: "no id" }]) },
    { failure: "denied", result: { ok: true, data: { success: false, message: "denied" } } },
  ])("does not present a partial/failed catalog as empty ($failure)", async ({ failure, result }) => {
    const { client, call } = setup();
    call.mockResolvedValueOnce(result);
    await expect(client.listDatabases()).rejects.toThrow(failure);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("checks database, dashboard and view identity and sends the exact operation keys", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce(ok(database)).mockResolvedValueOnce(ok(dashboard)).mockResolvedValueOnce(ok(view));
    expect((await client.getDatabaseDetail("db")).data.title).toBe("Billing");
    expect(call).toHaveBeenCalledWith("getDatabaseById", { id: "db" }, "dashboards", exact);
    expect((await client.getDashboardDetail("dash")).data.name).toBe("Table");
    expect(call).toHaveBeenCalledWith("getDashboard", { dashboardId: "dash" }, "dashboards", exact);
    await expect(client.getViewSchema("dash", "wrong")).rejects.toThrow();
    call.mockResolvedValueOnce(ok(database));
    await expect(client.getDatabaseDetail("other")).rejects.toThrow(/different id/);
  });

  it.each([
    { data: [{ cost: 12 }], message: "root_index_value" },
    { data: [{ root_index_value: {} }], message: "root_index_value" },
    { data: [{ root_index_value: 4 }, { root_index_value: "4" }], message: "duplicate row" },
    { data: [{ root_index_value: "5" }], message: "rowIds" },
    { data: [{ root_index_value: "4", excluded: 10 }], message: "columnKeys" },
  ])("checks requested rows and columns before returning any data ($message)", async ({ data, message }) => {
    const { client, call } = setup();
    const result = { meta: { total: 2, page: 1, limit: 10, total_pages: 1 }, data };
    call.mockResolvedValue(result);
    const web = new FusebaseClient({ host: "selected.invalid", cookie: "web", orgId: "o" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(result)));
    const options = { rowIds: ["4"], columnKeys: ["cost"] };
    await expect(client.getDatabaseRows("dash", "v", options)).rejects.toThrow(message);
    await expect(web.getDatabaseData("dash", "v", options)).rejects.toThrow(message);
    expect(call).toHaveBeenCalledOnce();
  });

  it("normalizes the empty-match sentinel and pages bypass results without trusting the zero counters", async () => {
    const { client, call } = setup();
    const meta = { page: 0, total: 0, total_pages: 0, limit: 1 };
    const data = [{ root_index_value: "a", cost: 12 }, { root_index_value: "b", cost: 7 }];
    call.mockResolvedValueOnce({ meta, data: [] }).mockResolvedValue({ meta, data });
    const request = { resolveNames: false, rowIds: ["a", "b"], columnKeys: ["cost"], limit: 1 };
    const empty = await client.getDatabaseRows("dash", "view", request);
    expect(empty).toMatchObject({ rows: [], nextPage: null, meta: { page: 1, total: 0, total_pages: 0 } });
    const fresh = { ...request, cacheStrategy: "bypass" as const };
    const first = await client.getDatabaseRows("dash", "view", fresh);
    expect(first).toMatchObject({ rows: [{ rowUuid: "a" }], nextPage: 2,
      meta: { page: 1, limit: 1, total: 2, total_pages: 2, paginationSource: "returned_rows" } });
    const last = await client.getDatabaseRows("dash", "view", { ...fresh, page: 2 });
    expect(last).toMatchObject({ rows: [{ rowUuid: "b" }], nextPage: null, meta: { page: 2 } });
    await expect(client.getDatabaseRows("dash", "view", { ...fresh, rowIds: ["a"] })).rejects.toThrow(/rowIds/);
    await expect(client.getDatabaseRows("dash", "view", request)).rejects.toThrow(/inconsistent pagination/);
    call.mockResolvedValueOnce({ meta: { ...meta, total: 2 }, data });
    await expect(client.getDatabaseRows("dash", "view", fresh)).rejects.toThrow(/inconsistent pagination/);
    // Check both limits, including servers that return zero for an unknown limit.
    for (const [limit, requested] of [[1, 1], [1, 2], [0, 1], [2, 1]]) {
      call.mockResolvedValueOnce({ meta: { page: 1, total: 2, total_pages: 2, limit }, data });
      await expect(client.getDatabaseRows("dash", "view", { ...request, limit: requested })).rejects.toThrow(/more rows/);
    }
  });

  it("keeps zero IDs and values when a system dashboard returns numeric IDs", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ meta: { total: 1, page: 1, limit: 10, total_pages: 1 }, data: [{ root_index_value: 0, cost: 0 }] });
    const result = await client.getDatabaseRows("dash", "v", { rowIds: ["0"], resolveNames: false });
    expect(result.rows).toEqual([{ rowUuid: "0", cells: { cost: 0 } }]);
  });

  it("returns stable cell keys for sparse records and colliding column names", async () => {
    const { client, call } = setup();
    const meta = { total: 2, page: 1, limit: 10, total_pages: 1 };
    call.mockResolvedValueOnce({ ok: true, data: { meta, data: [
      { root_index_value: "a", k1: "first", k2: "second" }, { root_index_value: "b", k3: true },
    ] } }).mockResolvedValueOnce(ok({ ...view, schema: { items: [
      { key: "k1", name: "Total" }, { key: "k2", name: "Total" }, { key: "k3", name: "Paid" },
    ] } }));
    const res = await client.getDatabaseRows("dash", "v", { page: 1, limit: 10, cacheStrategy: "bypass" });
    expect(call).toHaveBeenCalledWith("getDashboardViewData", {
      dashboardId: "dash", viewId: "v", exclude_async_items: true, page: 1, limit: 10, cacheStrategy: "bypass",
    }, "dashboards", exact);
    expect(call).toHaveBeenLastCalledWith("getDashboardView", { dashboardId: "dash", viewId: "v" }, "dashboards", exact);
    expect(res.columnKeys).toEqual(["k1", "k2", "k3"]);
    expect(res.rows[0].namedCells).toEqual({ k1: "first", k2: "second" });
    expect(res.rows[1].namedCells).toEqual({ Paid: true });
    expect(res.meta).toEqual(meta);
  });
});

describe("database write validation", () => {
  it("rejects ambiguous and missing names, accepts exact keys and surfaces failed cell writes", async () => {
    const { client, call } = setup();
    call.mockResolvedValue(ok({ ...view, schema: { items: [{ key: "a", name: "Cost" }, { key: "b", name: "cost" }] } }));
    const batch = vi.spyOn(client, "batchPutDashboardData").mockResolvedValue({ success: false, message: "not saved" });
    await expect(client.updateDatabaseCell("d", "v", "row", "COST", 12)).rejects.toThrow(/ambiguous/i);
    await expect(client.updateDatabaseCell("d", "v", "row", "other", 12)).rejects.toThrow(/unknown column/i);
    expect(batch).not.toHaveBeenCalled();
    await expect(client.updateDatabaseCell("d", "v", "row", "b", 12)).rejects.toThrow(/not saved/);
    expect(batch).toHaveBeenCalledOnce();
  });

  it("checks every row before dispatching any batch", async () => {
    const { client, call } = setup();
    call.mockResolvedValue(ok({ ...view, schema: { items: [{ key: "k", name: "Cost" }] } }));
    const batch = vi.spyOn(client, "batchPutDashboardData").mockResolvedValue({ success: true });
    session = await startServer(client, { tier: "all" });
    const valid = { create_new_row: true, values: { Cost: 1 } };
    for (const bad of [
      { values: { Cost: 2 } }, { create_new_row: true, values: { Cost: 1, k: 2 } }, { create_new_row: true, values: { Missing: 1 } },
    ]) {
      const result = await session.callText("batch_put_database_data", { dashboardId: "d", viewId: "v", rows: [valid, bad] });
      expect(result.isError).toBe(true);
    }
    expect(batch).not.toHaveBeenCalled();
    const result = await session.callText("batch_put_database_data", { dashboardId: "d", viewId: "v", rows: [valid] });
    const { createdRowIds } = JSON.parse(result.text);
    expect(createdRowIds).toEqual([expect.stringMatching(/^[a-f0-9-]{36}$/)]);
    expect(batch).toHaveBeenCalledExactlyOnceWith("d", "v", [{ create_new_row: true, root_index_value: createdRowIds[0], values: [{ item_key: "k", value: 1 }] }]);
  });
});
