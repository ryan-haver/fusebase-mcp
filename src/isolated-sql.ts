import { z } from "zod";
import { gateItem, gateList, gatePayload, type FusebaseGateBridge } from "./gate-bridge.js";

const row = z.record(z.string(), z.unknown());
const count = z.number().int().nonnegative();
const columnName = z.string().trim().min(1);
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const sqlFilter = z.discriminatedUnion("operator", [
  z.strictObject({ column: columnName, operator: z.enum(["is_null", "is_not_null"]) }),
  z.strictObject({ column: columnName, operator: z.literal("in"), value: z.array(scalar).min(1) }),
  z.strictObject({ column: columnName, operator: z.enum(["like", "ilike"]), value: z.string() }),
  z.strictObject({ column: columnName, operator: z.enum(["eq", "ne", "gt", "gte", "lt", "lte"]), value: scalar }),
]);
export const sqlFilterFields = {
  where: z.record(z.string().min(1), scalar.nullable()).optional()
    .describe("Column values to match exactly. Use null to match an empty SQL value."),
  filters: z.array(sqlFilter).min(1).optional()
    .describe("Gate only. Conditions by column and operator. Supply value for comparisons or in. Omit value for is_null and is_not_null. Use instead of where."),
};
export type SqlConditions = { where?: Record<string, unknown>; filters?: Array<z.infer<typeof sqlFilter>> };

export function gateFilters({ where, filters }: SqlConditions) {
  if (filters && where) throw new Error("Choose either where or filters.");
  if (filters) return z.array(sqlFilter).min(1).parse(filters);
  if (!where) return null;
  return Object.entries(where).map(([column, value]) => sqlFilter.parse(
    value === null ? { column, operator: "is_null" } : { column, operator: "eq", value },
  ));
}

const sqlResult = z.looseObject({ rows: z.array(row), rowCount: count.optional() });
const table = z.looseObject({ tableName: z.string().min(1), schemaName: z.string().optional(), schema: z.string().optional() });
const store = z.looseObject({
  globalId: z.string().min(1).optional(), id: z.string().min(1).optional(),
  alias: z.string(), engine: z.string(), storeType: z.string(),
});
const journal = z.looseObject({
  canApply: z.boolean(), isDrifted: z.boolean(), requiresBaselineAdoption: z.boolean(),
  appliedCount: count, pendingCount: count, currentVersion: count.nullish(),
  appliedMigrations: z.array(z.looseObject({ version: count, checksum: z.string().min(1) })),
});
const migrationResult = z.looseObject({
  appliedCount: count, appliedVersions: z.array(count), status: row,
  checkpointRevision: row.nullish(), dryRun: z.boolean().nullish(),
});

export const migrationBundle = z.strictObject({
  bundleVersion: z.string().nullish(),
  migrations: z.array(z.strictObject({
    version: z.number().int().positive(), name: z.string().trim().min(1),
    checksum: z.string().trim().min(1), sql: z.string().refine(value => Boolean(value.trim()), "Migration SQL must be nonempty"),
  })),
}).refine(bundle => bundle.migrations.every((entry, i, all) => i === 0 || entry.version > all[i - 1].version),
  "Migration versions must be unique positive integers in increasing order.");

export interface MigrationLock {
  expectedLastAppliedVersion?: number | null;
  expectedLastAppliedChecksum?: string | null;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(`Gate ${operation} returned an invalid response. Verify any write before retrying.`);
  return result.data;
}

function normalizeStore(value: unknown) {
  const parsed = parse(store, value, "isolated store");
  const id = parsed.globalId ?? parsed.id;
  if (!id) throw new Error("Gate returned a store without an identifier.");
  return { ...parsed, id };
}

/** Project only the stage, schema and sizing fields callers need. No binding or provisioning metadata. */
const stageInfo = z.object({
  globalId: z.string().min(1), storeGlobalId: z.string().min(1), stage: z.enum(["dev", "prod"]),
  status: z.string(), createdAt: z.string(), updatedAt: z.string(),
});
const columnInfo = z.object({
  columnName: z.string().min(1), dataType: z.string(), isNullable: z.boolean(), ordinalPosition: count,
  defaultValue: z.string().nullish(), udtName: z.string().nullish(),
});
const tableInfo = z.object({ schemaName: z.string(), tableName: z.string().min(1), columns: z.array(columnInfo) });
const stageStats = z.object({
  databaseName: z.string(), schemaName: z.string(), totalRowCount: count, tableCount: count, totalBytes: count.nullish(),
  tables: z.array(tableInfo.extend({ tableType: z.string(), rowCount: count, totalBytes: count.nullish() })),
});

