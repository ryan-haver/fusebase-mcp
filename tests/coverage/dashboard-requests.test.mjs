/** Public client methods against an isolated, deterministic web API boundary. */
import { it, vi, afterEach, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { FusebaseClient } from "../../src/client.js";
import * as ids from "../../src/ids.js";
import { resolveTable, uniqueTable } from "../../src/dashboard-selection.js";
import { dataQuery } from "../../src/dashboard-query.js";

const root = "/v4/api/proxy/dashboard-service/v1";
const dashboard = root + "/dashboards/d";
const views = dashboard + "/views";
const view = views + "/v";
const defaults = { logic: "AND", conditions: [] };
const scope = [{ scope_type: "org", scope_id: "org" }];
const initial = [
  { key: "name", name: "Name", source: { custom_type: "string" }, metadata: { keep: true } },
  { key: "amount", name: "Amount", source: { custom_type: "number" } },
];
const schema = { items: initial, extension: "preserve" };
const ok = { success: true, message: "Done", data: {} };
const table = {
  global_id: "d",
  name: "Orders",
  root_entity: "order",
  views: [{ global_id: "other" }, { global_id: "v", default_view: true, name: "All" }],
};
const db = { global_id: "db", title: "Demo", dashboards: [table] };
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw Error("Offline only");
  });
});
afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const client = new FusebaseClient({ cookie: "fake", host: "example.invalid", orgId: "org", autoRefresh: false });
  const request = vi.fn(async (url, init = {}) => {
    if (init.method) return ok;
    if (url === dashboard) return { data: table };
    if (url === view) return { data: { schema } };
    throw Error("Unexpected request " + url);
  });
  client.request = request;
  const calls = () =>
    request.mock.calls.map(([url, opts = {}]) => [url, opts.method ?? "GET", opts.body ? JSON.parse(opts.body) : null]);
  return { client, request, calls, last: () => calls().at(-1) };
}
function creation(call, url) {
  const [target, method, body] = call;
  assert.equal(target, url);
  assert.equal(method, "POST");
  assert.match(body.global_id, /^[a-f0-9-]{36}$/);
  const { global_id, ...result } = body;
  assert(global_id);
  return result;
}

it("keeps database defaults private and forwards explicit metadata on edit and copy", async () => {
  const { client, request, last } = fixture();
  const base = root + "/databases";
  await client.createDatabase("Sample");
  assert.deepEqual(creation(last(), base), {
    title: "Sample",
    is_public: false,
    metadata: { description: "Sample", icon: "default", favorite: false, color: "fuchsia" },
    scopes: scope,
  });
  const metadata = { description: "Description", icon: "custom", color: "blue" };
  await client.createDatabase("Sample", { ...metadata, isPublic: true });
  assert.deepEqual(creation(last(), base), {
    title: "Sample",
    is_public: true,
    metadata: { ...metadata, favorite: false },
    scopes: scope,
  });
  await client.updateDatabase("db", { title: "New", isPublic: false, ...metadata, favorite: true });
  assert.deepEqual(last(), [
    base + "/db",
    "PUT",
    { title: "New", is_public: false, metadata: { ...metadata, favorite: true } },
  ]);
  await client.updateDatabase("db", { title: "Changed" });
  assert.deepEqual(last()[2], { title: "Changed" });
  for (const copyData of [false, true]) {
    await client.duplicateDatabase("db", copyData ? undefined : { copyData });
    const url =
      base +
      "/copy-from/database?copy_tables=true&copy_views=true&copy_relations=true&copy_data=" +
      copyData +
      "&create_default_rows=true";
    assert.deepEqual(creation(last(), url), { source_database_id: "db", scopes: scope });
  }
  await client.createDashboardTable("db", "New");
  const created = creation(last(), root + "/dashboards");
  assert.equal(created.database_id, "db");
  assert.equal(created.name, "New");
  assert.equal(created.schema.root_index_key, "rowUuid");
  assert.deepEqual(created.schema.items, []);
  assert.deepEqual(created.scopes, scope);
  request.mockResolvedValueOnce({ data: db });
  assert.equal((await client.getDatabaseDetail("db")).data, db);
  request.mockResolvedValueOnce({ data: db });
  await assert.rejects(client.getDatabaseDetail("other"), /different database/);
  request.mockResolvedValueOnce({ data: table });
  await assert.rejects(client.getDashboardDetail("other"), /different dashboard/);
  request.mockResolvedValueOnce({ data: { global_id: "wrong", schema } });
  await assert.rejects(client.getViewSchema("d", "v"), /different view/);
});

