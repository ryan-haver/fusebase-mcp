/** Assert requests at the Gate boundary without contacting a real store or issuing credentials. */
import { it, vi, afterEach, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { FusebaseClient } from "../../src/client.js";
import { checkRows, gateFilters, sqlSelection, sqlInsert } from "../../src/isolated-sql.js";

const orgId = "org";
const storeId = "s/1";
const stage = "dev";
const scope = { orgId, storeId, stage };
const bundle = { migrations: [{ version: 1, name: "demo", sql: "SELECT 1", checksum: "sample" }] };
const table = "sample";
const row = { id: "r" };
const rows = [row, { id: "b" }];
const config = { alias: "qa", engine: "postgres", storeType: "sql" };
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw Error("Offline only");
  });
});
afterEach(() => vi.unstubAllGlobals());
function fixture(withGate = true) {
  const toolCall = vi.fn();
  const whoami = vi.fn();
  const getIdentity = vi.fn(async () => ({ orgId }));
  const gateBridge = withGate ? { hasGate: true, isConfigured: true, toolCall, getIdentity, whoami } : undefined;
  const client = new FusebaseClient({ host: "example.invalid", orgId, autoRefresh: false, gateBridge });
  const request = vi.fn();
  client.request = request;
  const calls = () =>
    request.mock.calls.map(([url, opts = {}]) => [url, opts.method ?? "GET", opts.body ? JSON.parse(opts.body) : null]);
  return { client, toolCall, getIdentity, whoami, request, calls };
}

it("scopes management requests to one verified organization and preserves explicit restrictions", async () => {
  const { client, toolCall, getIdentity, whoami, request } = fixture();
  const base = { name: "fixture", permissions: ["notes.read"] };
  for (const identity of [{}, { orgId: " " }, { orgId: "other" }]) {
    getIdentity.mockResolvedValueOnce(identity);
    await assert.rejects(client.createToken(base), /verify the target organization/);
  }
  assert.equal(toolCall.mock.calls.length, 0);
  await assert.rejects(
    client.createToken({ ...base, scopes: [{ scope_type: "org", scope_id: "other" }] }),
    /scope differs/,
  );
  assert.equal(toolCall.mock.calls.length, 0);
  const explicit = {
    ...base,
    scopes: [{ scope_type: "client", scope_id: "app" }],
    resource_scope: { allow: [{ resource_type: "workspace", ids: ["w"] }] },
    expires_at: "2030-01-01T00:00:00Z",
  };
  await client.createToken(base);
  await client.createToken(explicit);
  await client.listTokens();
  await client.listTokens({ include_expired: true });
  await client.getToken("t");
  await client.revokeToken("t");
  await client.listPermissionCatalog();
  await client.resolveOperationPermissions(["getWorkspaceNote"]);
  await client.gateWhoami("gate");
  assert.deepEqual(toolCall.mock.calls, [
    [
      "createToken",
      {
        body: {
          ...base,
          scopes: [{ scope_type: "org", scope_id: orgId }],
          resource_scope: { allow: [{ resource_type: "org", ids: [orgId] }] },
          expires_at: null,
        },
      },
    ],
    ["createToken", { body: explicit }],
    ["listTokens", {}],
    ["listTokens", { include_expired: true }],
    ["getToken", { tokenId: "t" }],
    ["revokeToken", { tokenId: "t" }],
    ["listPermissionCatalog", {}],
    ["resolveOperationPermissions", { body: { operations: ["getWorkspaceNote"] } }, "gate", { applyDefaults: false }],
  ]);
  assert.deepEqual(whoami.mock.calls, [["gate"]]);
  assert.equal(request.mock.calls.length, 0);
});
it("never switches to the web route for Gate-only management", async () => {
  const { client, request } = fixture(false);
  for (const [method, arg] of [
    ["listTokens"],
    ["createToken", {}],
    ["getToken", "t"],
    ["revokeToken", "t"],
    ["listPermissionCatalog"],
    ["resolveOperationPermissions", ["op"]],
    ["gateWhoami"],
  ]) {
    await assert.rejects(client[method](arg), /Gate/);
  }
  assert.equal(request.mock.calls.length, 0);
});

it("normalizes store IDs and table metadata and refuses malformed results", async () => {
  const { client, toolCall } = fixture();
  toolCall
    .mockResolvedValueOnce({ stores: [{ globalId: "s", ...config }] })
    .mockResolvedValueOnce({ stores: [{ id: "s", ...config }] });
  assert.equal((await client.listIsolatedStores())[0].id, "s");
  assert.equal((await client.listIsolatedStores("other"))[0].id, "s");
  assert.deepEqual(toolCall.mock.calls, [
    ["listIsolatedStores", { orgId }],
    ["listIsolatedStores", { orgId: "other" }],
  ]);
  toolCall.mockResolvedValueOnce({ stores: [config] });
  await assert.rejects(client.listIsolatedStores(), /identifier/);
  toolCall.mockResolvedValueOnce({
    tables: [
      { schemaName: "a", tableName: "one" },
      { schema: "b", tableName: "two" },
    ],
  });
  const tables = await client.listIsolatedStoreSqlTables(storeId, stage);
  assert.deepEqual(
    tables.map((t) => t.schema),
    ["a", "b"],
  );
  assert.deepEqual(toolCall.mock.calls.at(-1), ["listIsolatedStoreSqlTables", scope]);
  for (const input of [{ sourceType: "app" }, { sourceId: "id" }])
    await assert.rejects(client.createIsolatedStore("qa", input), /together/);
  assert.equal(toolCall.mock.calls.length, 4);
});