const revision = z.object({
  globalId: z.string().min(1), storeGlobalId: z.string().min(1), stage: z.enum(["dev", "prod"]),
  kind: z.enum(["checkpoint", "promotion"]), revisionNumber: count,
  createdAt: z.string(), updatedAt: z.string(), label: z.string().nullish(),
  snapshotRef: z.string().nullish(),
}).transform(({ snapshotRef, ...fields }) => ({ ...fields, hasSnapshot: Boolean(snapshotRef) }));

function checkedRevision(value: unknown, storeId: string, stage: "dev" | "prod") {
  const parsed = revision.safeParse(value);
  if (!parsed.success || parsed.data.storeGlobalId !== storeId || parsed.data.stage !== stage) {
    throw new Error("Gate returned an invalid or mismatched revision. Verify the stage history before retrying.");
  }
  return parsed.data;
}

export async function checkpointStore(
  bridge: Pick<FusebaseGateBridge, "toolCall"> | undefined, orgId: string, storeId: string, stage: "dev" | "prod", label: string,
) {
  if (!bridge) throw new Error("Creating an isolated store checkpoint requires Gate.");
  const result = await bridge.toolCall("createIsolatedStoreCheckpoint", {
    orgId, storeId, stage, body: { label },
  }, "gate", { applyDefaults: false });
  const created = checkedRevision(gatePayload(result).revision, storeId, stage);
  if (created.kind !== "checkpoint") throw new Error("A checkpoint was not confirmed. Inspect list_isolated_store_revisions before retrying.");
  return { storeId, stage, revision: created };
}

type Inspection =
  | { type: "stages" }
  | { type: "count"; stage: "dev" | "prod"; tableName: string; conditions: SqlConditions }
  | { type: "revisions"; stage: "dev" | "prod"; limit: number; offset: number }
  | { type: "table"; stage: "dev" | "prod"; tableName: string }
  | { type: "stats"; stage: "dev" | "prod"; includeColumns: boolean };

export async function inspectSqlStore(
  bridge: Pick<FusebaseGateBridge, "toolCall"> | undefined, orgId: string, storeId: string, inspection: Inspection,
) {
  if (!bridge) throw new Error("Inspecting an isolated store requires a Gate token.");
  const call = (op: string, args = {}) => bridge.toolCall(op, { orgId, storeId, ...args }, "gate", { applyDefaults: false });
  if (inspection.type === "stages") {
    const op = "listIsolatedStoreStages";
    const stages = parse(z.array(stageInfo), gateList(await call(op), "stages", op), op);
    if (stages.some(entry => entry.storeGlobalId !== storeId)) throw new Error("Gate returned a stage for a different store.");
    return { storeId, stages };
  }
  const { stage } = inspection;
  if (inspection.type === "revisions") {
    const { offset, limit } = inspection;
    const op = "listIsolatedStoreRevisions";
    const revisions = gateList(await call(op, { stage }), "revisions", op)
      .map(entry => checkedRevision(entry, storeId, stage))
      .sort((a, b) => b.revisionNumber - a.revisionNumber);
    if (new Set(revisions.map(item => item.globalId)).size !== revisions.length) {
      throw new Error("Duplicate revisions returned. Refresh the stage history before continuing.");
    }
    return {
      storeId, stage, revisions: revisions.slice(offset, offset + limit), total: revisions.length,
      nextOffset: offset + limit < revisions.length ? offset + limit : null,
    };
  }
  if (inspection.type === "count") {
    const { tableName, conditions } = inspection;
    const op = "countIsolatedStoreSqlRows";
    const result = await call(op, { stage, body: { tableName, filters: gateFilters(conditions) } });
    return { storeId, stage, tableName, count: parse(count, gatePayload(result).count, op) };
  }
  if (inspection.type === "table") {
    const { tableName } = inspection;
    const op = "describeIsolatedStoreSqlTable";
    const table = parse(tableInfo, gatePayload(await call(op, { stage, tableName })).table, op);
    if (table.tableName !== tableName) throw new Error("Gate returned a different table than requested.");
    return { storeId, stage, ...table };
  }
  const op = "getIsolatedStoreSqlStats";
  const stats = parse(stageStats, gatePayload(await call(op, { stage })), op);
  if (stats.tableCount !== stats.tables.length) throw new Error("Gate returned an incomplete table summary.");
  const tables = stats.tables.map(({ columns, ...entry }) => ({
    ...entry, columnCount: columns.length, ...(inspection.includeColumns ? { columns } : {}),
  }));
  return { storeId, stage, ...stats, tables };
}

