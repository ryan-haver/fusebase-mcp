import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { readViewSchema } from "../../src/dashboard-reads.js";
import { startServer } from "./helpers/server.js";

afterEach(() => vi.unstubAllGlobals());
const original = {
  version: 9,
  layout: { rows: true },
  items: [
    { key: "name", name: "Name", metadata: { other: "preserve" }, source: { custom_type: "string" }, extension: { data: 123 } },
    { key: "memo", name: "Memo", source: { custom_type: "string" } },
  ],
};
let number = 0;
function fixture(schema: unknown = original, failWrite = false) {
  let state = structuredClone(schema);
  const methods: string[] = [];
  const host = `edit-${number++}.example.invalid`;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    methods.push(method);
    if (method === "PUT") {
      if (failWrite) return Response.json({ success: false, message: "rejected" });
      state = JSON.parse(String(init.body)).schema;
      return Response.json({ success: true, data: {} });
    }
    if (method === "POST") return Response.json({ data: { global_id: "created-relation-id" } });
    return Response.json({ success: true, data: { schema: state } });
  }));
  const create = () => new FusebaseClient({ host, orgId: "org", autoRefresh: false, cookie: "test" });
  return { client: create(), create, methods, state: () => state };
}

describe("view schema writes", () => {
  it.each([{}, { items: null }, { items: [null] }, { items: [{ name: "A" }] }, { items: [{ key: "a" }, { key: "a" }] }])(
    "sends no update on invalid schema %#", async schema => {
      const { client, methods } = fixture(schema);
      await expect(client.addDatabaseColumn("d", "v", "New", "string")).rejects.toThrow();
      expect(methods).toEqual(["GET"]);
    },
  );

  it("preserves schema, layout, unknown item fields and existing column metadata", async () => {
    const { client, state } = fixture();
    await client.setColumnWidth("d", "v", "name", 250);
    const expected = structuredClone(original);
    Object.assign(expected.items[0].metadata!, { width: 250 });
    expect(state()).toEqual(expected);
  });

  it("serializes a read-modify-write across two clients of one tenant", async () => {
    const { client, create, methods, state } = fixture();
    await Promise.all([client.renameColumn("d", "v", "name", "Renamed"), create().reorderColumns("d", "v", ["memo"])]);
    expect(methods).toEqual(["GET", "PUT", "GET", "PUT"]);
    expect(state()).toMatchObject({ items: [{ key: "memo" }, { key: "name", name: "Renamed" }] });
  });

  it("does not ignore unknown or duplicate keys, or substitute another type", async () => {
    const { client, methods } = fixture();
    await expect(client.reorderColumns("d", "v", ["name", "name"])).rejects.toThrow(/duplicates/);
    await expect(client.reorderColumns("d", "v", ["missing"])).rejects.toThrow(/missing/);
    await expect(client.addDatabaseColumn("d", "v", "New", "future-type")).rejects.toThrow(/Unsupported/);
    expect(methods).toEqual(["GET", "GET"]);
  });

  it("computes stable hashes across object key order but detects column order changes", () => {
    const hash = (schema: unknown) => readViewSchema({ schema }).schemaHash;
    const { version, layout, items } = original;
    expect(hash({ items, layout, version })).toBe(hash(original));
    expect(hash({ items: [...items].reverse(), layout, version })).not.toBe(hash(original));
  });

  it("refuses stale MCP edits and keeps the original array text format by default", async () => {
    const { client, methods } = fixture();
    const session = await startServer(client, { tier: "all" });
    try {
      const args = { dashboardId: "d", viewId: "v" };
      const result = await session.mcp.callTool({ name: "get_database_schema", arguments: args });
      const first = Array.isArray(result.content) ? result.content[0] : undefined;
      expect(Array.isArray(JSON.parse(first?.type === "text" ? first.text : ""))).toBe(true);
      const { schemaHash } = JSON.parse((await session.callText("get_database_schema", { ...args, includeHash: true })).text);
      expect(schemaHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.structuredContent).toMatchObject({ schemaHash });
      const update = { ...args, columnKey: "memo", expectedSchemaHash: schemaHash };
      expect((await session.callText("rename_database_column", { ...update, newName: "Updated" })).isError).toBe(false);
      expect((await session.callText("delete_database_column", update)).text).toMatch(/schema has changed/);
      expect(methods.filter(m => m === "PUT")).toHaveLength(1);
    } finally { await session.close(); }
  });

  it("reports server-side failure and releases the lock for a subsequent read", async () => {
    const { client, methods } = fixture(original, true);
    await expect(client.renameColumn("d", "v", "name", "Rename")).rejects.toThrow(/declined.*rejected/i);
    await expect(client.deleteDatabaseColumn("d", "v", "unknown")).rejects.toThrow(/missing/);
    expect(methods).toEqual(["GET", "PUT", "GET"]);
  });

  it("surfaces the relation id when the linking column could not be created", async () => {
    const { client, methods } = fixture(original, true);
    await expect(client.addRelationColumn("d", "v", "Link", "other", "other-view")).rejects.toThrow(/created-relation-id/);
    expect(methods).toEqual(["GET", "GET", "POST", "PUT"]);
  });
});