it("requires deletion confirmation and refuses relation removal after failed validation", async () => {
  const { client, request, calls } = fixture();
  request
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce("")
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValueOnce({});
  assert((await client.deleteDashboard("d")).success);
  assert((await client.deleteView("d", "v")).success);
  assert((await client.deleteRelation("r")).success);
  await assert.rejects(client.deleteDatabase("db"), /No confirmation/);
  client.getRelationDetails = vi.fn(async () => ({ success: false }));
  await assert.rejects(client.deleteRelation("r", "d"), /No delete/);
  assert.deepEqual(
    calls(),
    [dashboard, view, root + "/relations/r", root + "/databases/db"].map((url) => [url, "DELETE", null]),
  );
});

it("restricts relation changes to selected rows and passes the requested grouping to reorder", async () => {
  const { client, request, calls } = fixture();
  request.mockResolvedValueOnce({ items: [1] }).mockResolvedValueOnce({ items: [] });
  assert.deepEqual((await client.listRelations("d")).data, { items: [1] });
  await client.listRelations("d", "v/1");
  const pair = { source_index: "a+", target_index: "b#" };
  await client.addRelationRows("r", [pair]);
  await assert.rejects(client.deleteRelationRows("r", { ...pair, unlinkAll: true }), /Choose/);
  await assert.rejects(client.deleteRelationRows("r", { ...pair, confirm: false }), /previews/);
  await client.deleteRelationRows("r", { ...pair, confirm: true });
  await client.deleteRelationRows("r", { unlinkAll: true, confirm: true });
  const orders = [{ row_uuid: "b", sort_order: 1 }];
  await client.updateDashboardRowOrder("d", "v", orders, {
    section_type: "group",
    section_key: "status",
    section_value: "A B",
  });
  const rows = root + "/relations/r/rows";
  assert.deepEqual(calls(), [
    [dashboard + "/allowed-items?include_possible_lookup_items=true", "GET", null],
    [dashboard + "/allowed-items?source_view_ids=v%2F1&include_possible_lookup_items=true", "GET", null],
    [rows, "POST", { rows: [pair] }],
    [rows + "?source_index=a%2B&target_index=b%23", "DELETE", null],
    [rows, "DELETE", null],
    [
      dashboard + "/rows/order?view_id=v&section_type=group&section_key=status&section_value=A%20B",
      "PUT",
      { row_orders: orders },
    ],
  ]);
});
it("defaults a new view to a fresh copy of the selected schema and clones saved filters only on duplication", async () => {
  const { client, request, last } = fixture();
  await client.createView("d");
  assert.deepEqual(creation(last(), views), { name: "New View", schema, filters: defaults });
  await client.createView("d", "Custom");
  assert.equal(creation(last(), views).name, "Custom");
  await client.duplicateView("d", "v");
  assert.deepEqual(creation(last(), views), { name: "Copy of View", schema, filters: defaults, source_view_id: "v" });
  const filters = { optional: { sort: { by: "name", order: "ASC" } } };
  request.mockResolvedValueOnce({ data: { schema, filters } });
  await client.duplicateView("d", "v", "Copy");
  assert.deepEqual(creation(last(), views), { name: "Copy", schema, filters, source_view_id: "v" });
  request.mockResolvedValueOnce({ data: { ...table, views: [] } });
  await assert.rejects(client.createView("d"), /No source view/);
  assert.equal(last()[1], "GET");
});

