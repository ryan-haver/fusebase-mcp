# FuseBase connections and API coverage

The [MCP v2 bridge](MCP-V2.md) negotiates separately with each service. Client-facing features work even when the upstream service uses an earlier protocol. The available operations depend on the tenant and permissions. A local tool may implement several modes or call several upstream operations. [The generated tool reference](TOOLS.md) shows the supported connection choices. `search_tools` can filter them by `connection` and `readOnly`. The filter describes implemented paths. To see what your credentials can use, check `check_session_health` and inspect the current catalog.

| Connection | How to configure it | Start here |
| --- | --- | --- |
| `gate` | `FUSEBASE_GATE_TOKEN` for `https://gate-mcp.thefusebase.com/mcp` | `list_workspaces`, `search_pages` |
| `dashboards` | `FUSEBASE_DASHBOARDS_TOKEN` for `https://dashboards-mcp.thefusebase.com/mcp` | `list_dashboards` |
| `web` | Tenant hostname, organization ID and a [web session](OPERATIONS.md#web-sessions-and-profiles) | `list_workspaces`, `search_tasks` |
| `gate+web` | Both Gate and a web session in the same organization | Verify portal membership before a magic link |
| `cli` | A separately installed and authenticated FuseBase CLI on the server host | `fusebase_cli_status` |
| `local` | No FuseBase connection required for the basic operation | `search_tools`, `check_version`, `search_guides` |

Use the credential type and scope documented by [FuseBase Gate](https://thefusebase.com/guides/fusebase-ai/connect-external-ai-agents-to-fusebase-with-mcp/) and [Dashboards MCP](https://thefusebase.com/guides/mcp/). The bridge sends bearer tokens. Interactive OAuth in clients connected directly to the hosted service is a separate option. `FUSEBASE_TOKEN` is a fallback for either gateway. Only set it if the credential is intended for both. Legacy `GATE_MCP_TOKEN` and `DASHBOARDS_MCP_TOKEN` names are supported.

When using both tokens, align their organization and user permissions. Where the tenant is missing, the server discovers identity on demand. If both tenant settings are provided, use `check_session_health` to verify they agree with the tokens. A working token does not imply access to every workspace or permission. In hybrid mode a session generally takes precedence for classic edits and database operations. Use a separate token-only profile to exercise a token route reliably.

## Gate

- **Pages**. Use `search_pages` for ranked text, exact tag or substring title matching. Use `list_folders` and `list_pages` for traversal. Token-only `list_pages` is scoped to one folder. `list_folder_files` and `download_folder_file` handle files alongside notes. Use web tools to read note attachments or [attach a stored file through Gate](CONTENT.md#attach-a-stored-file-through-gate).
- **Classic editing**. Create pages and folders, append [formatted Markdown or literal text](CONTENT.md), move or copy a page and change favorites. Gate imports formatted content through its HTML input. Use `update_page_tags` with `mode: "add"` or `"remove"` for targeted changes. Full tag replacement, classic page replacement, task operations, the `upload_file` tool and comments require a web session. Verify IDs after moves. For access-change prompts review the upstream preview before supplying its exact `previewVersion`. If no preview is available to review, handle the move in FuseBase. `trash_workspace_items` moves verified page or folder IDs to recoverable Trash.
- **Markdown v3**. The [Gate SDK 2.34.1](https://www.npmjs.com/package/@fusebase/fusebase-gate-sdk/v/2.34.1) describes `getWorkspaceMarkdownNote`, `createWorkspaceMarkdownNote`, `appendWorkspaceMarkdownNoteContent` and `updateWorkspaceMarkdownNoteContent`. A temporary token with only `notes.markdown.read` and `notes.markdown.write` exposed all four and `addWorkspaceMarkdownNoteAttachment`. They were absent from the standard test identity. Check `check_session_health.markdownV3Permissions` and use discovery to verify availability. A missing field means Gate did not return an authenticated permission list. [Preview a replacement](CONTENT.md#native-markdown-v3) before submitting it with the approved revision and `confirm: true`.
- **Members and portals**. Read members, roles, portals, clients, navigation, pages and theme details where permitted. Gate client lists omit magic links. Inspecting drafts with `list_portal_blocks` or `get_portal_block` needs the upstream `portals.write` permission. Portal creation and invitations use Gate. Invitations can send email. Magic links need both a Gate membership check and a web session. Treat links as credentials.
- **Isolated SQL**. Choose the correct store and stage before a write. Use `list_isolated_store_stages`, `get_isolated_sql_stats` and `describe_isolated_sql_table` to inspect it. Keep values in parameters and prefer structured row operations. `execute_isolated_sql` requires explicit confirmation. Schema changes use an ordered migration bundle.

### Review workspace roles assigned to groups

With a Gate token authorized for these directory reads, use `list_org_groups` to see groups in the current organization. You can combine a numeric `userId` from `get_members`, an exact workspace ID and a group name substring to narrow the list.

```json
{
  "workspaceId": "workspace-id",
  "query": "operations",
  "limit": 25
}
```

Use the returned group ID with `get_group_access`. IDs are opaque. The default view shows workspace assignments including the role and whether the assignment is full or partial. To list numeric user IDs instead, set `view` to `"members"`.

```json
{
  "groupId": "group-id",
  "view": "workspaces",
  "limit": 25
}
```

Both tools paginate locally after checking the full response. Follow `nextOffset` until null. Results describe group relationships. Direct membership, per-page permissions and other grants can affect what a user can see. Verify those separately before drawing conclusions.

### Stage an existing page for portal review

Use `stage_portal_page` with the portal and source note in the same workspace. Choose `positionType` for a root entry or pass `parentId` for a nested page. The result identifies the draft branch and menu item.

```json
{
  "workspaceId": "workspace-id",
  "portalId": "portal-id",
  "noteId": "page-id",
  "positionType": "sidebar",
  "title": "Getting started"
}
```

Have the portal owner review the draft and publish in the customizer. Check the draft before retrying an interrupted request. The web action `publish_page_to_portal` changes page sharing immediately.

### Inspect a SQL store before changing it

Use `count_isolated_sql_rows` to estimate the scope of a change without loading row data. The same Gate conditions work with `select_isolated_sql_rows`. Choose either `where` for exact matches (including `null`) or `filters` for comparisons, sets, patterns and null tests.

```json
{
  "storeId": "store-id",
  "stage": "dev",
  "table": "orders",
  "filters": [
    { "column": "status", "operator": "in", "value": ["pending", "held"] },
    { "column": "total", "operator": "gte", "value": 100 }
  ]
}
```

Review `list_isolated_store_revisions` for the intended stage. `hasSnapshot` indicates snapshot metadata. Creating a checkpoint can consume physical storage. To request one, supply `storeId`, `stage`, `label` and `confirm: true` to `create_isolated_store_checkpoint`. Verify the revision and follow your organization's recovery procedure. This tool does not restore a store.

For migrations, inspect `get_isolated_sql_migration_status` with the target store, stage and complete bundle. Preview `apply_isolated_sql_migrations` (default `dryRun: true`). Review drift, pending changes and rollback plans. To apply, use Gate, send the same bundle, pin the returned `expectedLastAppliedVersion` and `expectedLastAppliedChecksum` and pass `dryRun: false` and `confirm: true`. The server checks the current journal again before applying. Stop on drift or baseline adoption requirements.

## Dashboards

1. Start with `list_dashboards` and follow `nextPage` until null. It works over a web session or a Dashboards token and includes standalone tables. The compact response can omit parent IDs and entity types. Use `list_databases` for those details and `list_all_databases` for nested database metadata. Keep `databaseId`, `dashboardId` (table) and `viewId` distinct.
2. Inspect `get_database_schema` for column keys. To include empty rows and retrieve IDs across the whole table, use `list_database_row_ids` with `dashboardId` and follow `nextOffset` until null. Use `get_database_rows` to map cells to names and obtain row UUIDs. Resolve ambiguous labels with keys. Prefer `cacheStrategy: "bypass"` for read-back after a write.
3. Edit a cell with `update_database_cell` or submit a group with `batch_put_database_data`. In a batch, `null` clears a value. Use `root_index_value` for an existing row and `create_new_row: true` for a new one. The batch returns `createdRowIds` in creation order. For a single row, `add_database_row` accepts a new `rowUuid` or generates one. If a write is unconfirmed, read the requested IDs before trying again. A caller-provided UUID helps reconcile a request and does not guarantee idempotency.
4. Inspect `list_database_relations` and `get_relation_rows` before linking. When deleting a relation, supply the owning `dashboardId` to check the target before removal. With **token-only** access, `unlink_database_rows` without `confirm` requests a preview. Verify the affected rows before confirming. **Web sessions execute immediately.** Passing only one row ID targets all its links. `unlinkAll: true` without IDs targets every link on the relation.
5. Creating a view and configuring its representation are separate steps. If only the first succeeds, use the returned view ID. The reviewed catalog exposed `assignRepresentationToView` while its domain guidance indicated more limited availability. Check permission and representation support before relying on it.

For long CSV exports, pass `maxLength` to `export_csv` and continue with `offset` and `contentHash` as for [page content](CONTENT.md#read-a-long-page). Each call fetches the full export. Concatenate the first text blocks before parsing CSV because a chunk can end inside a quoted field.

Column mutations use a web session. A fresh `get_database_schema` returns `schemaHash` in structured data. Pass `includeHash: true` for the hash in text. Supply `expectedSchemaHash` on the corresponding edit to catch outdated schemas. Operations on the same view serialize within one process. Other processes or the web UI can still edit concurrently.

### Read just the rows and columns you need

Use these arguments with `get_database_rows` after replacing the sample IDs and keys. The filter and sort apply to this read only. For an exact read-back, replace `filters` with `rowIds` and pass up to 100 IDs as separate strings. Omit `resolveNames` for friendly names, or set it to false to skip the schema lookup.

```json
{
  "dashboardId": "table-id",
  "viewId": "view-id",
  "columnKeys": ["item-name", "item-cost"],
  "filters": {"logic": "AND", "conditions": [{"key": "item-cost", "operator": "greater_than", "value": 100}]},
  "sort": {"by": "item-cost", "order": "DESC"},
  "cacheStrategy": "reset",
  "limit": 25,
  "resolveNames": false
}
```

Follow `nextPage` by passing it back as `page`. Stop at null. The same query options work on `get_database_data` and `get_database_entity` except for `resolveNames`. For Clients dashboards, try `cacheStrategy: "reset"` if results are stale. Selectors limit data in a request. Use upstream permissions for access control.

FuseBase ignores filters when given exact row IDs. The server rejects that combination. It also rejects filters or a sort with `cacheStrategy: "bypass"`, which can skip both. Use `"reset"` for fresh filtered or sorted reads. When the service returns a bypass result with zero pagination counters, the server checks every returned row and column against your selectors, then paginates the returned set locally. `meta.paginationSource` is `"returned_rows"` in that case and for empty results with zero counters. Repeated column labels keep their raw keys in `namedCells` so neither value is lost.

### Save view settings

`update_view` changes the shared view. For example, the following arguments replace its optional filter and sort. Use `filters: []` or `sorts: []` to clear that setting. Omitted settings are preserved. The server leaves required filters in force. A combined change to columns or the view name and its filters can partially succeed. Check the returned message and re-read the view before retrying.

```json
{
  "dashboardId": "table-id",
  "viewId": "view-id",
  "filters": [{"column": "item-cost", "op": "greater_than", "value": 100}],
  "sorts": [{"column": "item-cost", "direction": "desc"}]
}
```

For `import_csv`, verify the header row, mapping and target table before importing. For a task handoff with `fusebase_swarm_task_transition`, supply both `nextRole` and `roleColumnKey` to change the assignee role. The server reads the exact row and submits status, role and audit changes in one batch. It cannot lock out external editors.

## Look up Gate permissions

Use the read-only `fusebase_token_permission_catalog` tool with no arguments to list all registered permissions. For a smaller result, supply up to 256 Gate operation IDs or upstream MCP names. The lookup does not run them or issue a token.

```json
{
  "operations": ["getHealth", "getWorkspaceMarkdownNote", "updateWorkspaceMarkdownNoteContent"]
}
```

Read `structuredContent.catalog` or parse the text as JSON. `permissions` lists the distinct permission names. Each entry in `operations` preserves the request order and reports `requested`, `found`, `operationId` and `requiredPermission`. Only a matched operation with a null permission is public in the registry. Check `missing` for unrecognized names. The lookup rejects incomplete or inconsistent results.

Compare the returned requirements with `fusebase_gate_whoami` and the current operation catalog. An alternative grant can make an operation visible. Workspace and resource restrictions still apply. A registry entry alone cannot establish access.

## Inspect the current API

Use `fusebase_discover_operations` with `target: "gate"` or `"dashboards"`. Search with `query`, then pass a specific `opId` and follow `requiredPrompts` using `promptGroups`. Read the schema before using any unfamiliar operation. `fusebase_direct_tool_call` can make changes and is restricted to trusted deployments. Favor typed tools with validation and explicit confirmations.

For a small inventory, call `fusebase_discover_operations` with `{"target":"gate","compact":true,"limit":100}`. This lists names, schema versions and danger flags. Use `nextOffset` as `offset` and pass the first page's `catalogHash` as `expectedCatalogHash` on subsequent pages. Keep the same target, query and profile. If the hash changes, discard the partial list and restart at zero. A null next offset ends the list. Repeat for `dashboards`.

The hash covers the target, search terms and ordered matching summaries, including descriptive text. It does not read every full schema or establish that a call is authorized. Compare each operation's `schemaVersion` over time and fetch `schemaMode: "both"` for changes. A false or absent `dangerous` flag does not guarantee a read. The bridge omits organization defaults for Gate's `getHealth`, `listPermissionCatalog` and `resolveOperationPermissions`. The last operation requires `body.operations` when called directly.

On December 13, 2026, two discovery passes for one configured account returned 225 Gate and 28 Dashboards operations with matching schema versions and flags. Counts vary by permissions and release. See the [live validation record](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/LIVE-VALIDATION.md) for the operations exercised separately. The [earlier token measurements](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TOKEN-COVERAGE.md) apply to an earlier revision.

Additional references include the [FuseBase Sites guide](https://thefusebase.com/guides/fusebase-sites/managing-fusebase-sites-with-ai-agents-quick-guide/), [CLI and notes](https://thefusebase.com/guides/fusebase-vibe-code/fusebase-cli-and-working-with-notes-documents/), [MCP transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) and [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools).
