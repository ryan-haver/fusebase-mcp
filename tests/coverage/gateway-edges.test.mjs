import assert from "node:assert/strict";
import { afterEach, beforeEach, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { csvMapping } from "../../src/csv-import.js";
import { planViewUpdate } from "../../src/dashboard-query.js";
import { checkRelation, collectCatalog, readViewSchema } from "../../src/dashboard-reads.js";
import { cellValue, validateRows, DashboardWrites } from "../../src/dashboard-writes.js";
import { attachGateFile } from "../../src/gate-attachments.js";
import { FusebaseGateBridge, gateFoldersToFusebase } from "../../src/gate-bridge.js";
import { GateDirectory } from "../../src/gate-directory.js";
import { GateGroups } from "../../src/gate-groups.js";
import {
  changeGateTag,
  collectGateFolders,
  folderTree,
  gateMarkdownNote,
  isoSeconds,
  listGateFiles,
  searchGatePages,
} from "../../src/gate-notes.js";
import { permissionLookup } from "../../src/gate-permissions.js";
import { GatewayRpc, parseSseMessages, toolPayload } from "../../src/gateway-rpc.js";
import { checkpointStore, inspectSqlStore } from "../../src/isolated-sql.js";
import { transitionTask } from "../../src/swarm-transition.js";
import { collectTaskPages } from "../../src/task-pagination.js";
import { keyedWriteLock } from "../../src/write-lock.js";

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw Error("offline only");
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function gateway() {
  const bridge = new FusebaseGateBridge({ token: "fixture", useEnvironment: false });
  const gate = vi.spyOn(bridge.targets.gate, "call").mockResolvedValue({});
  const dashboards = vi.spyOn(bridge.targets.dashboards, "call").mockResolvedValue({});
  return { bridge, gate, dashboards };
}
const reply = (data) => ({ toolCall: async () => data });

it("keeps single-sided relation previews scoped, with no implicit confirmation", async () => {
  const toolCall = vi.fn(async () => ({ success: true }));
  const writes = new DashboardWrites({ toolCall });
  for (const filter of [{ source_index: "src" }, { target_index: "dst" }]) {
    const result = await writes.unlink("relation", filter);
    assert.equal(result.confirmationRequired, true);
    assert.equal(result.success, false);
    assert.deepEqual(toolCall.mock.calls.at(-1), [
      "deleteRelationRows",
      { relationId: "relation", ...filter },
      "dashboards",
      { applyDefaults: false },
    ]);
  }
  assert.deepEqual((await writes.representation("d", "v", "r")).data, {});
  assert.equal(toolCall.mock.calls.length, 3);
});

it("distinguishes a structured false response from a missing or empty error payload", () => {
  assert.equal(toolPayload({ structuredContent: false }, "read", true), false);
  assert.throws(() => toolPayload({ isError: true }, "read"), /unspecified upstream error/);
  assert.throws(
    () => toolPayload({ isError: true, structuredContent: { code: "UNAVAILABLE" } }, "read"),
    /UNAVAILABLE/,
  );
  assert.throws(() => toolPayload({ isError: true, structuredContent: {} }, "read"), /unspecified upstream error/);
  assert.throws(() => toolPayload({ content: null }, "read"), /no valid tool content/);
});

it("preserves the negotiation error when SDK transport cleanup also fails", async () => {
  const connect = vi.spyOn(Client.prototype, "connect").mockRejectedValue(Error("discovery unavailable"));
  const close = vi.spyOn(Client.prototype, "close").mockRejectedValue(Error("already closed"));
  const rpc = new GatewayRpc("gate", "https://example.invalid", "fixture", 1000, 1024);
  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(rpc.call("whoami", {}), /discovery unavailable/);
    assert.equal(connect.mock.calls.length, attempt);
    assert.equal(close.mock.calls.length, attempt);
  }
});

it("refuses unexpected requests and never reconnects a call with unknown effects", async () => {
  const rpc = new GatewayRpc("gate", "https://example.invalid", "fixture", 1000, 1024);
  const error = new TypeError("socket closed", { cause: { code: "ECONNRESET" } });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));
  await assert.rejects(rpc.exchange({ method: "PUT" }), /Unexpected gateway/);
  assert.equal(fetch.mock.calls.length, 0);
  for (const request of [
    { method: "initialize" },
    { method: "tools/call" },
    { method: "tools/call", params: { name: "new" } },
  ]) {
    await assert.rejects(rpc.exchange({ method: "POST", body: JSON.stringify(request) }), /socket closed/);
  }
  assert.equal(fetch.mock.calls.length, 3);
});