it("persists each display on the correct endpoint and preserves custom display fields", async () => {
  const { client, request, last } = fixture();
  for (const kind of ["kanban", "table", "board", "calendar", "timeline", "gallery", "list", "grid"]) {
    await client.setViewRepresentation("d", "v", kind);
    if (["kanban", "table"].includes(kind)) assert.deepEqual(last(), [view + "/representations/" + kind, "POST", null]);
    else assert.deepEqual(last(), [view, "PUT", { default_representation_template_id: kind }]);
  }
  await client.setViewGrouping("d", "v", "name");
  assert.deepEqual(last(), [
    view + "/representations/kanban",
    "POST",
    { settings: { groupByField: "name", displayFields: ["name", "amount"] } },
  ]);
  await client.setViewGrouping("d", "v", "name", "board", ["amount"]);
  assert.deepEqual(last(), [
    view + "/representations/board",
    "POST",
    { settings: { groupByField: "name", displayFields: ["amount"] } },
  ]);
  const before = request.mock.calls.length;
  request.mockRejectedValueOnce(Error("no schema"));
  await assert.rejects(client.setViewGrouping("d", "v", "name"), /no schema/);
  await assert.rejects(client.setViewGrouping("d", "v", "unknown"), /Grouping column/);
  assert.deepEqual(request.mock.calls.slice(before), [[view], [view]]);
  request.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  await client.getDashboardTemplates();
  assert.equal(last()[0], "/v4/api/dashboard/representation-templates?orgId=org");
  await client.getDashboardTemplates("alt", "workspace/a");
  assert.equal(last()[0], "/v4/api/dashboard/representation-templates?orgId=alt&workspaceId=workspace%2Fa");
  await client.getDatabaseEntityTemplates();
  assert.equal(last()[0], root + "/templates");
  await assert.rejects(client.getDatabaseEntityTemplates(2), /requires a Dashboards token/);
  await assert.rejects(client.getDatabaseEntityTemplates(1, 50), /requires a Dashboards token/);
});

it("requires a unique table and a unique generated column key before sending changes", async () => {
  const { client, request, calls } = fixture();
  for (const dashboards of [[], [table, { ...table, global_id: "x" }]]) {
    client.listAllDatabases = async () => ({ data: [{ ...db, dashboards }] });
    await assert.rejects(client.addDatabaseRow("unmatched", { databaseId: "db" }), /single table/);
  }
  assert.equal(request.mock.calls.length, 0);
  const generator = vi.spyOn(ids, "randomId").mockReturnValueOnce("name");
  try {
    await assert.rejects(client.addDatabaseColumn("d", "v", "Other", "string"), /Duplicate column key/);
    assert.deepEqual(calls(), [[view, "GET", null]]);
  } finally {
    generator.mockRestore();
  }
});

it("routes supported representation changes to Dashboards and filters Gate clients by role", async () => {
  const toolCall = vi.fn(async () => ok);
  const client = new FusebaseClient({
    host: "example.invalid",
    orgId: "org",
    gateBridge: { hasDashboards: true, hasGate: true, toolCall },
  });
  await assert.rejects(
    client.updateDashboardRowOrder("d", "v", [{ row_uuid: "r", sort_order: 1 }], { section_value: "v" }),
    /does not accept/,
  );
  await assert.rejects(client.renameColumn("d", "v", "name", "X"), /web session/);
  assert.equal(toolCall.mock.calls.length, 0);
  await client.setViewGrouping("d", "v", "name", "kanban", ["name"]);
  const [operation, params] = toolCall.mock.calls[0];
  assert.equal(operation, "assignRepresentationToView");
  assert.deepEqual(params, {
    dashboardId: "d",
    viewId: "v",
    representationTemplateId: "kanban",
    body: { is_default: true, settings: { groupByField: "name", displayFields: ["name"] } },
  });
  const user = { id: 1, role: "client", firstname: "QA", lastname: "User", email: "user@example.invalid" };
  toolCall.mockResolvedValueOnce({ data: { users: [user, { ...user, id: 2, role: "admin" }] } });
  assert.deepEqual(
    (await client.listPortalClients()).map((u) => u.userId),
    [1],
  );
});

it("never overwrites a stale view or reports a partial filter save as complete", async () => {
  const { client, request, calls } = fixture();
  await assert.rejects(
    client.updateView("d", "v", { name: "Title", expectedSchemaHash: "stale" }),
    /schema has changed/,
  );
  request
    .mockResolvedValueOnce({ data: { schema } })
    .mockResolvedValueOnce(ok)
    .mockRejectedValueOnce(Error("unavailable"));
  await assert.rejects(
    client.updateView("d", "v", { hidden_columns: ["amount"], sorts: [{ column: "Name", direction: "asc" }] }),
    /settings saved.*unconfirmed/,
  );
  const changes = calls().filter(([, method]) => method === "PUT");
  assert.deepEqual(
    changes[0][2].schema.items.map((i) => i.hidden),
    [false, true],
  );
  assert.equal(changes[0][2].schema.extension, "preserve");
  assert.deepEqual(changes[1], [
    view + "/filters",
    "PUT",
    { filters: { optional: { sort: { by: "name", order: "ASC" } } } },
  ]);
  request.mockResolvedValueOnce({ data: { schema } }).mockResolvedValueOnce({});
  await assert.rejects(client.updateView("d", "v", { sorts: [] }), /did not confirm/);
});

