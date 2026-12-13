import { z } from "zod";

// Keep these contracts small so the extended catalog remains usable for model clients.
// Dynamic FuseBase values use a stable named field, preserving each service's full payload.
const text = z.string();
const count = z.number().int().nonnegative();
const yes = z.literal(true);
const record = z.looseObject({});
const records = z.array(record);
const items = z.array(z.unknown());
const unavailable = z.record(text, text).optional();
const taskQuota = z.union([z.looseObject({ count, limit: z.number().nullable(), reached: z.boolean() }), items]);
const usage = z.looseObject({ current: z.number(), max: z.number() });
const activity = z.looseObject({ notes: items, comments: items, mentions: items });
const command = z.looseObject({ success: z.boolean(), stdout: text, stderr: text, exitCode: z.number().int().nullable() });
const agent = z.looseObject({ success: yes, status: z.literal("completed"), text, threadId: text, events: records });
const comment = z.object({ workspaceId: text, threadId: text, result: z.unknown() });
const action = z.looseObject({ success: z.boolean(), message: text.optional() });
const query = z.looseObject({ success: z.boolean(), data: z.unknown() });
const dashboard = z.looseObject({ success: z.boolean(), data: record });
const trigger = z.object({ trigger: z.unknown() });
const flow = z.object({ flow: z.unknown() });
const portal = z.object({ portal: z.unknown() });

