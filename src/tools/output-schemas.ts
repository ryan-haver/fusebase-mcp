import { z } from "zod";
import { extendedOutputs } from "./extended-outputs.js";

// Describe only stable local contracts. Upstream objects can gain fields at any time.
// Validation must not strip tenant metadata or duplicate page and file bodies.
const count = z.number().int().nonnegative();
const nextOffset = count.nullable();
const records = z.array(z.looseObject({}));
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const file = z.looseObject({ filename: z.string(), mime: z.string(), size: count, sha256: hash });
const tier = z.enum(["core", "focused", "all"]);
const page = z.looseObject({ id: z.string(), title: z.string().nullish(), contentVersion: z.enum(["markdown_v3", "v2"]).optional() });

const paging = { totalLength: count, offset: count, nextOffset, contentHash: hash };
const string = z.string();
const success = z.literal(true);
const version = z.enum(["v2", "markdown_v3"]);
const write = z.looseObject({
  id: string, workspaceId: string, contentVersion: version, contentWritten: success, revision: count.optional(),
});
const task = z.looseObject({ workspaceId: string, taskId: string, success });
const columnEdit = z.looseObject({ success, message: string });
const newColumn = z.looseObject({
  success, key: string, columnKey: string, column: z.looseObject({ key: string, name: string, type: string }),
});
const target = { dashboardId: string, viewId: string };
const meta = z.looseObject({ total: count, page: count, limit: count, total_pages: count });
const data = z.looseObject({ data: records, meta });
const stage = { storeId: string, stage: z.enum(["dev", "prod"]) };

const group = z.object({
  id: string, name: string, description: string.nullish(), memberCount: count.optional(), workspaceCount: count.optional(),
});
const access = { role: string, type: z.enum(["full", "partial"]) };
const directoryPage = { total: count, offset: count, limit: count, nextOffset };

const revisionInfo = z.looseObject({
  globalId: string, kind: z.enum(["checkpoint", "promotion"]), revisionNumber: count, createdAt: string, hasSnapshot: z.boolean(),
});

