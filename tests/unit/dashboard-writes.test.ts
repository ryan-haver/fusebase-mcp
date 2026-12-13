import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { cellValue, checkedBatchResponse, validateRows } from "../../src/dashboard-writes.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { startServer } from "./helpers/server.js";

let server: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => { await server?.close(); server = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const exact = { applyDefaults: false };
const ids = { dashboardId: "d", viewId: "v" };
const ok = { success: true, message: "done" };
const schema = { ...ok, data: { global_id: "v", name: "View", schema: { items: [
  { key: "k", name: "Stage", source: { custom_type: "label" }, render: { labels: [{ nanoid: "x", name: "Open" }] } },
  { key: "a", name: "Amount", source: { custom_type: "number" } },
] } } };

function setup() {
  const gateBridge = new FusebaseGateBridge({ dashboardsToken: "fixture", useEnvironment: false });
  const call = vi.spyOn(gateBridge, "toolCall").mockRejectedValue(new Error("unexpected call"));
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unexpected network call"); }));
  return { call, client: new FusebaseClient({ host: "fixture.invalid", orgId: "o", gateBridge }) };
}

describe("official Dashboards mutations", () => {
  it("uses a known row ID for an empty insert and avoids a table scan", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ ok: true, data: { ...ok, data: null } });
    const row = await client.addDatabaseRow("custom", ids);
    expect(row.rowUuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(call).toHaveBeenCalledExactlyOnceWith("batchPutDashboardData", {
      ...ids, body: { rows: [{ create_new_row: true, root_index_value: row.rowUuid, values: [] }] },
    }, "dashboards", exact);
  });
  it("verify returned IDs, never confuse a cell ID with a row ID, and never retry an ambiguous insert", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ ...ok, data: [{ global_id: "cell" }] })
      .mockResolvedValueOnce({ ...ok, data: [{ root_index_value: "other" }] });
    expect((await client.addDatabaseRow("custom", ids)).rowUuid).not.toBe("cell");
    await expect(client.addDatabaseRow("custom", ids)).rejects.toThrow(/Inconsistent/);
    expect(call).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("resolves label names for batches and single cells, and keeps null cells", async () => {
    const { client, call } = setup();
    call.mockImplementation(async name => name === "getDashboardView" ? schema : { ...ok, data: [] });
    server = await startServer(client, { tier: "all" });
    const res = await server.callText("batch_put_database_data", { ...ids, rows: [
      { create_new_row: true, values: { Stage: "open", Amount: "12" } },
      { root_index_value: "r", values: [{ item_key: "a", value: null }] },
    ] });
    expect(res.isError, res.text).toBe(false);
    expect(call).toHaveBeenLastCalledWith("batchPutDashboardData", { ...ids, body: { rows: [
      { create_new_row: true, root_index_value: JSON.parse(res.text).createdRowIds[0], values: [{ item_key: "k", value: ["x"] }, { item_key: "a", value: 12 }] },
      { root_index_value: "r", values: [{ item_key: "a", value: null }] },
    ] } }, "dashboards", exact);
    await client.moveKanbanCard("d", "v", "r", "Stage", "Open");
    expect(call).toHaveBeenLastCalledWith("batchPutDashboardData", { ...ids, body: { rows: [
      { create_new_row: false, root_index_value: "r", values: [{ item_key: "k", value: ["x"] }] },
    ] } }, "dashboards", exact);
  });
  it("reports requested IDs on an ambiguous insert and does not reuse earlier column mappings", async () => {
    const { client, call } = setup();
    server = await startServer(client, { tier: "all" });
    const chosen = "bd381c54-34a9-498a-998e-9128c49d5792";
    call.mockResolvedValueOnce(schema).mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ ...schema, data: { ...schema.data, schema: { items: [] } } });
    const result = await server.callText("batch_put_database_data", { ...ids, rows: [
      { create_new_row: true, values: { Stage: "Open" }, root_index_value: chosen },
      { create_new_row: true, values: {} },
    ] });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text)).toMatchObject({
      success: false, requestedRowIds: [chosen, expect.stringMatching(/^[a-f0-9-]{36}$/)], error: "timeout",
    });
    await expect(client.updateDatabaseCell("d", "v", "r", "Stage", "Open")).rejects.toThrow(/unknown column/i);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("reports the exact requested UUID after an uncertain row insert", async () => {
    const { client, call } = setup();
    server = await startServer(client, { tier: "all" });
    const rowUuid = "b91a7ee6-1697-4464-9e08-68a898205d89";
    call.mockRejectedValueOnce(new Error("connection lost"));
    const result = await server.callText("add_database_row", { ...ids, rowUuid, entity: "custom" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(rowUuid);
    expect(call).toHaveBeenCalledExactlyOnceWith("batchPutDashboardData", {
      ...ids, body: { rows: [{ create_new_row: true, root_index_value: rowUuid, values: [] }] },
    }, "dashboards", exact);
  });

  it("requires a positive success response and leaves rejected operations on their original route", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ success: false, message: "permission denied" }).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("timed out"));
    await expect(client.deleteRow("d", "r")).rejects.toThrow(/permission denied/);
    await expect(client.deleteRelation("rel")).rejects.toThrow(/did not confirm/);
    await expect(client.batchPutDashboardData("d", "v", [{ create_new_row: true, values: [] }])).rejects.toThrow(/timed out/);
    expect(call).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("uses exact row and relation contracts, with no extra org or section_value", async () => {
    const { client, call } = setup();
    call.mockResolvedValue(ok);
    await client.deleteRow("d", "r");
    expect(call).toHaveBeenLastCalledWith("deleteDashboardRow", { dashboardId: "d", rowUuid: "r" }, "dashboards", exact);
    const row = { row_uuid: "r", sort_order: 2 };
    await client.updateDashboardRowOrder("d", "v", [row]);
    expect(call).toHaveBeenLastCalledWith("updateDashboardRowOrder", {
      dashboardId: "d", view_id: "v", section_type: "view", section_key: "view", body: { row_orders: [row] },
    }, "dashboards", exact);
    await expect(client.updateDashboardRowOrder("d", "v", [row, row])).rejects.toThrow(/unique/);
    const rows = [{ source_index: "a", target_index: "b" }];
    await client.addRelationRows("rel", rows);
    expect(call).toHaveBeenLastCalledWith("addRelationRows", { relationId: "rel", body: { rows } }, "dashboards", exact);
    await client.deleteRelation("rel");
    expect(call).toHaveBeenLastCalledWith("deleteDashboardRelation", { relationId: "rel" }, "dashboards", exact);
  });
  it("previews unlink requests and only forwards confirmation when explicitly supplied", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ impact: "one link" }).mockResolvedValueOnce(ok);
    server = await startServer(client, { tier: "all" });
    const args = { relationId: "rel", sourceRowUuid: "a", targetRowUuid: "b" };
    const preview = await server.callText("unlink_database_rows", args);
    expect(JSON.parse(preview.text)).toMatchObject({ success: false, confirmationRequired: true });
    const payload = { relationId: "rel", source_index: "a", target_index: "b" };
    expect(call).toHaveBeenLastCalledWith("deleteRelationRows", payload, "dashboards", exact);
    const done = await server.callText("unlink_database_rows", { ...args, confirm: true });
    expect(JSON.parse(done.text).success).toBe(true);
    expect(call).toHaveBeenLastCalledWith("deleteRelationRows", { ...payload, confirm: true }, "dashboards", exact);
    await expect(client.deleteRelationRows("rel", { confirm: true })).rejects.toThrow(/unlinkAll/);
    expect(call).toHaveBeenCalledTimes(2);
  });
  it("checks the dashboard on the named relation before token-only deletion", async () => {
    const { client, call } = setup();
    server = await startServer(client, { tier: "all" });
    const info = { ...ok, data: { global_id: "rel", source_dashboard_id: "a", target_dashboard_id: "b" } };
    call.mockResolvedValueOnce(info).mockResolvedValueOnce(info).mockResolvedValueOnce(ok);
    const bad = await server.callText("delete_relation", { relationId: "rel", dashboardId: "c" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("No delete");
    expect(call).toHaveBeenCalledExactlyOnceWith("getDashboardRelationById", { relationId: "rel", include_rows: false }, "dashboards", exact);
    const good = await server.callText("delete_relation", { relationId: "rel", dashboardId: "b" });
    expect(good.isError).toBe(false);
    expect(call).toHaveBeenLastCalledWith("deleteDashboardRelation", { relationId: "rel" }, "dashboards", exact);
  });

  it("checks the web relation ID, blocks stale relations and accepts an empty 204 receipt", async () => {
    const info = { global_id: "rel", source_dashboard_id: "a", target_dashboard_id: "b" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { ...info, global_id: "wrong" } }))
      .mockResolvedValueOnce(Response.json({ data: { ...info, deleted_at: "earlier" } }))
      .mockResolvedValueOnce(Response.json({ data: info })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const client = new FusebaseClient({ host: "relations.invalid", cookie: "web", orgId: "o" });
    await expect(client.deleteRelation("rel", "a")).rejects.toThrow(/relation ID/);
    await expect(client.deleteRelation("rel", "a")).rejects.toThrow(/not active/);
    await expect(client.deleteRelation("rel", "a")).resolves.toMatchObject({ success: true });
    expect(fetch.mock.calls.map(([, opts]) => opts.method ?? "GET")).toEqual(["GET", "GET", "GET", "DELETE"]);
  });

  it("creates a projection, returning its ID even if representation setup fails", async () => {
    const { client, call } = setup();
    server = await startServer(client, { tier: "all" });
    call.mockResolvedValueOnce({ ...ok, data: { dashboard_id: "d", global_id: "v", name: "Cards" } })
      .mockRejectedValueOnce(new Error("representation unavailable"));
    const result = await server.callText("create_view", { dashboardId: "d", name: "Cards", representationType: "kanban" });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text)).toMatchObject({ created: true, configured: false, ...ids });
    expect(call).toHaveBeenNthCalledWith(1, "createViewIntent", { dashboardId: "d", body: { name: "Cards", column_keys: [] } }, "dashboards", exact);
    expect(call).toHaveBeenNthCalledWith(2, "assignRepresentationToView", { ...ids, representationTemplateId: "kanban", body: { is_default: true } }, "dashboards", exact);
  });
});

it("rejects empty and duplicate rows, unknown responses, and ambiguous label names", () => {
  const valid = { root_index_value: "r", values: [{ item_key: "key", value: 1 }] };
  expect(() => validateRows([valid, valid])).toThrow(/duplicate/);
  expect(() => validateRows([{ root_index_value: "row", values: [] }])).toThrow(/at least one value/);
  expect(() => validateRows([{ root_index_value: "row", values: [{ item_key: "k", value: undefined }] }])).toThrow(/missing/);
  for (const invalid of [{}, null, "ok", { success: false }, { data: [false] }]) expect(() => checkedBatchResponse(invalid)).toThrow();
  const labels = [{ nanoid: "a", name: "New" }, { nanoid: "b", name: "NEW" }];
  expect(() => cellValue({ type: "label", name: "Status", labels }, "new")).toThrow(/Ambiguous/);
  expect(cellValue({ type: "label", name: "Status", labels }, "a")).toEqual(["a"]);
});