it("keeps a unique key and expected storage type for every supported column family", async () => {
  const { client, last } = fixture();
  for (const [kind, stored] of Object.entries({
    string: "string",
    text: "string",
    multiline: "string",
    description: "string",
    number: "number",
    date: "date",
    label: "label",
    status: "label",
    select: "label",
    multiselect: "label",
    multi_select: "label",
    "multi-select": "label",
    checkbox: "boolean",
    boolean: "boolean",
    email: "email",
    phone: "phone",
    link: "link",
    url: "link",
    currency: "currency",
    percent: "number",
    percentage: "number",
    files: "files",
    user: "assignee",
    assignee: "assignee",
    subtable: "child-table-link",
    "child-table-link": "child-table-link",
  })) {
    const opts = kind === "select" ? { description: "Detail", labels: [{ name: "Custom", color: "red" }] } : undefined;
    const result = await client.addDatabaseColumn("d", "v", "Sample", kind, opts);
    const [url, method, body] = last();
    assert.equal(url, view);
    assert.equal(method, "PUT");
    assert.deepEqual(body.schema.items.slice(0, 2), initial);
    const column = body.schema.items.at(-1);
    assert.equal(column.source.custom_type, stored, kind);
    assert.equal(column.key, result.column.key);
    assert.equal(column.key.length, 8);
    if (stored === "label") {
      const labels = column.render.labels;
      assert.equal(column.render.multi_select, kind.startsWith("multi"));
      assert.equal(labels.length, opts ? 1 : 3);
      assert.equal(new Set(labels.map((l) => l.nanoid)).size, labels.length);
      if (opts) assert.equal(labels[0].name, "Custom");
    }
  }
  await assert.rejects(client.addDatabaseColumn("d", "v", "Sample", "unsupported"), /Unsupported/);
});

it("validates schema edits before applying them and preserves unrelated metadata", async () => {
  const { client, request, last, calls } = fixture();
  for (const call of [
    () => client.setColumnWidth("d", "v", "name", 0),
    () => client.setColumnWidth("d", "v", "absent", 100),
    () => client.addDatabaseColumn("d", "v", " ", "text"),
    () => client.renameColumn("d", "v", "name", " "),
    () => client.renameColumn("d", "v", "missing", "Name"),
    () => client.deleteDatabaseColumn("d", "v", "absent"),
    () => client.addRelationColumn("d", "v", " ", "other", "v"),
    () => client.addLookupColumn("d", "v", " ", "name"),
    () => client.addLookupColumn("d", "v", "New", "name"),
  ])
    await assert.rejects(call(), /blank|missing|positive|relation/);
  assert(calls().every(([, method]) => method === "GET"));
  await client.setColumnWidth("d", "v", "name", 100);
  assert.deepEqual(last()[2].schema.items[0].metadata, { keep: true, width: 100 });
  await client.renameColumn("d", "v", "name", "Edited");
  assert.equal(last()[2].schema.items[0].name, "Edited");
  await client.deleteDatabaseColumn("d", "v", "name");
  assert.deepEqual(last()[2].schema.items, [initial[1]]);
  for (const receipt of [{}, { success: false }, false]) {
    request.mockResolvedValueOnce({ data: { schema } }).mockResolvedValueOnce(receipt);
    await assert.rejects(client.renameColumn("d", "v", "name", "Attempt"), /did not confirm/);
  }
});

