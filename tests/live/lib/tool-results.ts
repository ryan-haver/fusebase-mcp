/**
 * Types of the text payloads exercised by the live suites. The harness deliberately tests
 * the original text representation as well as the SDK's structured output validation.
 * Calls without a known contract return unknown. Keep runtime assertions at the call sites.
 */
import type { FusebaseClient } from "../../../src/client.js";
import type { Dashboard, Database, DashboardResult } from "../../../src/dashboard-reads.js";
import type { GatewayWhoami } from "../../../src/gate-bridge.js";
import type { DashboardViewColumn, FusebaseCommentThread, FusebaseTask, FusebaseTaskListsResponse } from "../../../src/types.js";

type Result<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;
type Fields = Record<string, unknown>;
type Success = { success: boolean };
type CreatedDatabase = { databaseId: string; dashboardId: string; viewId: string };
type CreatedView = { viewId: string; id?: string; data?: { global_id: string } };
export type AddedColumn = { columnKey: string; column?: { key: string }; key?: string };
export type ListedPage = { id: string; title: string };
export type ListedFolder = { id: string; name: string; children?: ListedFolder[] };
export type Thread = FusebaseCommentThread & { commentList?: { text: string }[] };
export type View = NonNullable<Dashboard["views"]>[number];
export type Flow = {
  id: string; displayName?: string; status: string; publishedVersionId?: string;
  version?: { displayName: string; trigger?: {
    settings?: { pieceName: string; triggerName: string };
    nextAction?: { name: string; settings?: { sourceCode?: { code: string }; input?: Fields } };
  } };
};
export type FlowRun = { id: string; flowId: string; status: string; steps?: Record<string, { status: string; output?: Fields }> };
type AutomationList<T> = T[] | { data: T[] };
type AgentResult = { threadId: string; text: string; status: string; events: { type: string; content?: { name?: string; parameters?: Fields } }[] };
type CliResult = { success: boolean; stdout: string; stderr: string; exitCode: number | null };