it("returns a discovery protocol error under the SDK request ID without treating it as tool content", async () => {
  const error = { code: -32601, message: "No discovery method" };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ jsonrpc: "2.0", id: null, error })));
  const rpc = new GatewayRpc("gate", "https://example.invalid", "fixture", 1000, 1024);
  const response = await rpc.exchange({ method: "POST", body: JSON.stringify({ method: "server/discover", id: 17 }) });
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 17, error });
});

it("retains a completed SSE result when canceling the connection fails", async () => {
  const cancel = vi.fn().mockRejectedValue(Error("stream closed"));
  const stream = new globalThis.ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\r\n\r\n'));
    },
    cancel,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(stream, { headers: { "content-type": "text/event-stream" } })),
  );
  const rpc = new GatewayRpc("gate", "https://example.invalid", "fixture", 1000, 1024);
  const res = await rpc.exchange({ method: "POST", body: JSON.stringify({ method: "tools/call", id: 1 }) });
  assert.deepEqual((await res.json()).result, { ok: true });
  assert.equal(cancel.mock.calls.length, 1);
});

it("discovers the organization from a Dashboards-only scope and never opens a Gate connection", async () => {
  const b = new FusebaseGateBridge({ dashboardsToken: "qa", useEnvironment: false });
  const call = vi
    .spyOn(b.targets.dashboards, "call")
    .mockResolvedValueOnce({ defaults: { toolArgs: { scope_type: "org", scope_id: "tenant" } } })
    .mockResolvedValueOnce({ data: [] });
  assert.equal((await b.init()).orgId, "tenant");
  await b.toolCall("getAllDatabases");
  assert.deepEqual(call.mock.calls[1][1], { opId: "getAllDatabases", args: { scope_type: "org", scope_id: "tenant" } });
  assert.equal(call.mock.calls.length, 2);
});

it("rejects unrelated permissions and extraneous missing entries in a public operation lookup", () => {
  const operations = [{ requested: "health", found: true, operation_id: "health", required_permission: null }];
  for (const [permissions, missing] of [
    [["other"], []],
    [[], ["unknown"]],
  ]) {
    assert.throws(() => permissionLookup({ permissions, missing, operations }, ["health"]), /inconsistent/);
  }
});

it("rejects malformed discovery without poisoning the identity cache", async () => {
  const { bridge, gate } = gateway();
  for (const [value, message] of [
    [[], /invalid object/],
    [{ auth: { permissions: 3 } }, /invalid identity/],
    [{}, /no identity/],
  ]) {
    gate.mockResolvedValueOnce(value);
    await assert.rejects(bridge.init(), message);
  }
  gate.mockResolvedValueOnce({ org: { id: "org" } });
  assert.equal((await bridge.init()).orgId, "org");
  for (const tools of [
    null,
    [{ name: "x" }, { name: "x" }],
    [{ name: " x" }],
    [{ name: "x", dangerous: 0 }],
    [{ name: "x", title: 42 }],
  ]) {
    gate.mockResolvedValueOnce({ tools });
    await assert.rejects(bridge.toolsList(), /no valid tools array|invalid or duplicate/);
  }
});