export const extendedOutputs = {
  get_org_usage: z.object({ usage: z.looseObject({
    traffic: usage.optional(), storage: usage.optional(), workspaces: usage.optional(),
    members: usage.optional(), guests: usage.optional(), clients: usage.optional(), ai: usage.optional(),
  }) }),
  get_org_limits: z.looseObject({
    workspaces: z.number(), storage: z.number(), traffic: z.number(), membersPerOrg: z.number(),
  }),
  get_usage_summary: usage.extend({ currentStorage: z.number(), maxStorage: z.number() }),
  get_org_features: z.object({ features: records }),
  get_org_permissions: z.looseObject({ workspaceMembers: items, permissions: z.union([record, items]) }),
  get_org_trials: z.object({ trials: items }),
  get_billing_info: z.looseObject({ credit: z.unknown(), activeCoupons: z.unknown(), couponTokens: z.unknown(), unavailable }),
  get_user_preferences: z.looseObject({
    notificationOptions: z.unknown(), webEditorVars: z.unknown(), lastOpenedWorkspaces: z.unknown(), unavailable,
  }),
  set_sidebar_collapsed: z.object({ success: yes, collapsed: z.boolean() }),
  get_workspace_detail: z.looseObject({ globalId: text, orgId: text }),
  get_workspace_emails: z.object({ emails: z.array(z.looseObject({ workspaceId: text, notesEmail: text, userId: z.union([z.number(), text]) })) }),
  get_workspace_info: z.looseObject({ orgId: text }),
  get_workspace_members_v1: z.object({ members: items }),
  get_workspace_premium_status: z.object({ status: z.unknown() }),
  get_recently_updated_notes: z.object({ notes: z.unknown() }),
  get_note_tags: z.object({ tags: z.array(text) }),
  get_file_count: z.object({ count, workspaceId: text.optional() }),
  get_active_import_status: z.object({ importStatus: z.unknown() }),
  get_navigation_menu: z.object({ menu: records }),
  get_task_description: z.object({ description: z.unknown() }),
  get_task_usage: z.looseObject({ deadlineDates: taskQuota, reminders: taskQuota }),
  get_task_count: z.object({ workspaceId: text, count }),
  get_tasks_workspace_summary: z.object({ summary: items }),
  get_task_time_tracking: z.object({ timeData: z.unknown() }),
  get_activity_stream: activity,
  get_mention_entities: z.object({ entities: z.union([records, z.looseObject({ members: records, folders: records, workspaces: records })]) }),
  fusebase_poll_mentions: activity,
  fusebase_post_comment: z.object({ workspaceId: text, pageId: text, result: z.unknown() }),
  fusebase_reply_comment: comment,
  fusebase_resolve_thread: comment,

  list_agents: z.object({ agents: records }),
  list_ai_agent_categories: z.object({ categories: records }),
  get_ai_assistant_state: z.object({ state: z.unknown() }),
  list_ai_agent_threads: z.object({ threads: items }),
  get_ai_agent_favorites: z.object({ favs: items }),
  get_agent_public_profile: z.object({ publicProfile: z.unknown() }),
  get_ai_usage: usage,
  fusebase_work_run_agent: agent,
  fusebase_work_scrape_url: agent,
  fusebase_work_trigger_n8n: trigger,

  get_portal_pages: z.object({ pages: records }),
  get_portal: portal,
  get_portal_theme: z.object({ theme: z.unknown() }),
  get_portal_navigation_menu: z.object({ menu: z.unknown() }),
  get_workspace_portal: portal,
  list_portal_clients: z.object({ clients: z.unknown() }),
  invite_portal_client: z.object({ portalId: text, userId: count, hasSignInLink: z.boolean(), isFullAccess: z.boolean() }),
  create_portal_magic_link: z.object({ portalId: text, delivery: z.literal("text") }),
  create_interactive_app_page: z.looseObject({
    id: text, pageUrl: text, appUrl: text, contentWritten: z.boolean(), error: text.optional(), recovery: text.optional(),
  }),

  get_database_detail: dashboard,
  get_dashboard_detail: dashboard,
  get_dashboard_templates: z.object({ templates: z.unknown() }),
  get_database_entity_templates: z.looseObject({ success: z.boolean(), data: records, nextPage: count.nullish() }),
  create_dashboard_table: z.object({ table: z.unknown() }),
  delete_database_row: action,
  link_database_rows: query,
  unlink_database_rows: action.extend({ confirmationRequired: z.boolean().optional(), preview: z.unknown().optional() }),
  get_relation_rows: query,
  reorder_database_rows: action,
  move_kanban_card: action,
  list_database_relations: query,
  delete_relation: action,
  update_database: action,
  delete_database: action,
  delete_dashboard: action,
  update_view: action,
  set_view_representation: action,
  delete_view: action,
  import_csv: query,
  set_view_grouping: action,
  update_database_cell: action,
  fusebase_swarm_init: z.looseObject({
    success: z.boolean(), dashboardId: text.optional(), viewId: text.optional(), databaseId: text.optional(),
    availableRoles: z.array(text).optional(), workflowStages: z.array(text).optional(),
    transitionArgs: record.optional(), created: record.optional(), error: text.optional(),
  }),
  fusebase_swarm_task_transition: z.looseObject({ success: yes, audit: record, auditStored: z.boolean(), handoverStored: z.boolean() }),

  get_automation_flags: z.object({ flags: z.unknown() }),
  list_automation_folders: z.looseObject({ data: records }),
  create_automation_folder: z.looseObject({ id: text, projectId: text, displayName: text }),
  delete_automation_folder: z.object({ success: yes, folderId: text }),
  get_automation_user: z.looseObject({ id: text, email: text }),
  list_automation_flows: z.object({ flows: z.unknown() }),
  get_automation_flow: flow,
  create_automation_flow: flow,
  update_automation_flow: flow,
  delete_automation_flow: z.object({ success: yes, flowId: text }),
  trigger_automation_flow: trigger,
  list_flow_runs: z.object({ runs: z.unknown() }),
  list_automation_pieces: z.object({ pieces: z.unknown() }),

  create_isolated_store: z.looseObject({ id: text, alias: text, engine: text, storeType: text }),
  execute_isolated_sql: z.looseObject({ rowCount: count, message: text.optional() }),
  insert_isolated_sql_row: action.extend({ row: record.optional() }),
  batch_insert_isolated_sql_rows: action.extend({ insertedCount: count }),
  apply_isolated_sql_migrations: z.looseObject({
    appliedCount: count, appliedVersions: z.array(count), status: record, dryRun: z.boolean().nullish(),
  }),
  fusebase_token_list: z.object({ tokens: z.unknown() }),
  fusebase_token_create: z.object({ delivery: z.literal("text"), permissionCount: count, scopeCount: count }),
  fusebase_token_get: z.object({ token: z.unknown() }),
  fusebase_token_revoke: z.object({ revocation: z.unknown() }),
  fusebase_token_permission_catalog: z.object({ catalog: z.unknown() }),
  fusebase_gate_whoami: z.looseObject({
    target: z.enum(["gate", "dashboards"]), protocolVersion: text.optional(),
    org: record.nullish(), auth: record.nullish(), server: record.nullish(), defaults: record.nullish(),
  }),
  fusebase_discover_operations: z.looseObject({
    target: z.enum(["gate", "dashboards"]), mode: z.enum(["list", "operation", "guidance"]),
    total: count.optional(), offset: count.optional(), nextOffset: count.nullish(), operations: records.optional(),
    catalogHash: text.optional(),
    operation: z.unknown().optional(), guidance: z.unknown().optional(),
  }),

  fusebase_cli_status: z.looseObject({ installed: z.boolean(), version: text.optional(), authenticated: z.boolean().optional() }),
  fusebase_cli_update: command,
  fusebase_cli_init: command,
  fusebase_cli_list_apps: command,
  fusebase_cli_deploy: command,
  fusebase_cli_sidecar_add: command,
  fusebase_cli_sidecar_list: command,
  fusebase_cli_sidecar_remove: command,
  fusebase_cli_secret_create: z.object({ success: z.boolean(), exitCode: z.number().int().nullable() }),
  fusebase_cli_secret_list: command,
  fusebase_cli_logs: command,
  fusebase_cli_app_update: command,
} satisfies Record<string, z.ZodObject>;
