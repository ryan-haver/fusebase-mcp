/** Connection options for at least one mode of each local tool. Keep in sync with the client routes. */
export const connections = ["gate", "dashboards", "web", "gate+web", "cli", "local"] as const;
export type Connection = typeof connections[number];

const routes = new Map<string, readonly Connection[]>();
function connect(options: readonly Connection[], names: string[]) {
  for (const name of names) {
    if (routes.has(name)) throw new Error(`Duplicate connection metadata for ${name}.`);
    routes.set(name, options);
  }
}

connect(["local"], [
  "check_version", "get_guide", "list_agent_profiles", "list_guide_sections", "search_guides",
  "search_tools", "set_tool_tier", "switch_active_profile",
]);

connect(["gate", "dashboards", "web"], [
  "check_session_health",
]);

connect(["gate", "web"], [
  "append_page_content", "apply_isolated_sql_migrations", "batch_insert_isolated_sql_rows", "create_folder",
  "create_isolated_store", "create_page", "execute_isolated_sql", "get_member_roles", "get_members",
  "get_page", "get_page_content", "get_portal", "get_portal_navigation_menu", "get_portal_pages",
  "get_portal_theme", "get_tags", "get_workspace_portal", "insert_isolated_sql_row", "list_folders",
  "list_isolated_sql_tables", "list_isolated_stores", "list_pages", "list_portal_clients", "list_portals",
  "list_workspaces", "move_page", "query_isolated_sql", "search_pages", "select_isolated_sql_rows",
  "update_page", "update_page_content", "update_page_tags",
]);

connect(["gate"], [
  "list_org_groups", "get_group_access",
  "attach_gate_file", "count_isolated_sql_rows", "create_isolated_store_checkpoint", "list_isolated_store_revisions", "stage_portal_page",
  "copy_page", "create_portal", "create_workspace_tag", "describe_isolated_sql_table",
  "download_folder_file", "fusebase_token_create", "fusebase_token_get", "fusebase_token_list",
  "fusebase_token_permission_catalog", "fusebase_token_revoke", "get_isolated_sql_migration_status",
  "get_isolated_sql_stats", "get_portal_block", "invite_portal_client", "list_folder_files",
  "list_isolated_store_stages", "list_portal_blocks", "set_page_favorite", "trash_workspace_items",
]);

connect(["gate", "dashboards"], [
  "fusebase_direct_tool_call", "fusebase_discover_operations", "fusebase_gate_whoami",
]);

connect(["dashboards", "web"], [
  "add_database_row", "batch_put_database_data", "create_view", "delete_database_row", "delete_relation",
  "fusebase_swarm_task_transition", "get_dashboard_detail", "get_database_data", "get_database_detail",
  "get_database_entity", "get_database_entity_templates", "get_database_rows", "get_database_schema",
  "get_relation_rows", "link_database_rows", "list_all_databases", "list_dashboards", "list_database_relations",
  "list_database_row_ids", "list_databases", "move_kanban_card", "reorder_database_rows", "resolve_database_alias",
  "set_view_grouping", "set_view_representation", "unlink_database_rows", "update_database_cell", "update_view",
]);

connect(["gate+web"], [
  "create_portal_magic_link",
]);

connect(["cli"], [
  "fusebase_cli_app_update", "fusebase_cli_deploy", "fusebase_cli_init", "fusebase_cli_list_apps",
  "fusebase_cli_logs", "fusebase_cli_secret_create", "fusebase_cli_secret_list", "fusebase_cli_sidecar_add",
  "fusebase_cli_sidecar_list", "fusebase_cli_sidecar_remove", "fusebase_cli_status", "fusebase_cli_update",
]);

connect(["web"], [
  "add_database_column", "add_lookup_column", "add_relation_column", "check_portal_availability",
  "create_automation_flow", "create_automation_folder", "create_dashboard_table", "create_database",
  "create_interactive_app_page", "create_task", "delete_automation_flow", "delete_automation_folder",
  "delete_dashboard", "delete_database", "delete_database_column", "delete_page", "delete_task",
  "delete_view", "download_attachment", "duplicate_database", "duplicate_view", "export_csv",
  "fusebase_poll_mentions", "fusebase_post_comment", "fusebase_reply_comment", "fusebase_resolve_thread",
  "fusebase_swarm_init", "fusebase_work_run_agent", "fusebase_work_scrape_url", "fusebase_work_trigger_n8n",
  "get_active_import_status", "get_activity_stream", "get_agent_public_profile", "get_ai_agent_favorites",
  "get_ai_assistant_state", "get_ai_usage", "get_automation_flags", "get_automation_flow",
  "get_automation_user", "get_billing_info", "get_comment_threads", "get_dashboard_templates",
  "get_file_count", "get_labels", "get_mention_entities", "get_navigation_menu", "get_note_tags",
  "get_org_features", "get_org_limits", "get_org_permissions", "get_org_trials", "get_org_usage",
  "get_page_attachments", "get_recent_pages", "get_recently_updated_notes", "get_task_count",
  "get_task_description", "get_task_time_tracking", "get_task_usage", "get_tasks_workspace_summary",
  "get_usage_summary", "get_user_preferences", "get_workspace_detail", "get_workspace_emails",
  "get_workspace_info", "get_workspace_members_v1", "get_workspace_premium_status", "import_csv",
  "list_agents", "list_ai_agent_categories", "list_ai_agent_threads", "list_automation_flows",
  "list_automation_folders", "list_automation_pieces", "list_files", "list_flow_runs", "list_task_lists",
  "publish_page_to_portal", "refresh_auth", "rename_database_column", "reorder_database_columns",
  "search_tasks", "set_column_width", "set_sidebar_collapsed", "trigger_automation_flow",
  "update_automation_flow", "update_database", "update_task", "upload_file",
]);

export function toolConnections(name: string): readonly Connection[] {
  const options = routes.get(name);
  if (!options) throw new Error(`Missing connection metadata for ${name}.`);
  return options;
}

/** Used by the offline audit to catch retired tools as well as additions. */
export function connectionNames() {
  return [...routes.keys()];
}
