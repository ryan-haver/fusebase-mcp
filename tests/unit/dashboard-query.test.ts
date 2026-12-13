import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { cellValue } from "../../src/dashboard-writes.js";
import { startServer } from "./helpers/server.js";

const ids = { dashboardId: "d", viewId: "v" };
const data = {
  data: [{ root_index_value: "r1", cost: 0 }],
  meta: { total: 2, page: 1, limit: 1, total_pages: 2 },
};
const saved = {
  required: { filters: { logic: "AND", conditions: [{ key: "scope", operator: "is", value: "x" }] } },
  optional: { sort: { by: "name", order: "ASC" } },
};
const view = {
  name: "Budget", global_id: "v", dashboard_id: "d", filters: saved,
  schema: { items: [{ key: "name", name: "Title", hidden: true }, { key: "cost", name: "Amount", metadata: { custom: "keep" } }] },
};
const temporary = {
  columnKeys: ["name", "cost"], page: 1, limit: 1, cacheStrategy: "reset",
  filters: { conditions: [{ key: "cost", operator: "greater_than_or_equal", value: 0 }] },
  sort: { by: "cost", order: "DESC" },
};
const filters = { logic: "AND", conditions: temporary.filters.conditions };
let session: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
  vi.unstubAllGlobals();
});

async function token() {
  const gateBridge = new FusebaseGateBridge({ dashboardsToken: "synthetic", useEnvironment: false });
  const call = vi.spyOn(gateBridge, "toolCall").mockRejectedValue(new Error("Unexpected operation"));
  const client = new FusebaseClient({ host: "query.invalid", orgId: "org", gateBridge });
  session = await startServer(client, { tier: "all" });
  return { call, run: session.callText };
}

async function web(failFilter = false) {
  const calls: Array<{ url: URL; body?: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const url = new URL(path);
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname.endsWith("/data")) return Response.json(data);
    if (init.method === "PUT") return Response.json({ success: !(failFilter && url.pathname.endsWith("/filters")) });
    return Response.json({ success: true, data: view });
  }));
  session = await startServer(new FusebaseClient({ host: "view-query.invalid", orgId: "o", cookie: "web" }), { tier: "all" });
  return { calls, run: session.callText };
}