it("binds a relation and lookup to the selected destination field", async () => {
  const { client, request, last } = fixture();
  const target = { data: { schema: { items: [initial[1]] } } };
  request
    .mockResolvedValueOnce({ data: { schema } })
    .mockResolvedValueOnce(target)
    .mockResolvedValueOnce({ data: { global_id: "r" } });
  const saved = await client.addRelationColumn("d", "v", "Link", "d2", "v2", { relationType: "many_to_one" });
  const linked = last()[2].schema.items.at(-1);
  assert.equal(linked.key, saved.column.key);
  assert.equal(linked.source.selectable, true);
  assert.deepEqual(linked.source.relations, [
    {
      dashboard_id: "d2",
      view_id: "v2",
      relation_id: "r",
      reverse: false,
      relation_type: "many_to_one",
      item_key: "amount",
    },
  ]);
  const withLink = { data: { schema: { items: [...initial, linked] } } };
  request.mockResolvedValueOnce(withLink).mockResolvedValueOnce(target);
  const lookup = await client.addLookupColumn("d", "v", "Price", linked.key, "amount");
  assert.equal(lookup.column.type, "lookup");
  const added = last()[2].schema.items.at(-1);
  assert.equal(added.source.selectable, false);
  assert.equal(added.readonly, true);
  assert.equal(added.source.relations[0].item_key, "amount");
  request.mockResolvedValueOnce(withLink).mockResolvedValueOnce(target);
  await assert.rejects(client.addLookupColumn("d", "v", "Price", linked.key, "missing"), /No matching column/);
  assert.equal(last()[1], "GET");
  request.mockResolvedValueOnce({ data: { schema } }).mockResolvedValueOnce(target).mockResolvedValueOnce({});
  await assert.rejects(client.addRelationColumn("d", "v", "Link", "d2", "v2"), /not confirmed/);
  assert.equal(last()[1], "POST");
});

it("resolves rows by explicit view, dashboard or a unique standalone table and checks column ownership", async () => {
  const { client, request } = fixture();
  const opts = { limit: 2 };
  client.listAllDatabases = vi.fn().mockResolvedValue({ data: [db] });
  client.getDatabaseData = vi.fn(async (...args) => args);
  client.batchPutDashboardData = vi.fn(async () => ok);
  const standalone = { dashboardId: "single", viewId: "sv", entity: "other", title: "Standalone" };
  client.listDatabases = vi.fn(async () => [standalone]);
  assert.deepEqual(await client.getDatabaseEntity("Orders", opts), ["d", "v", opts]);
  assert.deepEqual(await client.getDatabaseEntity("Standalone", opts), ["single", "sv", opts]);
  await assert.rejects(client.getDatabaseEntity("Missing"), /Available entities: other/);
  client.listDatabases.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...standalone, viewId: "" }]);
  await assert.rejects(client.getDatabaseEntity("None"), /none found/);
  await assert.rejects(client.getDatabaseEntity("Standalone"), /no view/);
  await assert.rejects(client.resolveDatabaseAlias(" "), /non-empty/);
  client.listAllDatabases.mockResolvedValueOnce({ success: false });
  assert.equal((await client.resolveDatabaseAlias("Orders")).found, false);
  request.mockRejectedValueOnce("offline");
  await assert.rejects(client.addDatabaseRow("Orders", { dashboardId: "d" }), /default view: offline/);
  request.mockResolvedValueOnce({ data: { ...table, views: [] } });
  await assert.rejects(client.addDatabaseRow("Orders", { dashboardId: "d" }), /no views/);
  await assert.rejects(client.addDatabaseRow("Orders", { databaseId: "missing" }), /not found/);
  await assert.rejects(client.addDatabaseRow("unknown"), /Could not resolve/);
  await assert.rejects(
    client.addDatabaseRow("Orders", { dashboardId: "d", viewId: "v", values: { Name: "one", name: "two" } }),
    /assigned more than once/,
  );
  await assert.rejects(client.addDatabaseRow("Standalone", { viewId: "v" }), /does not belong/);
  assert.equal(client.batchPutDashboardData.mock.calls.length, 0);
  const add = (name, options) => client.addDatabaseRow(name, { rowUuid: "row", ...options });
  for (const options of [{ dashboardId: "d" }, { databaseId: "db" }, { databaseId: "db", viewId: "v" }, {}]) {
    const result = await add("Orders", options);
    assert.equal(result.viewId, "v");
    assert.equal(result.dashboardId, "d");
  }
  assert.equal((await add("Standalone", {})).viewId, "sv");
  assert.equal((await add("Standalone", { viewId: "sv" })).viewId, "sv");
  client.batchPutDashboardData.mockResolvedValueOnce(undefined);
  await assert.rejects(add("Orders", {}), /Row creation unconfirmed.*row/);
});
it("validates multi-value filters and keeps an omitted query read-only", () => {
  assert.deepEqual(dataQuery(), { exclude_async_items: true });
  for (const operator of ["has_any_of", "has_none_of"]) {
    const query = (value) => dataQuery({ filters: { conditions: [{ key: "options", operator, value }] } });
    for (const invalid of [[], "one"]) assert.throws(() => query(invalid), /nonempty array/);
    assert.deepEqual(JSON.parse(query(["one", "two"]).filters).conditions[0].value, ["one", "two"]);
  }
});