it("applies defaults only for operations and targets that accept them", async () => {
  const { bridge, gate, dashboards } = gateway();
  const identity = vi.spyOn(bridge, "getIdentity").mockResolvedValue({ orgId: "org", defaultWorkspaceId: "ws" });
  await bridge.toolCall("listPermissionCatalog");
  await bridge.toolCall("listTokens", {}, "gate", { applyDefaults: false });
  assert.equal(identity.mock.calls.length, 0);
  const org = { scope_type: "org", scope_id: "org" };
  const client = { scope_type: "client", scope_id: "id" };
  const previous = gate.mock.calls.length;
  await assert.rejects(bridge.toolCall("listTokens", { scope_type: "client" }), /scope_id/);
  assert.equal(gate.mock.calls.length, previous);
  for (const [target, opId, input, expected] of [
    ["dashboards", "getDashboards", {}, org],
    ["dashboards", "getAllDatabases", client, client],
    ["gate", "listTokens", {}, org],
    ["dashboards", "listIsolatedStoreStages", {}, { orgId: "org" }],
    ["gate", "getWorkspaceNote", {}, { orgId: "org", workspaceId: "ws" }],
    ["gate", "getToken", {}, {}],
    ["gate", "listWorkspaces", {}, { orgId: "org" }],
    ["gate", "getFolder", { workspaceId: "other" }, { orgId: "org", workspaceId: "other" }],
  ]) {
    await bridge.toolCall(opId, Object.freeze(input), target);
    assert.deepEqual((target === "gate" ? gate : dashboards).mock.lastCall, [
      "tool_call",
      { opId, args: expected },
      opId,
      undefined,
    ]);
  }
});

it("preserves useful text errors and separates all replies in a batched SSE event", () => {
  assert.throws(
    () => toolPayload({ isError: true, content: [{ type: "text", text: "Unavailable" }] }, "getNote"),
    /Unavailable/,
  );
  assert.deepEqual(parseSseMessages(': ping\r\n\r\ndata: [{"id":1},\r\ndata: {"id":2}]\r\n\r\n'), [
    { id: 1 },
    { id: 2 },
  ]);
});

it("validates membership and portal tenancy before returning a directory", async () => {
  const directory = (data) => new GateDirectory(reply(data), "org");
  await assert.rejects(
    directory({ members: [{ workspaceId: "other", orgRole: "client" }] }).clients("ws"),
    /unexpected workspace/,
  );
  await assert.rejects(directory({ members: [{ userId: "wrong" }] }).members("ws"), /invalid directory data/);
  await assert.rejects(
    directory({ portals: [{ id: "p", workspaceId: "ws", orgId: "other" }] }).portals(),
    /different organization/,
  );
});

it("limits navigation depth and requires an unambiguous portal target", async () => {
  const node = { id: "entry", type: "page", name: "demo", index: 0, positionType: "top", slug: "demo", visible: true };
  let items = [];
  for (let depth = 0; depth < 65; depth++) items = [{ ...node, children: items }];
  const toolCall = vi
    .fn()
    .mockResolvedValueOnce({ portals: [{ orgId: "org", id: "p", workspaceId: "ws" }] })
    .mockResolvedValueOnce({ items });
  const directory = new GateDirectory({ toolCall }, "org");
  await assert.rejects(directory.findPortal({ portalDomain: "   " }), /Provide a portal ID/);
  assert.equal(toolCall.mock.calls.length, 0);
  await assert.rejects(directory.content("ws"), /maximum depth/);
  assert.throws(() => new GateGroups({ toolCall }, ""), /organization ID/);
});

it("checks group assignments before filtering and sorts workspaces before paging", async () => {
  const group = { id: "g", orgId: "org", name: "Fixture" };
  const link = { groupId: "g", orgId: "org", workspaceId: "z", role: "viewer", type: "partial" };
  const toolCall = vi
    .fn()
    .mockResolvedValueOnce({ group })
    .mockResolvedValueOnce({ workspaceGroups: [link, { ...link, workspaceId: "a" }] })
    .mockResolvedValueOnce({ workspaceGroups: [link] })
    .mockResolvedValueOnce({ groups: [{ ...group, id: "unrelated" }] });
  const groups = new GateGroups({ toolCall }, "org");
  const paging = { offset: 0, limit: 1 };
  const page = await groups.access("g", "workspaces", paging);
  assert.equal(page.nextOffset, 1);
  assert.equal(page.assignments[0].workspaceId, "a");
  await assert.rejects(groups.list({ ...paging, workspaceId: "z", query: "other" }), /disagree/);
});

it("distinguishes missing access, missing confirmation and Gate transport failure", async () => {
  const read = { action: "read", pageId: "p" };
  const toolCall = vi.fn().mockRejectedValue(Error("offline"));
  await assert.rejects(gateMarkdownNote(undefined, "org", "ws", read), /requires a Gate token/);
  await assert.rejects(
    gateMarkdownNote({ toolCall }, "org", "ws", { ...read, action: "replace", markdown: "text" }),
    /Explicit confirmation/,
  );
  assert.equal(toolCall.mock.calls.length, 0);
  await assert.rejects(gateMarkdownNote({ toolCall }, "org", "ws", read), /notes.markdown permissions.*offline/);
});