it("retains filter operators and ordering and checks page bounds before offering a cursor", async () => {
  const { client, toolCall } = fixture();
  const filters = [{ column: "id", operator: "in", value: ["r", "b"] }];
  for (const order of [[""], ["id backwards"], ["id ASC extra"]]) {
    await assert.rejects(client.selectIsolatedStoreSqlRows(storeId, table, { order }), /ASC or DESC/);
  }
  assert.equal(toolCall.mock.calls.length, 0);
  toolCall.mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: [row] });
  const options = { stage, filters, order: ["id DESC", " name "], limit: 2, offset: 4 };
  const result = await client.selectIsolatedStoreSqlRows(storeId, table, options);
  assert.equal(result.nextOffset, 6);
  assert.deepEqual(toolCall.mock.calls[0], [
    "selectIsolatedStoreSqlRows",
    {
      ...scope,
      body: {
        tableName: table,
        filters,
        limit: 2,
        offset: 4,
        sort: [
          { column: "id", direction: "desc" },
          { column: "name", direction: "asc" },
        ],
      },
    },
  ]);
  assert.equal((await client.selectIsolatedStoreSqlRows(storeId, table)).nextOffset, null);
  assert.deepEqual(toolCall.mock.calls[1][1], {
    ...scope,
    stage: "prod",
    body: { tableName: table, filters: null, sort: null, limit: 100, offset: 0 },
  });
  assert.deepEqual(gateFilters({ where: { id: 1, deleted: null } }), [
    { column: "id", operator: "eq", value: 1 },
    { column: "deleted", operator: "is_null" },
  ]);
  for (const [limit, offset, rowCount] of [
    [1, 0, 2],
    [2, 0, 1],
    [2, 1, 2],
  ])
    assert.throws(() => sqlSelection({ rows, page: { limit, offset, rowCount } }, 0, 2), /Unexpected SQL page/);
  assert.throws(() => sqlSelection({ rows }, 0, 1), /Unexpected SQL page/);
  assert.equal(sqlSelection({ rows, page: { limit: 3, offset: 2, rowCount: 2 } }, 2, 3).nextOffset, null);
  assert.throws(() => checkRows(Array(32768).fill({ id: 1, name: "test" })), /Split this batch/);
  assert.throws(() => sqlInsert({ rows, rowCount: 1 }, 2), /1 inserted rows out of 2/);
});

it("keeps web store requests on their selected stage and rejects unconfirmed writes", async () => {
  const { client, calls, request } = fixture(false);
  const gate = "/v4/api/proxy/gate-service/v1";
  const stores = gate + "/orgs/org/isolated-stores";
  const base = gate + "/isolated-stores/s%2F1/sql/";
  const sql = "SELECT 1";
  const params = [];
  const lock = { expectedLastAppliedVersion: 1 };
  await assert.rejects(client.executeIsolatedStoreSql(storeId, sql, params, stage), /confirm/);
  await assert.rejects(client.selectIsolatedStoreSqlRows(storeId, table, { filters: [] }), /Gate/);
  await assert.rejects(client.getIsolatedStoreSqlMigrationStatus(storeId, bundle, stage), /Gate/);
  await assert.rejects(client.applyIsolatedStoreSqlMigrations(storeId, bundle, stage, false), /confirm/);
  await assert.rejects(client.applyIsolatedStoreSqlMigrations(storeId, bundle, stage, false, true), /Gate/);
  await assert.rejects(client.applyIsolatedStoreSqlMigrations(storeId, bundle, stage, true, false, lock), /Gate/);
  await assert.rejects(
    client.applyIsolatedStoreSqlMigrations(storeId, bundle, stage, true, false, {
      expectedLastAppliedChecksum: "sample",
    }),
    /Gate/,
  );
  assert.equal(request.mock.calls.length, 0);
  await client.listIsolatedStores();
  await client.createIsolatedStore(config.alias);
  await client.createIsolatedStore(config.alias, { ...config, sourceType: "app", sourceId: "a" });
  await client.queryIsolatedStoreSql(storeId, sql, params, stage);
  await client.executeIsolatedStoreSql(storeId, sql, params, stage, true);
  await client.listIsolatedStoreSqlTables(storeId, stage);
  await client.selectIsolatedStoreSqlRows(storeId, table, {
    where: row,
    order: ["id DESC"],
    offset: 3,
    limit: 8,
    stage,
  });
  await client.selectIsolatedStoreSqlRows(storeId, table);
  await client.insertIsolatedStoreSqlRow(storeId, table, row, stage);
  await client.batchInsertIsolatedStoreSqlRows(storeId, table, rows, stage);
  await client.applyIsolatedStoreSqlMigrations(storeId, bundle, stage);
  assert.deepEqual(calls(), [
    [stores, "GET", null],
    [stores, "POST", { ...config, source: { sourceType: "org", sourceId: orgId } }],
    [stores, "POST", { ...config, source: { sourceType: "app", sourceId: "a" } }],
    [base + "query", "POST", { sql, params, stage }],
    [base + "execute", "POST", { sql, params, stage }],
    [base + "tables?stage=dev", "GET", null],
    [base + "select", "POST", { table, where: row, order: ["id DESC"], offset: 3, limit: 8, stage }],
    [base + "select", "POST", { table, offset: 0, limit: 100, stage: "prod" }],
    [base + "insert", "POST", { table, row, stage }],
    [base + "batch-insert", "POST", { table, rows, stage }],
    [base + "migrations/apply", "POST", { bundle, stage, dryRun: true }],
  ]);
});
