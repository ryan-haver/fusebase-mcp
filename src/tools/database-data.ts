import { textWindow, windowFields } from "./text-window.js";
import { registerAnnotatedTool } from "./registry.js";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "../client.js";
import { errorResult, jsonResult, jsonResponse, namedResult } from "./helpers.js";
import { dataFields, viewFields } from "../dashboard-query.js";
import { defaultView } from "../dashboard-selection.js";
import { resolveColumn } from "../dashboard-reads.js";
import { cellValue, validateRows } from "../dashboard-writes.js";
import { publicErrorMessage } from "../error-redaction.js";
import type { BatchPutDashboardRow } from "../types.js";

const expectedSchemaHash = z.string().regex(/^[0-9a-f]{64}$/).optional()
  .describe("Compare the schemaHash from get_database_schema before modifying the view. Stop if any column or schema setting changed.");

function sameTarget(ids: Record<string, string | undefined>) {
  const supplied = Object.values(ids).filter(id => id !== undefined);
  if (supplied.some(id => !id.trim()) || new Set(supplied).size > 1) {
    throw new Error(`Supply one nonempty identifier. The aliases ${Object.keys(ids).join(", ")} must agree.`);
  }
  return supplied[0];
}

function createdId(value: unknown) {
  const parsed = z.object({ global_id: z.string().min(1).optional(), id: z.string().min(1).optional() }).safeParse(value);
  return parsed.data?.global_id ?? parsed.data?.id;
}