it("does not accept repeated revisions, cross-store stages or a promotion as a checkpoint", async () => {
  const revision = {
    globalId: "r",
    storeGlobalId: "s",
    stage: "dev",
    kind: "checkpoint",
    revisionNumber: 1,
    createdAt: "now",
    updatedAt: "now",
  };
  await assert.rejects(
    inspectSqlStore(reply({ revisions: [revision, revision] }), "org", "s", {
      type: "revisions",
      stage: "dev",
      offset: 0,
      limit: 10,
    }),
    /Duplicate revisions/,
  );
  await assert.rejects(
    inspectSqlStore(reply({ stages: [{ ...revision, storeGlobalId: "another", status: "active" }] }), "org", "s", {
      type: "stages",
    }),
    /different store/,
  );
  await assert.rejects(
    checkpointStore(reply({ revision: { ...revision, kind: "promotion" } }), "org", "s", "dev", "fixture"),
    /checkpoint was not confirmed/,
  );
});

it("requires matching view, stage statistics and tag receipts", async () => {
  const stats = { databaseName: "d", schemaName: "public", tables: [], tableCount: 1, totalRowCount: 0 };
  await assert.rejects(
    inspectSqlStore(reply(stats), "org", "store", { type: "stats", stage: "dev", includeColumns: true }),
    /incomplete table summary/,
  );
  const dashboards = new DashboardWrites(
    reply({ success: true, data: { global_id: "v", dashboard_id: "other", name: "A" } }),
  );
  await assert.rejects(dashboards.createView("d", "A"), /dashboard is invalid/);
  await assert.rejects(changeGateTag(reply({ success: false }), "org", "ws", "p", "add", "qa"), /did not confirm/);
  assert.throws(() => cellValue({ type: "text", name: "title" }, undefined), /Missing value/);
});

it("requires explicit authorization before reading an upload or contacting Gate", async () => {
  const toolsList = vi.fn(),
    toolCall = vi.fn();
  await assert.rejects(
    attachGateFile({ toolsList, toolCall }, "org", { workspaceId: "ws", pageId: "p", upload: {} }),
    /Confirm exposure/,
  );
  assert.equal(toolsList.mock.calls.length + toolCall.mock.calls.length, 0);
});

it("preserves sparse Gate file and page metadata, pagination, and optional revision information", async () => {
  const pages = reply({ notes: [{ globalId: "p" }, { globalId: "q" }] });
  const request = { query: "qa", match: "tag", offset: 0, limit: 1 };
  const result = await searchGatePages(pages, "ws", request);
  assert.equal(result.nextOffset, 1);
  assert.equal(result.pages[0].title, "");
  assert.equal(result.pages[0].parentId, "default");
  await assert.rejects(searchGatePages(pages, "ws", { ...request, query: "q".repeat(129) }), /128 characters/);
  const listing = await listGateFiles(
    reply({
      files: [
        { globalId: "f", title: "a" },
        { globalId: "g", title: "b" },
      ],
    }),
    "ws",
    "parent",
    0,
    1,
  );
  assert.equal(listing.files[0].mimeType, null);
  assert.equal(listing.files[0].size, null);
  assert.equal(listing.nextOffset, 1);
  assert.equal(isoSeconds(Number.MAX_VALUE), null);
  const toolCall = vi.fn().mockResolvedValue({ note: { globalId: "p", revision: 1, markdown: "" } });
  await gateMarkdownNote({ toolCall }, "org", "ws", { action: "create", title: "Page" });
  assert.deepEqual(toolCall.mock.lastCall[1].body, { title: "Page", parentId: "default", markdown: "" });
  await gateMarkdownNote({ toolCall }, "org", "ws", { action: "append", pageId: "p", markdown: "Append" });
  assert.deepEqual(toolCall.mock.lastCall[1].body, { markdown: "Append" });
});