it("checks a raw batch receipt against both the requested dashboard and the changed rows", async () => {
  const { client, request } = fixture();
  const row = { root_index_value: "abc", values: [{ item_key: "name", value: "Test" }] };
  const cell = { dashboard_id: "d", root_index_value: "abc" };
  request
    .mockResolvedValueOnce([cell])
    .mockResolvedValueOnce([{ ...cell, dashboard_id: "other" }])
    .mockResolvedValueOnce([{ ...cell, root_index_value: "other" }]);
  const batch = () => client.batchPutDashboardData("d", "v", [row]);
  assert.deepEqual((await batch()).data, [cell]);
  for (let i = 0; i < 2; i++) await assert.rejects(batch(), /Inconsistent dashboard or row IDs/);
  assert.equal(request.mock.calls.length, 3);
});

it("preserves database names during metadata-only changes and handles tables without a view", async () => {
  const { client, last } = fixture();
  await client.updateDatabase("db", { favorite: false });
  assert.deepEqual(last(), [root + "/databases/db", "PUT", { metadata: { favorite: false } }]);
  const partial = { global_id: "a", name: "Sales" };
  const data = [{ ...db, dashboards: [partial, { global_id: "child" }] }];
  const selection = resolveTable("a", data);
  assert.deepEqual(selection.views, []);
  assert.equal(selection.viewId, undefined);
  assert.deepEqual(selection.childTables, [{ dashboardId: "child", name: "Child Table", alias: "" }]);
  const empty = { global_id: "a", name: "Deals", views: [{ global_id: "first", name: "My view" }] };
  assert.equal(resolveTable("Deals Pipeline", [{ ...db, dashboards: [empty] }]).viewId, "first");
  client.dashboardCatalog = () => ({ dashboards: async () => ({ data: [partial] }) });
  assert.deepEqual(await client.listDatabases(), [
    { dashboardId: "a", databaseId: undefined, entity: "Sales", viewId: "", title: "Sales" },
  ]);
});

it("prefers IDs over aliases and refuses a choice between indistinguishable tables or views", () => {
  const sales = {
    ...table,
    global_id: "sale",
    name: "Deals",
    root_entity: "deal",
    views: [
      { global_id: "all", type: "grid" },
      { global_id: "kan", type: "kanban" },
    ],
  };
  const data = [{ ...db, dashboards: [table, sales] }];
  assert.equal(resolveTable("d", data).viewId, "v");
  assert.equal(resolveTable("other", data).viewId, "other");
  assert.equal(resolveTable("order", data).dashboardId, "d");
  assert.equal(resolveTable("Deals Pipeline", data).viewId, "kan");
  assert.equal(resolveTable("Deals All", data).viewId, "all");
  assert.equal(resolveTable("All", data).viewId, "all"); // ID wins over a name on another table.
  assert.equal(resolveTable("All", [db]).viewId, "v");
  assert.equal(resolveTable("db", [{ ...db, dashboards: [table] }]).databaseId, "db");
  assert.equal(resolveTable("Demo", [{ ...db, dashboards: [table] }]).databaseId, "db");
  assert.throws(() => resolveTable("Demo", data), /ambiguous/);
  assert.throws(() => resolveTable("", data), /non-empty/);
  const double = { ...sales, views: [...sales.views, { global_id: "kan2", type: "kanban" }] };
  assert.throws(() => resolveTable("Deals Pipeline", [{ ...db, dashboards: [double] }]), /ambiguous/);
  assert.equal(resolveTable("x", [{ ...db, dashboards: null }]).found, false);
  const t = { dashboardId: "d", entity: "a" };
  assert.throws(() => uniqueTable("", [t]), /non-empty/);
  assert.throws(() => uniqueTable("a", [t, { ...t, dashboardId: "two" }]), /ambiguous/);
  assert.equal(uniqueTable("d", [t]), t);
});
