/**
 * Arguments that tools used to accept silently and ignore, found by the write-verification
 * suite: duplicate_database title, create_view display mode, search_tasks query, the swarm
 * transition's audit comment and handover, and list_folders subfolders.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { fakeClient, startServer } from "./helpers/server.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  vi.unstubAllGlobals();
});

async function server(overrides: Record<string, unknown>) {
  const s = await startServer(fakeClient(overrides), { tier: "all" });
  close = s.close;
  return s;
}

describe("duplicate_database", () => {
  it("renames the copy to the requested title", async () => {
    const updateDatabase = vi.fn(async () => ({ success: true }));
    const s = await server({ duplicateDatabase: async () => ({ data: { global_id: "copy-1" } }), updateDatabase });
    const { isError, text } = await s.callText("duplicate_database", { sourceDbId: "src", title: "My Copy" });
    expect(isError).toBe(false);
    expect(updateDatabase).toHaveBeenCalledWith("copy-1", { title: "My Copy" });
    expect(JSON.parse(text)).toMatchObject({ databaseId: "copy-1", title: "My Copy" });
  });
});

describe("create_view", () => {
  it("sets the display mode when one is given", async () => {
    const setViewRepresentation = vi.fn(async () => ({ success: true }));
    const s = await server({ createView: async () => ({ data: { global_id: "v1" } }), setViewRepresentation });
    await s.callText("create_view", { dashboardId: "d1", name: "Board", representationType: "kanban" });
    expect(setViewRepresentation).toHaveBeenCalledWith("d1", "v1", "kanban");
  });

  it("groups a kanban view by the given column", async () => {
    const setViewGrouping = vi.fn(async () => ({ success: true }));
    const s = await server({ createView: async () => ({ data: { global_id: "v2" } }), setViewGrouping });
    await s.callText("create_view", { dashboardId: "d1", representationType: "kanban", groupByColumnKey: "col1" });
    expect(setViewGrouping).toHaveBeenCalledWith("d1", "v2", "col1", "kanban");
  });

  it("leaves a plain table view alone", async () => {
    const setViewRepresentation = vi.fn();
    const s = await server({ createView: async () => ({ data: { global_id: "v3" } }), setViewRepresentation });
    await s.callText("create_view", { dashboardId: "d1" });
    expect(setViewRepresentation).not.toHaveBeenCalled();
  });
});

describe("search_tasks query", () => {
  it("matches task titles across pages, then applies offset and limit", async () => {
    const all = Array.from({ length: 150 }, (_, i) => ({ globalId: `t${i}`, title: i % 50 === 0 ? `Deploy step ${i}` : `Other ${i}` }));
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const { offset, limit } = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ offset, limit: Math.min(offset + limit, all.length), total: all.length, tasks: all.slice(offset, offset + limit) }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const client = new FusebaseClient({ host: "search-unit.invalid", orgId: "o", cookie: "eversessionid=s", autoRefresh: false });
    const res = await client.searchTasks("ws", { query: "deploy", limit: 2 });
    expect(res.total).toBe(3);
    expect(res.tasks.map((t) => t.globalId)).toEqual(["t0", "t50"]);
  });
});

describe("fusebase_swarm_task_transition", () => {
  const base = { dashboardId: "d", viewId: "v", rowId: "r1", groupByColumnKey: "status", newStatus: "Review", comment: "Tests pass" };

  const getViewSchema = async () => ({ columns: [
    { key: "status", name: "Status", type: "label", labels: [{ name: "Review", nanoid: "s" }] },
    { key: "role", name: "Role", type: "label", labels: [{ name: "agent-qa", nanoid: "q" }] },
    { key: "audit", name: "Audit Log", type: "string" },
  ] });
  const full = { ...base, nextRole: "agent-qa", auditColumnKey: "audit", roleColumnKey: "role", profile: "agent-dev" };
  const name = "fusebase_swarm_task_transition";
  it("fetches the exact row and submits status, role and audit as one batch", async () => {
    const previous = "[earlier] agent-pm → In Progress: started";
    const batchPutDashboardData = vi.fn().mockResolvedValue({ success: true });
    const getDatabaseRows = vi.fn().mockResolvedValue({ rows: [{ rowUuid: "r1", cells: { audit: previous } }] });
    const s = await server({ getViewSchema, getDatabaseRows, batchPutDashboardData });
    const result = await s.callText(name, full);
    expect(result.isError, result.text).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ auditStored: true, handoverStored: true });
    expect(getDatabaseRows).toHaveBeenCalledExactlyOnceWith("d", "v", {
      rowIds: ["r1"], columnKeys: ["audit"], resolveNames: false, cacheStrategy: "bypass",
    });
    expect(batchPutDashboardData).toHaveBeenCalledExactlyOnceWith("d", "v", [{
      create_new_row: false, root_index_value: "r1", values: [
        { item_key: "status", value: ["s"] }, { item_key: "role", value: ["q"] },
        { item_key: "audit", value: expect.stringMatching(/^\[earlier\] agent-pm → In Progress: started\n\[.+\] agent-dev → Review: Tests pass \(handed over to agent-qa\)$/) },
      ],
    }]);
  });

  it("attributes the audit to the active profile even when the request has no override", async () => {
    const s = await server({ activeProfile: "agent-pm", getViewSchema, batchPutDashboardData: async () => ({ success: true }) });
    const { text } = await s.callText(name, base);
    expect(JSON.parse(text)).toMatchObject({ auditStored: false, handoverStored: false, audit: { actingProfile: "agent-pm" } });
    expect(JSON.parse(text).note).toMatch(/not stored/);
  });

  it("prevents partial changes when role, status, audit data or selection are invalid", async () => {
    const batchPutDashboardData = vi.fn();
    const getDatabaseRows = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ rowUuid: "other", cells: {} }] })
      .mockResolvedValueOnce({ rows: [{ rowUuid: "r1", cells: { audit: { nested: "data" } } }] });
    const s = await server({ getViewSchema, getDatabaseRows, batchPutDashboardData });
    for (const args of [
      { ...base, nextRole: "agent-qa" }, { ...full, newStatus: "No such status" }, { ...full, nextRole: "unknown" },
      { ...full, roleColumnKey: "status" }, { ...full, auditColumnKey: "absent" }, full, full, full,
    ]) expect((await s.callText(name, args)).isError).toBe(true);
    expect(getDatabaseRows).toHaveBeenCalledTimes(3);
    expect(batchPutDashboardData).not.toHaveBeenCalled();
  });

  it("serializes concurrent transitions on the same row to preserve both entries", async () => {
    let audit = "";
    const s = await server({
      getViewSchema,
      getDatabaseRows: async () => ({ rows: [{ rowUuid: "r1", cells: { audit } }] }),
      batchPutDashboardData: async (_d: string, _v: string, [row]: { values: { value: string }[] }[]) => {
        await new Promise(resolve => setTimeout(resolve, 8));
        audit = row.values[2].value;
        return { success: true };
      },
    });
    const results = await Promise.all(["first", "second"].map(comment => s.callText(name, { ...full, comment })));
    expect(results.map(r => r.isError)).toEqual([false, false]);
    expect(audit.split("\n")).toHaveLength(2);
    expect(audit).toContain("first");
    expect(audit).toContain("second");
  });
});

describe("list_folders", () => {
  it("returns nested subfolders", async () => {
    const folder = (id: string, name: string, children: unknown[] = []) =>
      ({ type: "folder", id: `notesFolder#${id}`, parentId: "", hasChildren: children.length > 0, name, icon: "", children });
    const s = await server({ listFolders: async () => [folder("default", "Unsorted", [folder("sub1", "Portal pages", [folder("sub2", "Deep")])])] });
    const { text } = await s.callText("list_folders", { workspaceId: "ws" });
    const [root] = JSON.parse(text);
    expect(root.children[0]).toMatchObject({ id: "sub1", name: "Portal pages" });
    expect(root.children[0].children[0]).toMatchObject({ id: "sub2", name: "Deep" });
  });
});

describe("add_database_row without values (COR-28)", () => {
  it("supplies the new row ID for an empty web insert without reading the whole table", async () => {
    const request = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ success: true, message: "Successfully updated 0 dashboard value(s)" }));
    vi.stubGlobal("fetch", request);
    const client = new FusebaseClient({ host: "addrow-unit.invalid", orgId: "o", cookie: "eversessionid=s", autoRefresh: false });
    const res = await client.addDatabaseRow("custom", { dashboardId: "d", viewId: "v" });
    expect(res.rowUuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(request).toHaveBeenCalledOnce();
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
      rows: [{ create_new_row: true, root_index_value: res.rowUuid, values: [] }],
    });
  });
});

describe("publish_page_to_portal (COR-29)", () => {
  it("sends the camelCase isPortalShare field the upsert endpoint accepts", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ globalId: "p1" }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const client = new FusebaseClient({ host: "portal-unit.invalid", orgId: "o", cookie: "eversessionid=s", autoRefresh: false });
    await client.setPagePortalShare("ws", "p1", true);
    expect(JSON.parse(bodies[0])).toEqual({ note: { isPortalShare: true } });
  });
});

it("exposes the server task range through MCP without mistaking task count for page size", async () => {
 const session = await server({searchTasks:async()=>({offset:0,limit:100,total:151,tasks:[{globalId:"first"}]})});
 const result = JSON.parse((await session.callText("search_tasks",{workspaceId:"ws",limit:100})).text);
 expect(result).toMatchObject({offset:0,limit:100,total:151,nextOffset:100,tasks:[{globalId:"first"}]});
});