export function sqlStores(value: unknown) {
  return gateList(value, "stores", "listIsolatedStores").map(normalizeStore);
}

export function sqlStore(value: unknown) {
  return normalizeStore(gateItem(value, "store") ?? gatePayload(value));
}

export function sqlTables(value: unknown) {
  return parse(z.array(table), gateList(value, "tables", "listIsolatedStoreSqlTables"), "listIsolatedStoreSqlTables")
    .map(entry => ({ ...entry, schema: entry.schemaName ?? entry.schema }));
}

export function sqlQuery(value: unknown) {
  return parse(sqlResult, gateItem(value, "result") ?? gatePayload(value), "queryIsolatedStoreSql");
}

export function sqlExecution(value: unknown) {
  return parse(z.looseObject({ rowCount: count, message: z.string().optional() }),
    gateItem(value, "result") ?? gatePayload(value), "executeIsolatedStoreSql");
}

export function sqlSelection(value: unknown, offset: number, limit: number) {
  const result = parse(sqlResult.extend({
    page: z.looseObject({ limit: count.positive(), offset: count, rowCount: count }).optional(),
    total: count.optional(),
  }), gatePayload(value), "selectIsolatedStoreSqlRows");
  const { page } = result;
  if (result.rows.length > limit || (page && (page.offset !== offset || page.rowCount !== result.rows.length || page.rowCount > page.limit))) {
    throw new Error("Unexpected SQL page metadata. Verify the offset and limit before continuing.");
  }
  if (!page) return { ...result, nextOffset: result.rows.length < limit ? null : offset + limit };
  // Gate's rowCount is the size of this page, not the total size of the table.
  const nextOffset = result.rows.length === page.limit ? page.offset + page.limit : null;
  return { ...result, nextOffset };
}

export function sqlInsert(value: unknown, expected: number) {
  const result = parse(z.looseObject({ rowCount: count, rows: z.array(row) }), gatePayload(value), "insert");
  if (result.rowCount !== expected) {
    throw new Error(`Gate reported ${result.rowCount} inserted rows out of ${expected}. Verify stored rows before retrying.`);
  }
  return { ...result, success: true, insertedCount: result.rowCount, ...(expected === 1 ? { row: result.rows[0] } : {}) };
}

export function checkRows(rows: Array<Record<string, unknown>>) {
  const keys = Object.keys(rows[0] ?? {});
  if (!keys.length || rows.some(item => Object.keys(item).length !== keys.length || keys.some(key => !Object.hasOwn(item, key)))) {
    throw new Error("Provide one or more nonempty rows with the same columns in every row.");
  }
  if (rows.length * keys.length > 65535) throw new Error("Too many values for one insert. Split this batch into smaller groups.");
}

export function migrationStatus(value: unknown) {
  const state = parse(journal, gatePayload(value), "getIsolatedStoreSqlMigrationStatus");
  const last = state.appliedMigrations.reduce<typeof state.appliedMigrations[number] | undefined>(
    (latest, entry) => !latest || entry.version > latest.version ? entry : latest, undefined,
  );
  if (state.appliedCount !== state.appliedMigrations.length ||
      (state.currentVersion != null && state.currentVersion !== (last?.version ?? 0))) {
    throw new Error("The migration history is incomplete. Read the complete journal before applying changes.");
  }
  return {
    ...state,
    expectedLastAppliedVersion: last?.version ?? null,
    expectedLastAppliedChecksum: last?.checksum ?? null,
  };
}

export function migrationReceipt(value: unknown) {
  return parse(migrationResult, gatePayload(value), "applyIsolatedStoreSqlMigrations");
}