export function registerDatabaseDataTools(server: McpServer, getClient: ClientProvider): void {
  // === Database Data ===

  registerAnnotatedTool(server,
    "list_dashboards",
    "Discover readable tables, including standalone dashboards, with compact names and view IDs. Use a web session or Dashboards token. Start unfiltered and follow nextPage until null.",
    {
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP schema resource links when available for this profile and policy."),
      databaseId: z.string().trim().min(1).optional().describe("Limit to one database UUID. Omit to include standalone dashboards."),
      page: z.number().int().positive().default(1).describe("Page number from the previous nextPage, starting at 1"),
      limit: z.number().int().min(1).max(100).default(25).describe("Dashboards per page (1–100)"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ page, limit, databaseId, profile }) => jsonResult(await (await getClient(profile)).listDashboards(page, limit, databaseId)),
  );

  registerAnnotatedTool(server,
    "list_database_row_ids",
    "List row UUIDs across a custom dashboard, including empty rows. No view filters or cell values. Continue with nextOffset until null. Use get_database_rows to verify values.",
    {
      dashboardId: z.string().trim().min(1).describe("Custom table ID from list_dashboards"),
      limit: z.number().int().min(1).max(500).default(100).describe("Maximum row IDs per call (1–500)"),
      offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 500).default(0).describe("Previous nextOffset, or 0 to start"),
      profile: z.string().optional().describe("Named authentication profile"),
    },
    async ({ dashboardId, offset, limit, profile }) =>
      jsonResult(await (await getClient(profile)).listDatabaseRowIds(dashboardId, offset, limit)),
  );

  registerAnnotatedTool(server,
    "get_database_data",
    "Get raw view rows with optional row IDs, column keys, filters and a sort. Use get_database_rows for friendly names and pagination metadata.",
    {
      dashboardId: z.string().trim().min(1).describe("Dashboard UUID"),
      viewId: z.string().trim().min(1).describe("View UUID"),
      ...dataFields,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, profile, ...query }) =>
      jsonResult(await (await getClient(profile)).getDatabaseData(dashboardId, viewId, query)),
  );

  registerAnnotatedTool(server,
    "list_databases",
    "Find database tables and view IDs. Includes standalone dashboards. For a compact paginated list use list_dashboards.",
    {
      orgId: z.string().optional().describe("Organization ID of the selected profile (defaults to the configured organization)"),
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP links to default view schemas for the active profile under an unfiltered policy."),
      customEntities: z.array(z.string()).optional().describe("Deprecated. Discovery now returns every readable table, including custom entities."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ orgId, profile }) => {
      const client = await getClient(profile);
      try {
        const databases = await client.listDatabases(orgId);
        return jsonResponse(databases, "databases");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_database_entity",
    "Get data from a specific database entity type (e.g. clients, spaces). Automatically discovers the correct dashboard/view UUIDs for the entity. Supports pagination.",
    {
      entity: z.string().trim().min(1).describe("Entity type (e.g. clients, spaces or portals)"),
      ...dataFields,
      orgId: z.string().optional().describe("Organization ID (defaults to the configured organization)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ entity, orgId, profile, ...query }) =>
      jsonResponse(await (await getClient(profile)).getDatabaseEntity(entity, query, orgId), "data"),
  );

  registerAnnotatedTool(server,
    "create_database",
    "Create a new database (table or kanban view) in the organization. Returns the new database, dashboard, and view UUIDs. The database is created with a default table representation. Use list_databases afterwards to see it.",
    {
      title: z.string().describe("Database title"),
      description: z.string().optional().describe("Database description (defaults to title)"),
      icon: z.string().optional().describe("Icon identifier (defaults to 'default')"),
      color: z.string().optional().describe("Color theme (e.g. 'fuchsia', 'blue', 'green')"),
      isPublic: z.boolean().optional().describe("Whether the database is public (defaults to false)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ title, description, icon, color, isPublic, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.createDatabase(title, { description, icon, color, isPublic });
        const db = result.data ?? result;
        const databaseId = createdId(db) ?? ("databaseId" in result ? result.databaseId : undefined);
        if (result.success === false || !databaseId) {
          throw new Error("Database creation was not confirmed. Check list_databases before retrying.");
        }
        const dashboard = db.dashboards?.[0];
        return jsonResult({
          ...result, databaseId,
          dashboardId: createdId(dashboard) ?? ("dashboardId" in result ? result.dashboardId : undefined),
          viewId: createdId(defaultView(dashboard?.views)) ?? ("viewId" in result ? result.viewId : undefined),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "add_database_row",
    "Add a new row to a database table or entity. Uses canonical batchPutDashboardData with create_new_row: true. You can optionally supply initial column values as a key-value map (using column display names or opaque item_keys).",
    {
      entity: z.string().trim().min(1).describe("Entity type (e.g. 'clients', 'spaces', 'custom')"),
      databaseId: z.string().optional().describe("Parent database UUID (optional when supplying dashboardId)"),
      dashboardId: z.string().optional().describe("Dashboard UUID. Supply this for an exact selection, especially for databases with multiple tables."),
      viewId: z.string().optional().describe("View UUID (optional, auto-discovered from dashboard if omitted)"),
      rowUuid: z.uuid().optional().describe("Optional new row UUID for reconciliation. Generated when omitted. Check this ID before retrying a timeout."),
      values: z.record(z.string(), z.unknown()).optional().describe("Initial column values as { 'Column Name' or item_key: value }"),
      orgId: z.string().optional().describe("Organization ID of the selected profile (defaults to the configured organization)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ entity, databaseId, dashboardId, viewId, rowUuid, values, orgId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.addDatabaseRow(entity, { databaseId, dashboardId, viewId, rowUuid, values, orgId });
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_database_row",
    "[DESTRUCTIVE] Delete a row from a database. Requires the dashboard ID and the row ID. Use get_database_rows to find row IDs.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      rowId: z.string().describe("Row ID to delete (from get_database_rows)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, rowId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.deleteRow(dashboardId, rowId);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "batch_put_database_data",
    "High-throughput batch create and update for database rows and cell values. Supports creating new rows (create_new_row: true) and updating existing rows (create_new_row: false, root_index_value: rowUuid). Values can use column display names or opaque item_keys. To delete a cell value, pass null. Returns createdRowIds in creation order, including empty rows.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      rows: z.array(z.strictObject({
        create_new_row: z.boolean().optional().describe("Set true to create a new row (default false)"),
        root_index_value: z.string().optional().describe("Row UUID (required when updating, optional when creating)"),
        values: z.record(z.string(), z.unknown()).or(z.array(z.strictObject({
          item_key: z.string().min(1).describe("Column key from get_database_schema"),
          value: z.unknown().describe("Cell value, or null to clear"),
        }))).describe("Row values: either { 'Column Name': value } map or [{ item_key, value }] array"),
      })).min(1).describe("Array of row creation/update specifications"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, rows, profile }) => {
      const client = await getClient(profile);
      try {
        const { columns } = await client.getViewSchema(dashboardId, viewId);
        const normalizedRows: BatchPutDashboardRow[] = rows.map((row, index) => {
          if (!row.create_new_row && !row.root_index_value?.trim()) throw new Error(`Row ${index + 1} needs root_index_value for an update.`);
          const entries = Array.isArray(row.values) ? row.values : Object.entries(row.values).map(([item_key, value]) => ({ item_key, value }));
          const values = entries.map(({ item_key: key, value }) => {
            const col = resolveColumn(columns, key);
            if (!col) throw new Error(`Unknown column "${key}" in row ${index + 1}. Check get_database_schema.`);
            return { item_key: col.key, value: cellValue(col, value) };
          });
          return row.create_new_row
            ? { ...row, root_index_value: row.root_index_value ?? crypto.randomUUID(), values }
            : { ...row, values };
        });
        validateRows(normalizedRows);
        const createdRowIds = normalizedRows.flatMap(row => row.create_new_row && row.root_index_value ? [row.root_index_value] : []);
        try {
          const result = await client.batchPutDashboardData(dashboardId, viewId, normalizedRows);
          if (result?.success === false || result?.error) throw new Error(publicErrorMessage(result.message ?? result.error ?? "Batch update was rejected."));
          return jsonResult({ ...result, success: true, createdRowIds });
        } catch (error) {
          if (!createdRowIds.length) throw error;
          return {
            ...jsonResult({ success: false, dashboardId, viewId, requestedRowIds: createdRowIds,
              error: publicErrorMessage(error), recommendation: "Read the requested row IDs before retrying. Some rows may already exist." }),
            isError: true,
          };
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "resolve_database_alias",
    "Resolve a system managed database or dashboard alias ('companies_db', 'deals_db', 'meetings', 'clients', 'spaces') to its database, dashboard, and view UUIDs. Useful for CRM and pipeline automation.",
    {
      alias: z.string().describe("Database alias (e.g. 'companies_db', 'deals_db', 'meetings', 'clients', 'spaces')"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ alias, profile }) => {
      const client = await getClient(profile);
      try {
        const resolved = await client.resolveDatabaseAlias(alias);
        if (resolved.lookupError) throw new Error(`Couldn't read the database list to resolve '${alias}': ${resolved.lookupError}`);
        return jsonResponse(resolved, "resolved");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "link_database_rows",
    "Link two rows between related tables via an existing relation. Requires the relation ID, the source row UUID (from the source table), and the target row UUID (from the target table). Use list_database_relations to find relation IDs.",
    {
      relationId: z.string().describe("Relation ID (from list_database_relations)"),
      sourceRowUuid: z.string().describe("Row UUID in the source table"),
      targetRowUuid: z.string().describe("Row UUID in the target table"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ relationId, sourceRowUuid, targetRowUuid, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.addRelationRows(relationId, [{ source_index: sourceRowUuid, target_index: targetRowUuid }]);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "unlink_database_rows",
    "Remove links between rows in related tables. Pass sourceRowUuid and targetRowUuid to remove one link; pass only one of them to remove every link of that row. At least one row UUID is required unless unlinkAll is true.",
    {
      relationId: z.string().describe("Relation ID"),
      sourceRowUuid: z.string().trim().min(1).optional().describe("Source row UUID to unlink"),
      targetRowUuid: z.string().trim().min(1).optional().describe("Target row UUID to unlink"),
      confirm: z.boolean().optional().describe("Dashboards token only. Omit to preview, then set true only after explicit user approval. Web sessions execute immediately."),
      unlinkAll: z.boolean().optional().describe("[DESTRUCTIVE] Set true (with no row UUIDs) to remove EVERY link on this relation. Cannot be undone."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ relationId, sourceRowUuid, targetRowUuid, unlinkAll, confirm, profile }) => {
      const client = await getClient(profile);
      try {
        const hasIds = Boolean(sourceRowUuid || targetRowUuid);
        if (hasIds && unlinkAll) {
          throw new Error("Pass either row UUIDs or unlinkAll: true, not both.");
        }
        if (!hasIds && unlinkAll !== true) {
          throw new Error(
            "sourceRowUuid and/or targetRowUuid is required. To remove every link on the relation, pass unlinkAll: true.",
          );
        }
        const result = await client.deleteRelationRows(
          relationId,
          { ...(hasIds ? { source_index: sourceRowUuid, target_index: targetRowUuid } : { unlinkAll: true }),
            ...(confirm !== undefined ? { confirm } : {}) },
        );
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_relation_rows",
    "Get active row link mappings for a relation. Shows which source rows are linked to which target rows.",
    {
      relationId: z.string().describe("Relation ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ relationId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.getRelationDetails(relationId, true);
        return jsonResponse(result, "rows");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "reorder_database_rows",
    "Reorder rows within a database view or section. Takes an array of { rowUuid, order } objects.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      rowOrders: z.array(z.object({
        rowUuid: z.string().describe("Row UUID"),
        order: z.number().int().min(1).describe("1-based sort position (sent as sort_order)"),
      })).min(1).describe("Array of row positions"),
      sectionType: z.enum(["view", "item", "section"]).optional().describe("Section type (default: 'view')"),
      sectionKey: z.string().optional().describe("Section key (default: 'view')"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, rowOrders, sectionType, sectionKey, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.updateDashboardRowOrder(
          dashboardId,
          viewId,
          rowOrders.map((r) => ({ row_uuid: r.rowUuid, sort_order: r.order })),
          { section_type: sectionType, section_key: sectionKey },
        );
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "move_kanban_card",
    "Move a kanban card to a different column by updating the grouped column's cell value. Equivalent to update_database_cell but semantically describes moving a card. Use get_database_schema to find the groupBy column key, and get_database_rows to find the row UUID.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      rowId: z.string().describe("Row UUID of the card to move"),
      groupByColumnKey: z.string().describe("Column key of the kanban grouping column"),
      newValue: z.unknown().describe("New value for the grouped column (moves card to that group)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, rowId, groupByColumnKey, newValue, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.moveKanbanCard(dashboardId, viewId, rowId, groupByColumnKey, newValue);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "list_database_relations",
    "Discover relations for a dashboard. With a Dashboards token returns existing relations in either direction without row data. Web sessions return available targets and lookups.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().optional().describe("Optional view filter for web sessions only"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.listRelations(dashboardId, viewId);
        return jsonResponse(result, "relations");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "create_dashboard_table",
    "Create a new table (dashboard) within an existing database. Returns the new dashboard UUID and its default view UUID. Use list_all_databases to find the parent database ID.",
    {
      databaseId: z.string().optional().describe("Parent database UUID"),
      dashboardId: z.string().optional().describe("Parent database UUID (alias for databaseId)"),
      title: z.string().describe("Table title"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ databaseId, dashboardId, title, profile }) => {
      const parentId = sameTarget({ databaseId, dashboardId });
      if (!parentId) {
        return errorResult(new Error("Either databaseId or dashboardId must be provided"));
      }
      const client = await getClient(profile);
      try {
        const result = await client.createDashboardTable(parentId, title);
        return namedResult(result, "table");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_relation",
    "[DESTRUCTIVE] Delete a relation by its ID. This removes the link between two database tables. Use list_database_relations to find relation IDs.",
    {
      relationId: z.string().trim().min(1).describe("Relation ID to delete"),
      dashboardId: z.string().trim().min(1).optional().describe("If provided, check that the relation connects this dashboard before deleting."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ relationId, dashboardId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.deleteRelation(relationId, dashboardId);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "list_all_databases",
    "List expanded databases and their nested dashboards and views. Dashboard-scoped tokens may see no databases. Use list_dashboards to include standalone tables.",
    {
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP database detail links when policy permits."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.listAllDatabases();
        return jsonResponse(result, "databases");
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_database_detail",
    "Get detailed information about a specific database including all its dashboards (tables) and views. Use the database ID from list_all_databases or create_database.",
    {
      databaseId: z.string().optional().describe("Database UUID"),
      dashboardId: z.string().optional().describe("Database UUID (alias for databaseId)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ databaseId, dashboardId, profile }) => {
      const client = await getClient(profile);
      try {
        const effectiveId = sameTarget({ databaseId, dashboardId });
        if (!effectiveId) {
          return {
            content: [{ type: "text" as const, text: "Error: Either 'databaseId' or 'dashboardId' must be provided." }],
            isError: true,
          };
        }
        const result = await client.getDatabaseDetail(effectiveId);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "update_database",
    "Update a database's title, description, icon, color, favorite status, or public visibility. Uses PUT (PATCH is not supported by this API).",
    {
      databaseId: z.string().optional().describe("Database UUID to update"),
      dashboardId: z.string().optional().describe("Database UUID to update (alias for databaseId)"),
      title: z.string().optional().describe("New database title"),
      description: z.string().optional().describe("New description"),
      icon: z.string().optional().describe("Icon name (e.g. 'default')"),
      color: z.string().optional().describe("Color name (e.g. 'blue', 'fuchsia', 'green')"),
      isPublic: z.boolean().optional().describe("Whether the database is public"),
      favorite: z.boolean().optional().describe("Toggle favorite status"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ databaseId, dashboardId, title, description, icon, color, isPublic, favorite, profile }) => {
      const client = await getClient(profile);
      try {
        const effectiveId = sameTarget({ databaseId, dashboardId });
        if (!effectiveId) {
          return {
            content: [{ type: "text" as const, text: "Error: Either 'databaseId' or 'dashboardId' must be provided." }],
            isError: true,
          };
        }
        const result = await client.updateDatabase(effectiveId, { title, description, icon, color, isPublic, favorite });
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_database",
    "[DESTRUCTIVE] Delete a database and ALL its dashboards (tables), views, and data. This action is irreversible. Returns 204 on success.",
    {
      databaseId: z.string().optional().describe("Database UUID to delete"),
      dashboardId: z.string().optional().describe("Database UUID to delete (alias for databaseId)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ databaseId, dashboardId, profile }) => {
      const client = await getClient(profile);
      try {
        const effectiveId = sameTarget({ databaseId, dashboardId });
        if (!effectiveId) {
          return {
            content: [{ type: "text" as const, text: "Error: Either 'databaseId' or 'dashboardId' must be provided." }],
            isError: true,
          };
        }
        const result = await client.deleteDatabase(effectiveId);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_dashboard_detail",
    "Get detailed information about a dashboard (table within a database). Returns the dashboard's views array (including custom views), metadata, root entity, and scopes. Use the dashboard ID from list_all_databases or get_database_detail.",
    {
      dashboardId: z.string().describe("Dashboard UUID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.getDashboardDetail(dashboardId);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_dashboard",
    "[DESTRUCTIVE] Delete a dashboard (table) within a database. Removes the table and its data. Use get_database_detail first to see available dashboards.",
    {
      dashboardId: z.string().describe("Dashboard UUID to delete"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.deleteDashboard(dashboardId);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "update_view",
    "Update optional filters or the saved sort for a view. A web session can also rename a view or set hidden columns. Verify each part of a combined update before retrying.",
    {
      dashboardId: z.string().trim().min(1).describe("Dashboard UUID containing the view"),
      viewId: z.string().trim().min(1).describe("View UUID to update"),
      ...viewFields,
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, profile, ...updates }) =>
      jsonResponse(await (await getClient(profile)).updateView(dashboardId, viewId, updates)),
  );

  registerAnnotatedTool(server,
    "set_view_representation",
    "Switch a view's display mode. Supports 8 types: table (default spreadsheet), kanban (card columns), board, calendar, timeline, gallery, list, grid. Table and kanban use the representations endpoint; the rest use PUT with default_representation_template_id. Use get_dashboard_detail to find dashboard and view UUIDs.",
    {
      dashboardId: z.string().describe("Dashboard UUID"),
      viewId: z.string().describe("View UUID"),
      representationType: z.enum(["table", "kanban", "board", "calendar", "timeline", "gallery", "list", "grid"]).describe("Display mode"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, representationType, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.setViewRepresentation(dashboardId, viewId, representationType);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "duplicate_database",
    "Duplicate (copy) an entire database, including tables, views, relations, and optionally data. Returns the new database with its UUIDs. Discovered via captured API: POST /databases/copy-from/database.",
    {
      sourceDbId: z.string().optional().describe("Global ID of the database to duplicate"),
      databaseId: z.string().optional().describe("Global ID of the database to duplicate (alias for sourceDbId)"),
      dashboardId: z.string().optional().describe("Global ID of the database to duplicate (alias for sourceDbId)"),
      copyData: z.boolean().optional().default(true).describe("Copy row data too (default true). Set false for structure-only copy."),
      title: z.string().optional().describe("Title for the copy (default: FuseBase's own copy name)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ sourceDbId, databaseId, dashboardId, copyData, title, profile }) => {
      const client = await getClient(profile);
      try {
        const effectiveId = sameTarget({ sourceDbId, databaseId, dashboardId });
        if (!effectiveId) {
          return {
            content: [{ type: "text" as const, text: "Error: Either 'sourceDbId' or 'databaseId' must be provided." }],
            isError: true,
          };
        }
        const result = await client.duplicateDatabase(effectiveId, { copyData });
        const newDbId = createdId(result.data) ?? createdId(result);
        if (result.success === false || !newDbId) throw new Error("Database duplication was not confirmed. Check list_databases before retrying.");
        // The copy endpoint takes no title, so rename the copy afterwards.
        let renamed: string | undefined;
        if (title) {
          try {
            await client.updateDatabase(newDbId, { title });
          } catch (error) {
            return {
              ...jsonResult({ databaseId: newDbId, duplicated: true, renamed: false, error: publicErrorMessage(error) }),
              isError: true,
            };
          }
          renamed = title;
        }
        return jsonResponse({ ...result, databaseId: newDbId, ...(renamed ? { title: renamed } : {}) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "create_view",
    "Create a new view within a dashboard (table). Each view can have its own filters, sorts, grouping, column visibility, and display mode. Optionally set its display mode (representationType) and, for kanban/board, the column to group by.",
    {
      dashboardId: z.string().describe("Dashboard UUID"),
      name: z.string().optional().describe("View name (defaults to auto-generated name)"),
      representationType: z.enum(["table", "kanban", "board", "calendar", "timeline", "gallery", "list", "grid"]).optional().describe("Display mode for the new view (default: table)"),
      groupByColumnKey: z.string().optional().describe("Column key to group a kanban/board view by"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, name, representationType, groupByColumnKey, profile }) => {
      const client = await getClient(profile);
      try {
        if (groupByColumnKey && representationType && representationType !== "kanban" && representationType !== "board") {
          throw new Error("groupByColumnKey is only supported for kanban or board views.");
        }
        const result = await client.createView(dashboardId, name);
        if (result.success === false) throw new Error("View creation failed. " + result.message);
        const viewId = result.data?.global_id;
        if (!viewId) throw new Error("View creation returned no ID. Check get_dashboard_detail before retrying.");
        if ((representationType && representationType !== "table") || groupByColumnKey) {
          try {
            const configured = groupByColumnKey
              ? await client.setViewGrouping(dashboardId, viewId, groupByColumnKey, representationType === "board" ? "board" : "kanban")
              : await client.setViewRepresentation(dashboardId, viewId, representationType ?? "table");
            if (configured.success === false) throw new Error(configured.message);
          } catch (error) {
            return {
              ...jsonResult({ viewId, dashboardId, created: true, configured: false, error: publicErrorMessage(error),
                recovery: "View created. Check its display settings and retry only the configuration step." }),
              isError: true,
            };
          }
        }
        return jsonResult({ ...result, viewId, representationType: representationType ?? (groupByColumnKey ? "kanban" : "table"), ...(groupByColumnKey ? { groupByColumnKey } : {}) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_view",
    "[DESTRUCTIVE] Delete a view from a dashboard. Cannot delete the default (first) view. Use get_dashboard_detail to find view UUIDs.",
    {
      dashboardId: z.string().describe("Dashboard UUID"),
      viewId: z.string().describe("View UUID to delete"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.deleteView(dashboardId, viewId);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "export_csv",
    "Export a database view as raw CSV. For large exports set maxLength and continue with nextOffset as offset plus contentHash. Join the first text blocks before parsing CSV.",
    {
      dashboardId: z.string().describe("Dashboard UUID"),
      viewId: z.string().describe("View UUID"),
      ...windowFields,
      delimiter: z.enum([",", ";", "|", "\t", "^"]).optional().describe("CSV delimiter (default comma)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, delimiter, profile, ...window }) => {
      const client = await getClient(profile);
      try {
        const result = await client.exportCSV(dashboardId, viewId, delimiter);
        return textWindow(result.csv, window, { dashboardId, viewId, format: "csv", delimiter: delimiter ?? "," });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "duplicate_view",
    "Duplicate an existing view within a dashboard. Creates a copy with the same schema, filters, and configuration. Use get_dashboard_detail to find dashboard and view UUIDs.",
    {
      dashboardId: z.string().describe("Dashboard UUID"),
      sourceViewId: z.string().optional().describe("Source view UUID to duplicate"),
      viewId: z.string().optional().describe("Source view UUID to duplicate (alias for sourceViewId)"),
      name: z.string().optional().describe("Name for the new view (defaults to 'Copy of View')"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, sourceViewId, viewId, name, profile }) => {
      const client = await getClient(profile);
      try {
        const targetViewId = sameTarget({ sourceViewId, viewId });
        if (!targetViewId) {
          return errorResult(new Error("Either sourceViewId or viewId must be provided"));
        }
        const result = await client.duplicateView(dashboardId, targetViewId, name);
        const duplicatedViewId = createdId(result.data) ?? createdId(result);
        if (result.success === false || !duplicatedViewId) throw new Error("View duplication was not confirmed. Check get_dashboard_detail before retrying.");
        return jsonResponse({ ...result, viewId: duplicatedViewId });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "import_csv",
    "Import CSV into a dashboard view. Provide databaseId or let the server look up its parent. Quoted headers and embedded delimiters are supported. Maps up to 16,384 columns to single-line text by default.",
    {
      csvContent: z.string().optional().describe("CSV content as a string"),
      csv: z.string().optional().describe("CSV content as a string (alias for csvContent)"),
      databaseId: z.string().trim().min(1).optional().describe("Parent database ID. Omit to look it up from the dashboard."),
      dashboardId: z.string().trim().min(1).describe("Dashboard (table) ID to import into"),
      viewId: z.string().trim().min(1).describe("View ID to import into"),
      mapping: z.array(z.strictObject({
        index: z.number().int().nonnegative(),
        type: z.string().trim().min(1),
        edit_type: z.string().trim().min(1),
      })).min(1).optional().describe("Optional column mappings using zero-based CSV indexes, type and edit_type from the dashboard schema"),
      delimiter: z.enum([",", ";", "|", "\t", "^"]).optional().describe("CSV delimiter (default comma)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ csvContent, csv, databaseId, dashboardId, viewId, delimiter, mapping, profile }) => {
      try {
        if (csvContent !== undefined && csv !== undefined && csvContent !== csv) {
          return errorResult("csvContent and csv disagree. Supply one input.");
        }
        const content = csvContent ?? csv;
        if (!content) {
          return errorResult(new Error("Either csvContent or csv must be provided"));
        }
        const client = await getClient(profile);
        const result = await client.importCSV(content, databaseId || "", dashboardId, viewId, { delimiter, mapping });
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "set_view_grouping",
    "Set the grouping column for a kanban or board view. Groups cards/rows by the specified column. Requires the dashboard ID, view ID, and the column key to group by. Use get_database_schema first to find column keys.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      groupByColumnKey: z.string().describe("Column key to group by (use get_database_schema to find keys)"),
      representationType: z.enum(["kanban", "board"]).optional().describe("Representation type (default: kanban)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, groupByColumnKey, representationType, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.setViewGrouping(dashboardId, viewId, groupByColumnKey, representationType || "kanban");
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "set_column_width",
    "Set the width of a column in a database view. Use get_database_schema first to find column keys. Width is in pixels.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      columnKey: z.string().describe("Column key to resize"),
      width: z.number().int().positive().describe("Width in pixels (e.g. 200, 350, 500)"),
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, columnKey, width, expectedSchemaHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.setColumnWidth(dashboardId, viewId, columnKey, width, expectedSchemaHash);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "rename_database_column",
    "Rename a column in a database view. Updates the column's name in the view schema. Use get_database_schema first to find the column key.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      columnKey: z.string().describe("The column key to rename (8-char opaque string)"),
      newName: z.string().describe("New name for the column"),
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, columnKey, newName, expectedSchemaHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.renameColumn(dashboardId, viewId, columnKey, newName, expectedSchemaHash);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "reorder_database_columns",
    "Reorder columns in a database view. Provide an array of column keys in the desired order. Columns not in the array are appended at the end. Use get_database_schema first to see current column keys and order.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      orderedKeys: z.array(z.string().min(1)).min(1).describe("Column keys in desired order"),
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    }, async ({ dashboardId, viewId, orderedKeys, expectedSchemaHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.reorderColumns(dashboardId, viewId, orderedKeys, expectedSchemaHash);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "update_database_cell",
    "Set the value of a specific cell in a database row. Use get_database_rows or get_database_data first to obtain the rowUuid and the column key (short opaque string like 'eoZSNDPy'). The get_database_rows tool returns a schema array mapping column names to keys for easy lookup. Note: rich-text (Description), file, and relation columns may not accept plain string values.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      rowUuid: z.string().describe("Row UUID (from get_database_rows or get_database_data response)"),
      columnKey: z.string().describe("Column key — the short opaque ID for the column (e.g. 'eoZSNDPy'), found in schema returned by get_database_rows"),
      value: z.unknown().describe("New cell value (string, number, boolean, array, or object depending on column type)"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, rowUuid, columnKey, value, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.updateDatabaseCell(dashboardId, viewId, rowUuid, columnKey, value);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "get_database_rows",
    "Get rows with rowUuid, cells by key and optional namedCells. Duplicate labels keep their column keys in namedCells. Use rowIds, columnKeys, filters and sort for a smaller response. Follow nextPage until null.",
    {
      dashboardId: z.string().trim().min(1).describe("Dashboard (table) ID"),
      viewId: z.string().trim().min(1).describe("View ID"),
      ...dataFields,
      includeLinks: z.boolean().optional().describe("Include up to 10 MCP row links. Opening a link reads the entire row in this view, regardless of the original column selection."),
      resolveNames: z.boolean().optional().describe("Resolve keys to display names when possible. Set false to skip the schema lookup."),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, profile, includeLinks: _links, ...query }) =>
      jsonResult(await (await getClient(profile)).getDatabaseRows(dashboardId, viewId, query)),
  );

  registerAnnotatedTool(server,
    "get_database_schema",
    "Get view columns and their keys. Structured results include schemaHash for guarded edits. Set includeHash=true to return the hash and columns together in text too.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      profile: z.string().optional().describe("Agent profile to use for authentication"),
      includeHash: z.boolean().default(false).describe("Include schemaHash in the text response. By default the text contains only the columns array."),
    },
    async ({ dashboardId, viewId, includeHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.getViewSchema(dashboardId, viewId);
        const structuredContent = { columns: result.columns, schemaHash: result.schemaHash, filters: result.filters };
        if (includeHash) return jsonResult(structuredContent);
        return {
          structuredContent,
          content: [
            { type: "text" as const, text: JSON.stringify(result.columns) },
          ],
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "add_database_column",
    "Add a new column to a database view. Supported types: string (single-line text), multiline (multi-line text), number, date, label/status/select (with optional custom labels and colors), checkbox/boolean, email, phone, link/url, currency, files, user/assignee (assign org members), subtable/child-table-link (nested table). For relation columns use add_relation_column, for lookup columns use add_lookup_column. Returns the new column's key which is needed for update_database_cell. Use get_database_schema to verify the column was added.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      name: z.string().describe("Human-readable column name (e.g. 'Priority', 'Email Address')"),
      columnType: z.string().describe("Column type: string, multiline, number, date, label, status, select, checkbox, boolean, email, phone, link, url, currency, files, user, assignee, subtable"),
      labels: z.array(z.object({
        name: z.string().describe("Label text"),
        color: z.string().describe("Label color (gray, purple, green, blue, red, yellow, orange, pink)"),
      })).optional().describe("Custom label options (only for label/status/select type). Defaults to Option 1/2/3."),
      multiSelect: z.boolean().optional().describe("Allow multiple selections (for label/status/select and user/assignee types). Defaults to false."),
      description: z.string().optional().describe("Column description (defaults to 'A custom {type} field')"),
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, name, columnType, labels, multiSelect, description, expectedSchemaHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.addDatabaseColumn(dashboardId, viewId, name, columnType, { labels, multiSelect, description, expectedSchemaHash });
        const columnKey = result?.column?.key;
        return jsonResponse({ columnKey, key: columnKey, ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "delete_database_column",
    "[DESTRUCTIVE] Delete a column from a database view by its key. Use get_database_schema first to find the column key. This removes the column definition from the schema — existing cell data for that column key will no longer be visible. This action cannot be undone.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      columnKey: z.string().describe("Column key to delete (8-char opaque ID from get_database_schema)"),
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, columnKey, expectedSchemaHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.deleteDatabaseColumn(dashboardId, viewId, columnKey, expectedSchemaHash);
        return jsonResponse(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "add_relation_column",
    "Add a Relation column that links this database to another database table. This creates a cross-database relation (via POST /relations) and adds a lookup-source column. The column shows linked records from the target table. Use get_database_schema on the target table first to get its dashboardId and viewId.",
    {
      dashboardId: z.string().describe("Source dashboard (table) ID"),
      viewId: z.string().describe("Source view ID"),
      name: z.string().describe("Column name (e.g. 'Related Tasks', 'Linked Projects')"),
      targetDashboardId: z.string().describe("Target dashboard (table) ID to link to"),
      targetViewId: z.string().describe("Target view ID to link to"),
      relationType: z.enum(["many_to_many", "one_to_many", "many_to_one"]).optional().describe("Relation type. Defaults to many_to_many."),
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, name, targetDashboardId, targetViewId, relationType, expectedSchemaHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.addRelationColumn(dashboardId, viewId, name, targetDashboardId, targetViewId, { relationType, expectedSchemaHash });
        const columnKey = result?.column?.key;
        return jsonResponse({ columnKey, key: columnKey, ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerAnnotatedTool(server,
    "add_lookup_column",
    "Add a Lookup column that displays data from a related table through an existing Relation column. The lookup column is read-only and automatically pulls data from the linked records. You must have an existing relation column first (created via add_relation_column). Use get_database_schema to find the relation column key.",
    {
      dashboardId: z.string().describe("Dashboard (table) ID"),
      viewId: z.string().describe("View ID"),
      name: z.string().describe("Column name (e.g. 'Project Name', 'Task Status')"),
      relationColumnKey: z.string().describe("Key of the existing relation column to look through (8-char ID from get_database_schema)"),
      lookupFieldKey: z.string().optional().describe("Key of the field in the related table to display. If omitted, defaults to the first text column (usually Name)."),
      expectedSchemaHash,
      profile: z.string().optional().describe("Agent profile to use for authentication"),
    },
    async ({ dashboardId, viewId, name, relationColumnKey, lookupFieldKey, expectedSchemaHash, profile }) => {
      const client = await getClient(profile);
      try {
        const result = await client.addLookupColumn(dashboardId, viewId, name, relationColumnKey, lookupFieldKey, expectedSchemaHash);
        const columnKey = result?.column?.key;
        return jsonResponse({ columnKey, key: columnKey, ...result });
      } catch (error) {
        return errorResult(error);
      }
    },
  );


}
