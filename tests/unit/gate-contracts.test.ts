/**
 * COR-24: Gate tool_call arguments must follow the Gate SDK contracts
 * (apps/client-portal-dashboard/vendor/fusebase-gate-sdk): path params at the top level,
 * request fields inside `body`. Found live — createIsolatedStore was rejected with
 * "Unrecognized keys: alias, engine, storeType, source".
 */
import { describe, expect, it, vi } from "vitest";
import type { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { startServer } from "./helpers/server.js";
import { FusebaseClient } from "../../src/client.js";

function clientWithBridge(scopes: Array<{ scope_type: string; scope_id: string }> = []) {
  const toolCall = vi.fn(async (operation: string): Promise<unknown> => {
    if (operation === "executeIsolatedStoreSql") return { data: { result: { rowCount: 1 } } };
    if (operation === "applyIsolatedStoreSqlMigrations") return { data: { appliedCount: 0, appliedVersions: [], status: {} } };
    return { data: { store: { globalId: "s1", alias: "store", engine: "postgres", storeType: "sql" } } };
  });
  const whoami = vi.fn(async () => ({ auth: { scopes } }));
  const bridge = { hasGate: true, isConfigured: true, getIdentity: async () => ({ orgId: "org1" }), toolCall, whoami };
  const client = new FusebaseClient({ host: "unit-test.invalid", orgId: "org1", autoRefresh: false, gateBridge: bridge as unknown as FusebaseGateBridge });
  return { client, toolCall };
}

describe("Gate isolated-store contracts (COR-24)", () => {
  it("createIsolatedStore puts the store fields in body", async () => {
    const { client, toolCall } = clientWithBridge();
    await client.createIsolatedStore("qa-store");
    expect(toolCall).toHaveBeenCalledWith("createIsolatedStore", {
      orgId: "org1",
      body: { alias: "qa-store", storeType: "sql", engine: "postgres", source: { sourceType: "org", sourceId: "org1" } },
    });
  });

  // Live: "Token-managed isolated stores must use sourceType 'app'".
  it("defaults the store source to the token's app scope when one exists", async () => {
    const { client, toolCall } = clientWithBridge([
      { scope_type: "org", scope_id: "org1" },
      { scope_type: "client", scope_id: "app123" },
    ]);
    await client.createIsolatedStore("qa-store");
    expect(toolCall).toHaveBeenCalledWith("createIsolatedStore", expect.objectContaining({
      body: expect.objectContaining({ source: { sourceType: "app", sourceId: "app123" } }),
    }));
  });

  it("applyIsolatedStoreSqlMigrations puts bundle and dryRun in body, stage in the path", async () => {
    const { client, toolCall } = clientWithBridge();
    const bundle = { bundleVersion: "1", migrations: [] };
    await client.applyIsolatedStoreSqlMigrations("store1", bundle, "dev", true);
    expect(toolCall).toHaveBeenCalledWith("applyIsolatedStoreSqlMigrations", {
      orgId: "org1",
      storeId: "store1",
      stage: "dev",
      body: { bundle, dryRun: true },
    });
  });

  it("forwards explicit dangerous-operation confirmation at the argument root", async () => {
    const { client, toolCall } = clientWithBridge();
    const bundle = { migrations: [] };
    await client.applyIsolatedStoreSqlMigrations("store1", bundle, "dev", true, true);
    expect(toolCall).toHaveBeenLastCalledWith("applyIsolatedStoreSqlMigrations", {
      orgId: "org1", storeId: "store1", stage: "dev", confirm: true, body: { bundle, dryRun: true },
    });
    await client.executeIsolatedStoreSql("store1", "DELETE FROM qa WHERE id = $1", ["run1"], "dev", true);
    expect(toolCall).toHaveBeenLastCalledWith("executeIsolatedStoreSql", {
      orgId: "org1", storeId: "store1", stage: "dev", confirm: true, body: { sql: "DELETE FROM qa WHERE id = $1", params: ["run1"] },
    });
    await client.executeIsolatedStoreSql("store1", "DELETE FROM qa WHERE id = $1", ["run1"], "dev");
    expect(toolCall).toHaveBeenLastCalledWith("executeIsolatedStoreSql", {
      orgId: "org1", storeId: "store1", stage: "dev", body: { sql: "DELETE FROM qa WHERE id = $1", params: ["run1"] },
    });
  });

  it("unwraps current Gate SQL results so callers receive rows and rowCount", async () => {
    const { client, toolCall } = clientWithBridge();
    const query = { command: "SELECT", rows: [{ n: 3 }], rowCount: 1, columns: ["n"] };
    const execute = { command: "DELETE", rows: [], rowCount: 3, columns: [] };
    toolCall.mockResolvedValueOnce({ data: { result: query } });
    expect(await client.queryIsolatedStoreSql("store1", "SELECT 3 AS n", [], "dev")).toEqual(query);
    toolCall.mockResolvedValueOnce({ data: { result: execute } });
    expect(await client.executeIsolatedStoreSql("store1", "DELETE FROM qa WHERE run_id = $1", ["run1"], "dev", true)).toEqual(execute);
    toolCall.mockResolvedValueOnce({ data: query });
    expect(await client.queryIsolatedStoreSql("store1", "SELECT 3 AS n", [], "dev")).toEqual(query);
  });
});

const bundle = { migrations: [
  { version: 1, name: "initial", sql: "SELECT 1", checksum: "first" },
  { version: 2, name: "next", sql: "SELECT 2", checksum: "second" },
] };
const state = {
  isDrifted: false, canApply: true, requiresBaselineAdoption: false,
  pendingCount: 1, appliedCount: 1, currentVersion: 1,
  appliedMigrations: [{ version: 1, checksum: "first" }],
};

describe("Gate SQL receipts and migration approval", () => {
  it("uses real insert counts and checks same-column batches before contact", async () => {
    const { client, toolCall } = clientWithBridge();
    const row = { name: "one" };
    toolCall.mockResolvedValueOnce({ data: { rowCount: 1, rows: [row] } });
    expect(await client.insertIsolatedStoreSqlRow("s", "t", row, "dev")).toMatchObject({ success: true, row });
    const batch = [row, { name: "two" }];
    toolCall.mockResolvedValueOnce({ rowCount: 2, rows: batch });
    expect(await client.batchInsertIsolatedStoreSqlRows("s", "t", batch, "dev")).toMatchObject({ insertedCount: 2 });
    toolCall.mockResolvedValueOnce({ rowCount: 1, rows: [row] });
    await expect(client.batchInsertIsolatedStoreSqlRows("s", "t", batch, "dev")).rejects.toThrow(/Verify/);
    await expect(client.batchInsertIsolatedStoreSqlRows("s", "t", [row, { other: 1 }], "dev")).rejects.toThrow(/same columns/);
    expect(toolCall).toHaveBeenCalledTimes(3);
  });

  it("normalizes store identifiers, null filters and per-page counts", async () => {
    const { client, toolCall } = clientWithBridge();
    expect(await client.createIsolatedStore("store")).toMatchObject({ id: "s1", globalId: "s1" });
    toolCall.mockResolvedValueOnce({ data: { rows: [{ n: 1 }], page: { limit: 1, offset: 3, rowCount: 1 } } });
    const result = await client.selectIsolatedStoreSqlRows("s", "t", { limit: 1, offset: 3, where: { time: null } });
    expect(result).toMatchObject({ nextOffset: 4 });
    expect(result.total).toBeUndefined();
    expect(toolCall).toHaveBeenLastCalledWith("selectIsolatedStoreSqlRows", expect.objectContaining({
      body: expect.objectContaining({ filters: [{ column: "time", operator: "is_null" }] }),
    }));
  });

  it("does not choose an arbitrary application when the token has multiple scopes", async () => {
    const { client, toolCall } = clientWithBridge(["first", "second"].map(scope_id => ({ scope_type: "client", scope_id })));
    await expect(client.createIsolatedStore("s")).rejects.toThrow(/Multiple/);
    expect(toolCall).not.toHaveBeenCalled();
    await client.createIsolatedStore("s", { sourceType: "app", sourceId: "second" });
    expect(toolCall).toHaveBeenCalledOnce();
  });

  it("runs status first and pins a live apply to the exact journal entry", async () => {
    const { client, toolCall } = clientWithBridge();
    toolCall.mockResolvedValueOnce({ data: state });
    await client.applyIsolatedStoreSqlMigrations("s", bundle, "dev", false, true);
    expect(toolCall).toHaveBeenNthCalledWith(1, "getIsolatedStoreSqlMigrationStatus", { orgId: "org1", storeId: "s", stage: "dev", body: { bundle } });
    expect(toolCall).toHaveBeenNthCalledWith(2, "applyIsolatedStoreSqlMigrations", {
      orgId: "org1", storeId: "s", stage: "dev", confirm: true,
      body: { bundle, dryRun: false, expectedLastAppliedVersion: 1, expectedLastAppliedChecksum: "first" },
    });
  });

  it.each([{ isDrifted: true }, { canApply: false }, { requiresBaselineAdoption: true }, { appliedCount: 9 }])(
    "stops on an unsafe migration status %j", async change => {
      const { client, toolCall } = clientWithBridge();
      toolCall.mockResolvedValueOnce({ ...state, ...change });
      await expect(client.applyIsolatedStoreSqlMigrations("s", bundle, "dev", false, true)).rejects.toThrow(/journal/);
      expect(toolCall).toHaveBeenCalledOnce();
    });

  it("requires the expected version after review and refuses out-of-order entries", async () => {
    const { client, toolCall } = clientWithBridge();
    toolCall.mockResolvedValueOnce(state);
    await expect(client.applyIsolatedStoreSqlMigrations("s", bundle, "dev", false, true, { expectedLastAppliedVersion: null })).rejects.toThrow(/changed/);
    await expect(client.applyIsolatedStoreSqlMigrations("s", { migrations: [...bundle.migrations].reverse() }, "dev")).rejects.toThrow(/increasing/);
    expect(toolCall).toHaveBeenCalledOnce();
  });

  it("previews by default and requires explicit confirmation for actual execution in MCP", async () => {
    const { client, toolCall } = clientWithBridge();
    const session = await startServer(client, { tier: "all" });
    try {
      const args = { storeId: "s", stage: "dev", bundle };
      expect((await session.callText("apply_isolated_sql_migrations", args)).isError).toBe(false);
      expect(toolCall).toHaveBeenCalledWith("applyIsolatedStoreSqlMigrations", expect.objectContaining({ body: { bundle, dryRun: true } }));
      expect((await session.callText("apply_isolated_sql_migrations", { ...args, dryRun: false })).isError).toBe(true);
      expect((await session.callText("execute_isolated_sql", { storeId: "s", stage: "dev", sql: "SELECT 1" })).isError).toBe(true);
      expect(toolCall).toHaveBeenCalledOnce();
    } finally { await session.close(); }
  });
});