interface Results {
  fusebase_cli_status: import("../../../src/cli-manager.js").CliStatus;
  list_folder_files: { workspaceId: string; parentId: string; files: Fields[]; nextOffset: number | null; total: number };
  get_portal_pages: Fields[];
  list_portal_blocks: { blocks: { blockId: string; draftOnly: boolean; type: string }[] };
  get_portal_block: { blockId: string; draftOnly: boolean; type: string };
  fusebase_discover_operations: Fields;
  check_session_health: {
    status: string; authenticated: boolean; authMode: string; ageHours: number | null; workspaceCount: number | null;
    gateError?: string; error?: string; tenantMismatch?: boolean;
    gateOrgId?: string; gateConnected?: boolean; routes?: { web?: { state: string } };
    markdownV3Permissions?: { read: boolean; write: boolean };
  };
  list_agent_profiles: { profiles: Fields[] };
  list_workspaces: Result<FusebaseClient["listWorkspaces"]>;
  get_workspace_detail: Result<FusebaseClient["getWorkspaceDetail"]>;
  get_members: Fields[];
  list_org_groups: { total: number; groups: { id: string; name: string; role?: string }[] };
  get_group_access: { group: { id: string }; assignments?: { workspaceId: string; role: string }[] };
  list_pages: { pages: ListedPage[]; total: number; nextOffset: number | null };
  search_pages: { pages: ListedPage[]; match: string };
  search_tools: { results: Array<{ name: string; active: boolean; inputSchema?: Fields }> };
  get_page: Fields;
  create_page: { id: string; contentWritten: boolean; contentError?: string };
  create_folder: { id: string };
  create_interactive_app_page: { id: string; contentWritten: boolean };
  move_page: Success & Result<FusebaseClient["movePageAndResolve"]>;
  list_folders: ListedFolder[];
  get_workspace_emails: Result<FusebaseClient["getWorkspaceEmails"]>;
  get_mention_entities: Result<FusebaseClient["getMentionEntities"]>;
  get_task_usage: Result<FusebaseClient["getTaskUsage"]>;
  get_org_permissions: Result<FusebaseClient["getOrgPermissions"]>;
  get_tags: string[] | Result<FusebaseClient["getTags"]>;
  get_page_attachments: { id: string; name: string }[];
  get_comment_threads: Thread[];
  list_task_lists: FusebaseTaskListsResponse;
  search_tasks: { tasks: FusebaseTask[]; total: number; offset: number; limit: number; nextOffset: number | null };
  list_agents: Result<FusebaseClient["listAgents"]>;
  get_ai_assistant_state: { promptSuggestions: unknown[] };
  list_ai_agent_threads: { id: string }[];
  fusebase_work_run_agent: AgentResult;
  fusebase_work_scrape_url: AgentResult;
  list_portals: Result<FusebaseClient["listPortals"]>;
  search_guides: { results: { title: string; section: string; slug: string }[] };
  list_dashboards: Result<FusebaseClient["listDashboards"]>;
  list_all_databases: Result<FusebaseClient["listAllDatabases"]>;
  create_database: CreatedDatabase;
  create_dashboard_table: DashboardResult<Dashboard>;
  get_database_detail: DashboardResult<Database & { metadata?: Fields }>;
  get_dashboard_detail: DashboardResult<Dashboard>;
  get_database_entity_templates: { data: unknown[] };
  get_database_data: Result<FusebaseClient["getDatabaseData"]>;
  list_database_row_ids: Result<FusebaseClient["listDatabaseRowIds"]>;
  get_database_rows: Result<FusebaseClient["getDatabaseRows"]>;
  get_database_schema: DashboardViewColumn[];
  add_database_column: AddedColumn;
  add_lookup_column: AddedColumn;
  add_relation_column: AddedColumn & { relationId: string; id?: string };
  add_database_row: Success & { rowUuid: string };
  batch_put_database_data: Success & { createdRowIds: string[] };
  update_database_cell: Success;
  reorder_database_rows: Success;
  set_view_representation: Success;
  set_view_grouping: Success;
  move_kanban_card: Success;
  create_view: CreatedView;
  duplicate_view: CreatedView;
  duplicate_database: { databaseId: string; id?: string };
  fusebase_swarm_init: Success & CreatedDatabase & { statusColumnKey: string; roleColumnKey: string; auditColumnKey: string };
  fusebase_swarm_task_transition: Success & { audit: { newStatus: string }; auditStored: boolean; handoverStored: boolean };
  list_automation_folders: { data: { id: string; displayName: string }[] };
  create_automation_folder: { id: string };
  list_automation_flows: AutomationList<Flow>;
  get_automation_flow: Flow;
  create_automation_flow: { id: string };
  list_flow_runs: AutomationList<FlowRun>;
  list_automation_pieces: AutomationList<Fields>;
  list_isolated_stores: Result<FusebaseClient["listIsolatedStores"]>;
  create_isolated_store: Result<FusebaseClient["createIsolatedStore"]>;
  list_isolated_store_stages: { stages: { stage: string; status: string }[] };
  get_isolated_sql_migration_status: Result<FusebaseClient["getIsolatedStoreSqlMigrationStatus"]>;
  describe_isolated_sql_table: { tableName: string; columns: Fields[] };
  count_isolated_sql_rows: { count: number };
  list_isolated_store_revisions: { revisions: { stage: string; globalId: string }[] };
  get_isolated_sql_stats: { tables: { tableName: string }[] };
  query_isolated_sql: Result<FusebaseClient["queryIsolatedStoreSql"]>;
  select_isolated_sql_rows: Result<FusebaseClient["selectIsolatedStoreSqlRows"]>;
  fusebase_gate_whoami: GatewayWhoami & { data?: GatewayWhoami };
  fusebase_token_list: { data: { data: Fields[] } };
  fusebase_token_create: { data: { data: { global_id: string } } };
}

export type LiveResult<K extends string> =
  K extends keyof Results ? Results[K] : K extends `fusebase_cli_${string}` ? CliResult : unknown;