const outputs = new Map<string, z.ZodObject>(Object.entries({
  ...extendedOutputs,
  check_version: z.looseObject({
    version: z.string(), repository: z.string(), checked: z.boolean(),
    mcp: z.object({
      sdk: z.object({ server: string, client: string, node: string, apps: string, tasks: string }),
      protocolVersion: string, modernProtocol: string, legacyProtocol: string,
      features: z.object({
        review: z.enum(["auto", "destructive", "writes", "off"]), taskAfterMs: count, skills: z.array(string),
        dynamicTools: z.boolean(), resourceUpdates: z.boolean(), routingHeaders: z.boolean(), openTelemetry: z.boolean(),
        oauth: z.boolean(), oauthWriteScope: z.boolean().optional(), publicCard: z.boolean(),
        events: z.boolean(), sessionCompletions: z.boolean(), cacheHints: z.boolean(), interactiveForms: z.boolean(), backgroundReads: z.boolean(),
        explorer: z.boolean(), resultViews: z.boolean(), clientSupportsExplorer: z.boolean(),
      }),
    }),
    latest_version: z.string().nullable(), update_available: z.boolean().nullable(),
  }),
  check_session_health: z.looseObject({
    status: z.enum(["MISSING", "HEALTHY", "WARNING", "EXPIRED", "UNREACHABLE"]),
    profile: z.string(), authenticated: z.boolean(), recommendation: z.string(),
    markdownV3Permissions: z.object({ read: z.boolean(), write: z.boolean() }).optional()
      .describe("Explicit notes.markdown.read and notes.markdown.write grants reported by Gate. Omitted if unknown. Verify operation availability before writing."),
  }),
  search_tools: z.looseObject({
    tier, total: count, nextOffset,
    results: z.array(z.looseObject({
      name: z.string(), description: z.string(), tier: z.enum(["core", "extended"]),
      active: z.boolean(), readOnly: z.boolean(), destructive: z.boolean(), required: z.array(z.string()),
    })),
  }),
  set_tool_tier: z.looseObject({ tier, changed: z.boolean(), activeTools: count, totalTools: count }),
  refresh_auth: z.looseObject({ refreshed: success }),
  switch_active_profile: z.looseObject({ activeProfile: string }),
  list_agent_profiles: z.looseObject({ activeProfile: z.string(), profiles: records }),
  list_workspaces: z.looseObject({ workspaces: records }),
  list_folders: z.looseObject({ folders: records }),
  list_pages: z.looseObject({ scope: z.enum(["folder", "workspace"]), pages: z.array(page), total: count, nextOffset }),
  get_recent_pages: z.looseObject({ count, pages: z.array(page) }),
  search_pages: z.looseObject({
    match: z.enum(["text", "title", "tag"]), pages: z.array(page),
    nextOffset: nextOffset.optional(), limitReached: z.boolean().optional(), scanned: count.optional(),
  }),
  get_page: z.looseObject({ globalId: string, title: string.nullish(), parentId: string.nullish() }),
  get_page_content: z.looseObject({
    ...paging, format: z.enum(["markdown", "html"]), contentVersion: version, revision: count.optional(),
  }),
  create_page: z.looseObject({
    id: string, workspaceId: string, contentVersion: version, contentWritten: z.boolean().optional(), revision: count.optional(),
  }),
  create_folder: z.looseObject({ id: string, workspaceId: string }),
  update_page: z.looseObject({ pageId: string, success }),
  append_page_content: write,
  update_page_content: write.extend({
    contentWritten: z.boolean(), confirmationRequired: z.literal(true).optional(), message: string.optional(),
    preview: z.object({ action: z.literal("replace"), bytes: count, contentHash: hash, clearsContent: z.boolean() }).optional(),
  }),
  delete_page: z.looseObject({ pageId: string, workspaceId: string, success }),
  move_page: z.looseObject({
    success, pageId: string, previousPageId: string, idChanged: z.boolean(), destinationWorkspaceId: string, destinationFolderId: string,
  }),
  copy_page: z.looseObject({ sourcePageId: string, pageId: string, destinationWorkspaceId: string, destinationFolderId: string.nullable() }),
  set_page_favorite: z.looseObject({ pageId: string, workspaceId: string, favorite: z.boolean() }),
  trash_workspace_items: z.looseObject({ workspaceId: string, itemIds: z.array(string), permanent: z.literal(false) }),
  get_tags: z.looseObject({ tags: z.array(string), workspaceId: string.optional() }),
  update_page_tags: z.looseObject({
    pageId: string, mode: z.enum(["replace", "add", "remove"]), tags: z.array(string).optional(),
    added: z.array(string).optional(), removed: z.array(string).optional(),
  }),
  get_members: z.looseObject({ members: records }),
  create_workspace_tag: z.looseObject({ workspaceId: string, tag: string, success }),
  list_files: z.looseObject({ files: records }),
  list_folder_files: z.looseObject({ workspaceId: z.string(), parentId: z.string(), total: count, nextOffset, files: records }),
  get_page_attachments: z.looseObject({ attachments: records }),
  attach_gate_file: z.looseObject({
    success: z.boolean(), workspaceId: string, pageId: string, storedFileUUID: string, attachmentId: string.optional(), size: count.optional(),
    error: string.optional(), recovery: string.optional(),
    contentVersion: version, displayName: string.optional(), uploadedPublicly: success.optional(), sha256: hash.optional(), revision: count.optional(),
  }),
  upload_file: z.looseObject({ success, attachmentId: string, displayName: string, mime: string, src: string, size: count }),
  download_attachment: file,
  download_folder_file: file,
  list_task_lists: z.looseObject({ taskLists: records, tasks: records.optional() }),
  search_tasks: z.looseObject({ total: count, offset: count, limit: count, nextOffset, tasks: records }),
  create_task: task,
  update_task: task,
  delete_task: task,
  get_labels: z.looseObject({ labels: records }),
  list_org_groups: z.looseObject({
    ...directoryPage, userId: count.optional(), workspaceId: string.optional(),
    groups: z.array(group.extend({ role: access.role.optional(), type: access.type.optional() })),
  }),
  get_group_access: z.looseObject({
    ...directoryPage, group, view: z.enum(["workspaces", "members"]),
    members: z.array(z.object({ userId: count })).optional(),
    assignments: z.array(z.object({ workspaceId: string, workspaceTitle: string.optional(), ...access })).optional(),
  }),
  get_member_roles: z.looseObject({ roles: records }),
  get_comment_threads: z.looseObject({ threads: records, total: count.optional(), nextOffset: nextOffset.optional() }),
  check_portal_availability: z.looseObject({ available: z.boolean() }),
  list_portals: z.looseObject({ portals: records }),
  list_portal_blocks: z.looseObject({ portalId: string, pageId: string, blocks: records }),
  get_portal_block: z.looseObject({ blockId: string, draftOnly: z.boolean(), type: string }),
  create_portal: z.looseObject({ workspaceId: string, portalId: string, success }),
  stage_portal_page: z.looseObject({
    workspaceId: string, portalId: string, noteId: string, pageId: string, blockId: string,
    branchId: string, menuItemId: string, seqs: z.array(count), staged: success, published: z.literal(false),
  }),
  publish_page_to_portal: z.looseObject({ workspaceId: string, pageId: string, isPortalShare: z.boolean(), success }),
  list_dashboards: z.looseObject({
    dashboards: z.array(z.looseObject({ dashboardId: z.string(), name: z.string(), views: records })),
    page: count, limit: count, total: count.nullable(), nextPage: count.nullable(),
  }),
  list_database_row_ids: z.looseObject({ dashboardId: string, rowIds: z.array(string), offset: count, limit: count, nextOffset }),
  list_databases: z.looseObject({ databases: records }),
  list_all_databases: z.looseObject({ success, data: records }),
  resolve_database_alias: z.looseObject({ alias: string, found: z.boolean(), lookupError: string.optional() }),
  get_database_data: data,
  get_database_entity: data,
  create_database: z.looseObject({ databaseId: string, dashboardId: string.optional(), viewId: string.optional() }),
  duplicate_database: z.looseObject({ databaseId: string, renamed: z.boolean().optional(), error: string.optional() }),
  create_view: z.looseObject({ viewId: string, configured: z.boolean().optional(), error: string.optional() }),
  duplicate_view: z.looseObject({ viewId: string }),
  add_database_column: newColumn,
  add_lookup_column: newColumn,
  add_relation_column: newColumn,
  delete_database_column: columnEdit,
  rename_database_column: columnEdit,
  reorder_database_columns: columnEdit,
  set_column_width: columnEdit,
  add_database_row: z.looseObject({ ...target, entity: string, rowUuid: string, success }),
  batch_put_database_data: z.looseObject({
    success: z.boolean(), createdRowIds: z.array(string).optional(), requestedRowIds: z.array(string).optional(),
    error: string.optional(), recommendation: string.optional(),
  }),
  export_csv: z.looseObject({ ...paging, ...target, format: z.literal("csv"), delimiter: string }),
  get_database_rows: z.looseObject({
    rows: z.array(z.looseObject({ rowUuid: z.string(), cells: z.record(z.string(), z.unknown()) })),
    columnKeys: z.array(z.string()), meta,
    nextPage: count.nullable(),
  }),
  get_database_schema: z.looseObject({ columns: records, schemaHash: hash, filters: z.unknown().optional() }),
  fusebase_direct_tool_call: z.object({ result: z.unknown() }),
  list_isolated_stores: z.looseObject({ stores: records }),
  count_isolated_sql_rows: z.looseObject({ ...stage, tableName: string, count }),
  list_isolated_store_revisions: z.looseObject({ ...stage, revisions: z.array(revisionInfo), total: count, nextOffset }),
  create_isolated_store_checkpoint: z.looseObject({ ...stage, revision: revisionInfo }),
  list_isolated_store_stages: z.looseObject({ storeId: string, stages: records }),
  list_isolated_sql_tables: z.looseObject({ tables: records }),
  get_isolated_sql_stats: z.looseObject({ ...stage, databaseName: string, schemaName: string, tableCount: count, totalRowCount: count, tables: records }),
  describe_isolated_sql_table: z.looseObject({ ...stage, schemaName: string, tableName: string, columns: records }),
  get_isolated_sql_migration_status: z.looseObject({
    canApply: z.boolean(), isDrifted: z.boolean(), requiresBaselineAdoption: z.boolean(),
    appliedCount: count, pendingCount: count, appliedMigrations: records,
    expectedLastAppliedVersion: count.nullable(), expectedLastAppliedChecksum: string.nullable(),
  }),
  select_isolated_sql_rows: z.looseObject({ rows: records, total: count.optional(), nextOffset: nextOffset.optional() }),
  query_isolated_sql: z.looseObject({ rows: records, rowCount: count.optional() }),
  get_guide: z.looseObject({ ...paging, section: string, slug: string, format: z.literal("markdown") }),
  search_guides: z.looseObject({ query: z.string(), count, total: count, nextOffset, available: count, indexed: count, results: records }),
  list_guide_sections: z.looseObject({ total_guides: count, sections: z.array(z.object({ name: z.string(), count })) }),
}));

export function outputSchema(name: string) {
  return outputs.get(name);
}