it("tolerates repeated menu entries but rejects a folder listing without usable IDs", async () => {
  const entry = {
    globalId: "f",
    contentVersion: "v2",
    createdAt: 1,
    updatedAt: 2,
    authorUserId: 3,
    lastEditorUserId: 4,
  };
  const folders = await collectGateFolders(reply({ folders: [entry] }), "ws");
  const web = gateFoldersToFusebase(folders);
  const tree = folderTree([...web, ...web]);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].name, "");
  assert.equal(tree[0].id, "f");
  assert.equal(web[0].updatedAt, 2);
  await assert.rejects(collectGateFolders(reply({ folders: [{}] }), "ws"), /no id/);
});

it("limits unending catalog, folder and task listings even when cursors advance", async () => {
  let folders = 0;
  await assert.rejects(
    collectGateFolders({ toolCall: async () => ({ folders: [], nextCursor: String(++folders) }) }, "ws"),
    /1,000 pages/,
  );
  assert.equal(folders, 1000);
  await assert.rejects(
    collectCatalog(async (page) => ({ page, next_page: page + 1, data: [{ global_id: String(page) }] })),
    /1,000 pages/,
  );
  await assert.rejects(
    collectTaskPages(async (offset) => ({ tasks: [], offset, limit: offset + 1, total: 1001 }), String),
    /safe bound/,
  );
});

it("rejects partial catalogs and task pages without distinct IDs or forward progress", async () => {
  await assert.rejects(
    collectCatalog(async (page) => ({
      page,
      total: 3,
      next_page: page === 1 ? 2 : null,
      data: [{ global_id: String(page) }],
    })),
    /Incomplete/,
  );
  const page = { offset: 0, limit: 1, total: 2 };
  for (const tasks of [[""], ["id", "id"]]) {
    await assert.rejects(
      collectTaskPages(async () => ({ ...page, tasks }), String),
      /identifier/,
    );
  }
  await assert.rejects(
    collectTaskPages(async () => ({ ...page, limit: 0, tasks: [] }), String),
    /no progress/,
  );
});

it("rejects failed schema reads and leaves untouched view filters alone on rename", () => {
  assert.throws(() => checkRelation({ success: false }, "r"), /Relation lookup failed/);
  assert.throws(() => readViewSchema({ success: false }), /Could not load/);
  assert.throws(() => planViewUpdate({}, null, String), /one or more/);
  assert.deepEqual(planViewUpdate({ name: "New" }, null, String), { name: "New", hidden: undefined });
});

it("validates CSV, rows and typed cells before batch operations", () => {
  assert.throws(() => csvMapping("a\n1", ",", []), /at least one/);
  assert.throws(() => validateRows([]), /one or more/);
  const long = "a".repeat(37);
  const row = (id, key) => ({ root_index_value: id, values: [{ item_key: key, value: 3 }] });
  assert.throws(() => validateRows([row(long, "key")]), /ID longer/);
  assert.throws(() => validateRows([row("id", long)]), /key longer/);
  assert.deepEqual(cellValue({ type: "label" }, null), []);
  assert.deepEqual(cellValue({ type: "label" }, "new"), ["new"]);
  assert.equal(cellValue({ type: "boolean" }, " FALSE "), false);
});

it("rejects incompatible audit columns before reading or mutating a task", async () => {
  const client = { organizationId: "org", getViewSchema: vi.fn(), getDatabaseRows: vi.fn() };
  const args = {
    dashboardId: "d",
    viewId: "v",
    rowId: "r",
    groupByColumnKey: "s",
    newStatus: "good",
    auditColumnKey: "audit",
    comment: "done",
  };
  for (const [column, reason] of [
    [{ type: "number" }, /text field/],
    [{ type: "text", readonly: true }, /read-only/],
  ]) {
    client.getViewSchema.mockResolvedValueOnce({
      columns: [
        { key: "s", type: "text" },
        { key: "audit", ...column },
      ],
    });
    await assert.rejects(transitionTask(client, args), reason);
  }
  assert.equal(client.getDatabaseRows.mock.calls.length, 0);
});

it("a failed write releases the same key for work already queued", async () => {
  const lock = keyedWriteLock();
  const error = Error("first failed");
  const first = lock("x", async () => {
    throw error;
  });
  const second = lock("x", async () => 42);
  await assert.rejects(first, error);
  assert.equal(await second, 42);
});