describe("targeted row reads", () => {
  it("sends the official token column keys and a JSON filter without a view mutation", async () => {
    const { call, run } = await token();
    call.mockResolvedValueOnce(data);
    const result = await run("get_database_rows", { ...ids, ...temporary, resolveNames: false });
    expect(result.isError, result.text).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ rows: [{ rowUuid: "r1", cells: { cost: 0 } }], nextPage: 2 });
    expect(call).toHaveBeenCalledExactlyOnceWith("getDashboardViewData", {
      ...ids, exclude_async_items: true, page: 1, limit: 1, cacheStrategy: "reset",
      item_keys: ["name", "cost"],
      filters: JSON.stringify(filters), sort: JSON.stringify(temporary.sort),
    }, "dashboards", { applyDefaults: false });
  });

  it("uses repeated keys on the web route and preserves zero and false", async () => {
    const { calls, run } = await web();
    const conditions = [...filters.conditions, { key: "paid", operator: "is", value: false }];
    const result = await run("get_database_data", { ...ids, ...temporary, filters: { logic: "OR", conditions } });
    expect(result.isError, result.text).toBe(false);
    const { searchParams } = calls[0].url;
    expect(searchParams.getAll("item_keys")).toEqual(["name", "cost"]);
    expect(searchParams.has("root_index_values")).toBe(false);
    expect(JSON.parse(searchParams.get("filters")!)).toEqual({ logic: "OR", conditions });
    expect(JSON.parse(searchParams.get("sort")!)).toEqual(temporary.sort);
    expect(calls).toHaveLength(1);
  });

  it("encodes row IDs once on the web and as a one-element array on the gateway", async () => {
    const args = { ...ids, rowIds: ["r1", "r2"], columnKeys: ["name", "cost"] };
    const { calls, run } = await web();
    expect((await run("get_database_data", args)).isError).toBe(false);
    expect(calls[0].url.searchParams.getAll("root_index_values")).toEqual(["r1,r2"]);
    expect(calls[0].url.searchParams.getAll("item_keys")).toEqual(["name", "cost"]);
    await session?.close();
    const gateway = await token();
    gateway.call.mockResolvedValueOnce(data);
    expect((await gateway.run("get_database_data", args)).isError).toBe(false);
    expect(gateway.call).toHaveBeenCalledExactlyOnceWith("getDashboardViewData", {
      ...ids, exclude_async_items: true, root_index_values: ["r1,r2"], item_keys: ["name", "cost"],
    }, "dashboards", { applyDefaults: false });
  });

  it("rejects empty selectors, duplicate IDs and invalid filters before a remote read", async () => {
    const { call, run } = await token();
    for (const arg of [
      { rowIds: ["r1,r2"] }, { rowIds: ["r1"], filters },
      { cacheStrategy: "bypass", sort: temporary.sort }, { cacheStrategy: "bypass", filters },
      { rowIds: [] }, { columnKeys: ["name", "name"] }, { rowIds: [" "] },
      ...[{ operator: "eq", value: 5 }, { operator: "is" }, { operator: "empty", value: 0 },
        { operator: "has_any_of", value: "x" }, { op: "is", value: true }]
        .map(condition => ({ filters: { conditions: [{ key: "cost", ...condition }] } })),
    ]) {
      expect((await run("get_database_rows", { ...ids, ...arg })).isError).toBe(true);
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("refuses another page when the requested page does not match", async () => {
    const { call, run } = await token();
    call.mockResolvedValueOnce(data);
    const result = await run("get_database_rows", { ...ids, page: 2, resolveNames: false });
    expect(result.text).toMatch(/different data page/);
  });
});

describe("persistent view settings", () => {
  it("resolves filter names, translates operators and preserves the saved sort without touching required filters", async () => {
    const { call, run } = await token();
    call.mockResolvedValueOnce({ success: true, data: view }).mockResolvedValueOnce({ success: true });
    const result = await run("update_view", { ...ids, filterLogic: "OR", filters: [
      { column: "Amount", op: "gte", value: 0 }, { column: "name", op: "empty" },
    ] });
    expect(result.isError, result.text).toBe(false);
    expect(call).toHaveBeenLastCalledWith("updateDashboardViewFilters", {
      ...ids, body: { filters: { optional: {
        sort: saved.optional.sort,
        filters: { logic: "OR", conditions: [...filters.conditions, { key: "name", operator: "empty" }] },
      } } },
    }, "dashboards", { applyDefaults: false });
  });

  it("validates all fields before any write and uses the separate web endpoint", async () => {
    const { calls, run } = await web();
    const updates = { ...ids, name: "Quarter", hidden_columns: ["Amount"], sorts: [{ column: "Title", direction: "desc" }] };
    const bad = await run("update_view", { ...updates, filters: [{ column: "absent", op: "is", value: 1 }] });
    expect(bad.text).toMatch(/Unknown column/);
    expect(calls.filter(call => call.body)).toHaveLength(0);
    const result = await run("update_view", updates);
    expect(result.isError, result.text).toBe(false);
    const writes = calls.filter(call => call.body);
    expect(writes).toHaveLength(2);
    expect(writes[0].body).toEqual({ name: "Quarter", schema: { items: [
      { ...view.schema.items[0], hidden: false }, { ...view.schema.items[1], hidden: true },
    ] } });
    expect(writes[1].url.pathname).toMatch(/views\/v\/filters$/);
    expect(writes[1].body).toEqual({ filters: { optional: { sort: { by: "name", order: "DESC" } } } });
  });

  it("reports partial success on a rejected second request", async () => {
    const { calls, run } = await web(true);
    const result = await run("update_view", { ...ids, name: "Quarter", filters: [] });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/settings saved.*unconfirmed/);
    expect(calls.filter(call => call.body)).toHaveLength(2);
  });

  it("rejects unsupported combinations, duplicate selections and stale schema guards", async () => {
    const { calls, run } = await web();
    for (const arg of [
      { hidden_columns: ["cost", "Amount"] }, { filterLogic: "AND" },
      { name: "New", expectedSchemaHash: "0".repeat(64) },
      { sorts: [1, 2].map(() => ({ column: "cost", direction: "asc" })) },
    ]) expect((await run("update_view", { ...ids, ...arg })).isError).toBe(true);
    expect(calls.filter(call => call.body)).toHaveLength(0);
  });

  it("does not direct web-only requests to token routes", async () => {
    const { call, run } = await token();
    expect((await run("update_view", { ...ids, hidden_columns: [] })).text).toMatch(/web session/);
    expect(call).not.toHaveBeenCalled();
  });

  it("rejects changes to read-only and computed relation columns", () => {
    const readonly = { name: "Amount", type: "number", readonly: true };
    expect(() => cellValue(readonly, 1)).toThrow(/read-only/);
    expect(() => cellValue({ type: "lookup", name: "Source" }, 1)).toThrow(/link_database_rows/);
  });
});
