import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { checkpointStore, inspectSqlStore, migrationBundle, sqlFilterFields } from "../isolated-sql.js";
import { jsonResult, errorResult, jsonResponse } from "./helpers.js";

export function registerFusebasePostgresqlGateIsolatedSqlStoresTools(server: McpServer, getClient: ClientProvider): void {
  // === FuseBase PostgreSQL (Gate Isolated SQL Stores) ===

  registerAnnotatedTool(server,
    "list_isolated_stores",
    "List all isolated PostgreSQL stores (databases) in the organization provisioned via FuseBase Gate.",
    {
      orgId: z.string().optional().describe("Organization ID (defaults to active org)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ orgId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.listIsolatedStores(orgId);
        return jsonResponse(result, "stores");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "create_isolated_store",
    "Provision a new isolated PostgreSQL database in the organization via FuseBase Gate.",
    {
      sourceType: z.string().trim().min(1).optional().describe("Store owner type, commonly app. Provide with sourceId."),
      sourceId: z.string().trim().min(1).optional().describe("Application identifier for tokens with multiple app scopes. Provide with sourceType."),
      alias: z.string().trim().min(1).describe("Database alias (identifier for app or workflow)"),
      engine: z.string().optional().default("postgres").describe("Database engine (default: 'postgres')"),
      storeType: z.string().optional().default("sql").describe("Store type (default: 'sql')"),
      orgId: z.string().optional().describe("Organization ID (defaults to active org)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ alias, engine, storeType, orgId, sourceType, sourceId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.createIsolatedStore(alias, { engine, storeType, orgId, sourceType, sourceId });
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "query_isolated_sql",
    "Execute a read-only SQL query (SELECT) against a FuseBase PostgreSQL Isolated Store. Runs inside a READ ONLY transaction.",
    {
      storeId: z.string().describe("Isolated store ID"),
      sql: z.string().describe("SQL query (e.g. 'SELECT * FROM users WHERE active = true')"),
      params: z.array(z.unknown()).optional().describe("Query parameters for parameterized query ($1, $2)"),
      stage: z.enum(["dev", "prod"]).optional().default("prod").describe("Database stage ('prod' or 'dev', default: 'prod')"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ storeId, sql, params, stage, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.queryIsolatedStoreSql(storeId, sql, params, stage);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "execute_isolated_sql",
    "Execute a DML statement (INSERT, UPDATE, DELETE) against a FuseBase PostgreSQL Isolated Store. For schema DDL changes, use apply_isolated_sql_migrations instead.",
    {
      storeId: z.string().describe("Isolated store ID"),
      sql: z.string().describe("SQL statement (e.g. 'UPDATE users SET status = $1 WHERE id = $2')"),
      params: z.array(z.unknown()).optional().describe("Statement parameters ($1, $2)"),
      stage: z.enum(["dev", "prod"]).describe("Database stage to write to: 'dev' or 'prod'. Required so writes never reach production by default."),
      confirm: z.boolean().optional().default(false).describe("Gate confirmation: set true only after reviewing the operation and obtaining authorization for its target and changes."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ storeId, sql, params, stage, confirm, profile }) => {
      if (!confirm) return errorResult("Review the statement and target stage, then set confirm=true to execute this SQL write.");
      const client = await getClient(profile);
      try {
        const result = await client.executeIsolatedStoreSql(storeId, sql, params, stage, confirm);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "select_isolated_sql_rows",
    "Select rows from a table in a FuseBase PostgreSQL Isolated Store using structured filters and options.",
    {
      storeId: z.string().describe("Isolated store ID"),
      table: z.string().describe("Table name"),
      ...sqlFilterFields,
      limit: z.number().int().min(1).max(500).default(100).describe("Max rows to return (default: 100, max: 500)"),
      offset: z.number().int().nonnegative().default(0).describe("Row offset for pagination"),
      order: z.array(z.string()).optional().describe("Sort columns (e.g. ['created_at DESC'])"),
      stage: z.enum(["dev", "prod"]).optional().default("prod").describe("Database stage ('prod' or 'dev')"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ storeId, table, where, filters, limit, offset, order, stage, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.selectIsolatedStoreSqlRows(storeId, table, { where, filters, limit, offset, order, stage });
        return jsonResponse(result, "rows");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "insert_isolated_sql_row",
    "Insert a single row into a table in a FuseBase PostgreSQL Isolated Store.",
    {
      storeId: z.string().describe("Isolated store ID"),
      table: z.string().describe("Table name"),
      row: z.record(z.string(), z.unknown()).describe("Column values to insert"),
      stage: z.enum(["dev", "prod"]).describe("Database stage to write to: 'dev' or 'prod'. Required so writes never reach production by default."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ storeId, table, row, stage, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.insertIsolatedStoreSqlRow(storeId, table, row, stage);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "batch_insert_isolated_sql_rows",
    "Insert multiple rows into a table in a FuseBase PostgreSQL Isolated Store in a single request.",
    {
      storeId: z.string().describe("Isolated store ID"),
      table: z.string().describe("Table name"),
      rows: z.array(z.record(z.string(), z.unknown())).min(1).describe("Nonempty rows with the same set of columns in each"),
      stage: z.enum(["dev", "prod"]).describe("Database stage to write to: 'dev' or 'prod'. Required so writes never reach production by default."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ storeId, table, rows, stage, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.batchInsertIsolatedStoreSqlRows(storeId, table, rows, stage);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "list_isolated_sql_tables",
    "List all user tables in a FuseBase PostgreSQL Isolated Store.",
    {
      storeId: z.string().describe("Isolated store ID"),
      stage: z.enum(["dev", "prod"]).optional().default("prod").describe("Database stage ('prod' or 'dev')"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ storeId, stage, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.listIsolatedStoreSqlTables(storeId, stage);
        return jsonResponse(result, "tables");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  const selectedStore = {
    storeId: z.string().trim().min(1).describe("Store ID from list_isolated_stores"),
    profile: z.string().optional().describe("Named authentication profile"),
  };
  const selectedStage = {
    ...selectedStore, stage: z.enum(["dev", "prod"]).describe("Stage from list_isolated_store_stages"),
  };
  const inspect = async (profile: string | undefined, storeId: string, action: Parameters<typeof inspectSqlStore>[3]) => {
    const client = await getClient(profile);
    return jsonResult(await inspectSqlStore(client.gateBridge?.hasGate ? client.gateBridge : undefined, client.organizationId, storeId, action));
  };

  registerAnnotatedTool(server,
    "list_isolated_store_stages",
    "List the existing dev and prod stages for a Gate store, with status and timestamps. This never initializes a stage.",
    selectedStore, async ({ storeId, profile }) => inspect(profile, storeId, { type: "stages" }),
  );

  registerAnnotatedTool(server,
    "get_isolated_sql_stats",
    "Get table names, row counts, column counts and byte estimates for a Gate stage. Use describe_isolated_sql_table for one table.",
    { ...selectedStage, includeColumns: z.boolean().default(false).describe("Also return column metadata for every table") },
    async ({ storeId, stage, profile, includeColumns }) => inspect(profile, storeId, { type: "stats", stage, includeColumns }),
  );

  registerAnnotatedTool(server,
    "describe_isolated_sql_table",
    "Read column names, PostgreSQL types, nullability, default values and position for a single Gate table.",
    { ...selectedStage, table: z.string().trim().min(1).describe("Exact table name from list_isolated_sql_tables") },
    async ({ storeId, stage, profile, table }) => inspect(profile, storeId, { type: "table", stage, tableName: table }),
  );

  registerAnnotatedTool(server,
    "count_isolated_sql_rows",
    "Count filtered rows in a Gate SQL table without returning cell values. Use the same conditions as select_isolated_sql_rows.",
    {
      ...selectedStage, table: z.string().trim().min(1).describe("Table name from list_isolated_sql_tables"),
      ...sqlFilterFields,
    },
    async ({ storeId, stage, profile, table, ...conditions }) =>
      inspect(profile, storeId, { type: "count", stage, tableName: table, conditions }),
  );

  registerAnnotatedTool(server,
    "list_isolated_store_revisions",
    "Read checkpoints and promotions for one Gate stage, newest first. Returns revision IDs and snapshot availability. Never returns provider references or metadata.",
    {
      ...selectedStage,
      limit: z.number().int().min(1).max(100).default(20).describe("Maximum revisions per page"),
      offset: z.number().int().nonnegative().default(0).describe("Previous nextOffset, or 0 to start"),
    },
    async ({ storeId, stage, profile, limit, offset }) => inspect(profile, storeId, { type: "revisions", stage, limit, offset }),
  );

  registerAnnotatedTool(server,
    "create_isolated_store_checkpoint",
    "Record a named Gate revision before a planned change. PostgreSQL can create a physical snapshot and consume storage. Check hasSnapshot, then verify the revision in list_isolated_store_revisions.",
    {
      ...selectedStage,
      label: z.string().trim().min(1).describe("A descriptive checkpoint label, without sensitive data"),
      confirm: z.literal(true).describe("Set true after confirming the store, stage and storage impact"),
    },
    async ({ storeId, stage, profile, label }) => {
      const client = await getClient(profile);
      return jsonResult(await checkpointStore(client.gateBridge?.hasGate ? client.gateBridge : undefined, client.organizationId, storeId, stage, label));
    },
  );

  const migrationFields = {
    storeId: z.string().min(1).describe("Isolated store ID"),
    bundle: migrationBundle.describe("The full ordered migration bundle with positive versions, names, SQL and stable checksums."),
    stage: z.enum(["dev", "prod"]).describe("Target stage. Always select it explicitly."),
    expectedLastAppliedVersion: z.number().int().positive().nullable().optional()
      .describe("Expected journal version from the last status read. Set null to require an empty journal."),
    expectedLastAppliedChecksum: z.string().trim().min(1).nullable().optional()
      .describe("Expected last migration checksum from the same status read."),
    profile: z.string().optional().describe("Agent profile to use for authentication"),
  };
  registerAnnotatedTool(server,
    "get_isolated_sql_migration_status",
    "Compare a migration bundle with a Gate store journal. Returns pending changes, drift information, and the version and checksum to pin a subsequent apply. Does not execute SQL.",
    migrationFields,
    async ({ storeId, bundle, stage, profile, ...lock }) => {
      const client = await getClient(profile);
      return jsonResult(await client.getIsolatedStoreSqlMigrationStatus(storeId, bundle, stage, lock));
    },
  );

  registerAnnotatedTool(server,
    "apply_isolated_sql_migrations",
    "Preview an ordered migration bundle. To apply, first review get_isolated_sql_migration_status, then send the same bundle with dryRun=false and confirm=true.",
    {
      ...migrationFields,
      dryRun: z.boolean().default(true).describe("Validate without applying by default. Set false for an authorized change."),
      confirm: z.boolean().default(false).describe("Set true after reviewing the target and changes. Gate may also require confirmation for previews."),
    },
    async ({ storeId, bundle, stage, dryRun, confirm, profile, ...lock }) => {
      if (!dryRun && !confirm) return errorResult("Applying a migration requires confirm=true after reviewing the preview.");
      const client = await getClient(profile);
      return jsonResult({ ...await client.applyIsolatedStoreSqlMigrations(storeId, bundle, stage, dryRun, confirm, lock) });
    },
  );
}
