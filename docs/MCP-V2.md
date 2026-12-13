# Using the MCP v2 features

The FuseBase server package has its own version, `3.0.0-beta.2`. It uses the [TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) for both sides of the connection. MCP uses dates for [protocol revisions](https://modelcontextprotocol.io/specification/2026-07-28/changelog). A v2 client can still negotiate an older revision.

## Check what your client supports

1. Call `check_version` with `{}` or read `fusebase://status`. Neither contacts FuseBase. Inspect `mcp.sdk`, `mcp.protocolVersion` and `mcp.features`. Use the status resource to check `canChangeTier`, `readOnly` and `activeTools`.
2. Call `check_session_health` to test access online. Each Gate and Dashboards connection negotiates independently. The upstream version appears in that route's `protocolVersion`. The two services both chose `2025-11-25` in the December 12, 2026 read-only verification.
3. Call `search_tools` with `{"query":"page content","readOnly":true}`. If the host renders [MCP Apps](https://modelcontextprotocol.io/extensions/apps/build), open the tool explorer, filter by connection and choose **View schema**. The explorer calls only `search_tools`. A text client can get the same schema by passing `{"name":"get_page_content"}`.
4. Try `search_pages` with the workspace ID from `list_workspaces`. In a form-capable client, omit `query` to get a search box. In scripts, pass the query directly. Request `includeLinks` to get clickable resources where available.

```json
{"workspaceId":"WORKSPACE_ID","query":"Quarterly plan","includeLinks":true,"limit":5}
```

The text block remains first. Code can use `structuredContent.pages` and follow a `resource_link` in `content`. Pass `includeLinks: true` for up to ten links for the active profile under an unfiltered policy. Links use IDs already returned. Opening a link is a separate read.

| Tool | Linked resource |
| --- | --- |
| `search_pages`, `list_pages`, `get_recent_pages` | Classic or native Markdown page |
| `search_tasks`, `list_task_lists` | Workspace task description |
| `list_dashboards`, `list_databases` | View schema |
| `list_all_databases` | Database details |
| `get_database_rows` | One fresh row in the same view, with **all available cells** even if the earlier request selected only a few columns |
| `list_portals` | Portal client list |
| `search_guides` | Downloaded guide |

For large documents, use [chunked reads](CONTENT.md) with `get_page_content`.

## Compatibility

| Capability | Stdio | HTTP with `2026-07-28` | Earlier HTTP clients |
| --- | --- | --- | --- |
| Discovery | Client selects modern discovery or legacy initialization | `server/discover`, then independent POSTs | `initialize` and version negotiation |
| Default catalog | 36 core, 200 with `all` | 32 fixed, 175 with `all` | 33 core, 176 with `all` for standard sessions |
| Switching tiers | Supported on unrestricted sessions | Choose at startup | Supported for standard sessions |
| Forms | Modern input rounds or the SDK's legacy elicitation adapter | Signed request state on the next POST | Clients with form support and a working two-way session |
| [Events](#poll-external-changes) | Modern clients with opt-in | Opt-in | Unavailable |
| [OAuth](OPERATIONS.md#oauth-access-for-managed-clients) | Host process controls access | Per-request validation and step-up scopes | Stateless HTTP with the same scopes |
| Background reads | Modern Tasks clients | Modern Tasks clients | Inline results |
| Change notifications | `subscriptions/listen` or legacy notifications | Long-lived `subscriptions/listen` POST | Session callbacks, disabled in JSON-only stateless mode |
| ID suggestions | IDs observed in this session | Static completions only | IDs observed in this session, except stateless mode |
| Progress and cancellation | Supported | Progress on the request stream, disconnect to cancel | Standard sessions support both, JSON-only mode is limited |

Counts assume no additional filters. `--starter` selects 20 read tools. `FUSEBASE_READ_ONLY`, a fixed allowlist or disabled tier selection can further restrict the catalog. `MCP_STATELESS=true` also fixes the earlier HTTP catalog at 32 or 175 and disables legacy SSE. Modern HTTP always applies the remote restrictions. See [HTTP deployment](OPERATIONS.md#network-deployment).

The upstream bridge negotiates automatically and bounds response sizes. It does not forward client forms, task handles, client instructions or subscription traffic to FuseBase. An unsupported interactive upstream response, ambiguous timeout or malformed write response stops the call. Check the target before retrying. If an older gateway explicitly rejects a missing or expired session, the bridge can open one replacement session.

## Guided workflows and discovery

The [Skills extension](https://ts.sdk.modelcontextprotocol.io/v2/servers/skills.html) exposes bundled, read-only instructions with digests. Use the SDK's `SkillsClient` or list resources and read the advertised `skill://` URIs. These files contain no account data. They are separate from the optional FuseBase documentation download.

| Workflow | Purpose |
| --- | --- |
| `fusebase-find` | Check routes, choose tools and inspect schemas |
| `fusebase-pages` | Find a page, read consistent chunks and cite the source |
| `fusebase-tables` | Choose the right table, view and columns, then page through rows |
| `fusebase-edit` | Review changes, use a revision and verify the resulting document |

The server advertises only workflows supported by the permitted tool set. Starter and packaged clients get the first three and both interactive views. A narrower filter hides this guidance. Explicit tool filters and starter mode always exclude prompts and workspace resource reads. The two MCP Apps are self-contained HTML resources with no remote assets. `mcp.features.explorer` and `resultViews` reflect server policy. `clientSupportsExplorer` means the host declares the MCP Apps MIME type. Each host chooses whether to render a view.

- **Tool explorer** uses `ui://fusebase/tool-explorer.html` for `search_tools`. The app can call only the catalog search when supported by the host.
- **Results** uses `ui://fusebase/results.html` for `search_pages`, `list_pages`, `get_recent_pages`, `list_dashboards`, `get_database_schema` and `get_database_rows`. Expand a page or dashboard, filter the returned records, sort by a column or select a row ID for the original cells. The grid previews 40 columns. Local paging changes the display only. Follow `nextPage` or `nextOffset` in a separate tool request for additional records. The viewer makes no calls.

Every one of the [200 tools](TOOLS.md) declares an output schema. `search_tools` with an exact name returns both input and output schemas. Use the annotation hints to inform review. Check `isError` first, including on a result that contains recovery IDs after a partial write. Variable upstream payloads can carry additional fields. Long page bodies and file bytes stay in content blocks to avoid sending a second copy. For variable replies, read the named key in the output schema. The direct operation bridge keeps arbitrary JSON inside `structuredContent.result`, including modern scalar responses. Existing text shapes are retained. Token creation, portal invitations and magic links return receipts without copying one-time secrets into structured output. Treat the text itself as private.

On unfiltered sessions, prompt and URI completions use local options and up to 500 recent IDs from successful calls. These expire after five minutes and clear on profile switch. No background lookup is needed. In a per-request deployment use the IDs in the returned results.

## Reviews and form input

`FUSEBASE_REVIEW` controls the built-in review step. For all modes, review the intended target and action in your client. A form answer is a client assertion. Use upstream permissions and server policy for authorization.

| Value | Behavior |
| --- | --- |
| `auto` (default) | Ask clients that support forms for confirmation of selected high-impact actions. Other clients retain direct execution. |
| `destructive` | Require confirmation for the same actions. A missing form capability blocks them. |
| `writes` | Require confirmation for all operations classified as writes or mixed, excluding local profile and tier selection. |
| `off` | Skip action reviews. Interactive search remains available. |

High-impact actions include deletes, moving items to trash, replacing page contents, portal sharing and invitations, magic links, public databases, bulk row updates, token creation and revocation, public file uploads, creating portals, stores, checkpoints and hosted products, hosted deployments and access changes, direct operations outside the known read set, activating or publishing a flow, running an automation and applying SQL migrations. Ordinary edits, adds and appends can also change data. Choose `writes` for broad coverage. Existing revision, overwrite and migration checks still apply after approval.

A [multi-round request](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) can return `resultType: "input_required"` with an elicitation form. Show the original arguments to the reviewer. Return the original request and exact `requestState` with the answer in `inputResponses`. Let the [SDK handle the round trip](https://ts.sdk.modelcontextprotocol.io/v2/servers/input-required.html) when possible. Do not synthesize consent. The confirmation checkbox must be true. A decline, cancellation, changed request or invalid state prevents dispatch.

For [native Markdown replacements](CONTENT.md#native-markdown-v3), omit `confirm` to obtain a local preview. It sends no write and emits no resource change. Show the draft and target to the user. After approval, resubmit with `confirm: true` and the same revision. The review form for that write identifies the target, revision, size and draft digest without copying the page text. Server review and Gate confirmation are independent. A client without form support still needs explicit approval before setting `confirm`.

The server keeps a random nonce and digest of the normalized action with its profile and request scope. Tokens are signed, single-use and expire in five minutes. Up to 2,048 pending forms share a process. They occupy no active tool slot while a person decides. Restarting discards pending state. Keep consecutive rounds on the same process. A queued or approved action may still fail, so check its final result.

## Long reads and change notifications

A fixed tool set without an eligible read omits the Tasks capability and reports `taskAfterMs: 0`. The [Tasks extension](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html) is optional. A modern client declares `io.modelcontextprotocol/tasks` in `clientCapabilities.extensions` on each request and handles `resultType: "task"`. `mcp.features.backgroundReads` reports whether both sides enabled it. Set `FUSEBASE_TASK_AFTER_MS` to an integer between 0 and 60000. Default is 2000, or 0 with `MCP_STATELESS=true`. Zero disables promotion.

- The server can promote slow `get_page_content`, `search_pages`, `list_dashboards`, `list_all_databases`, `list_database_row_ids`, `get_database_schema`, `get_database_rows`, `export_csv` and `fusebase_discover_operations` calls. Fast results, form rounds, alternate profiles, writes and unsupported clients complete inline. Requested progress stays on the original call until a task handle is returned.
- Poll `tasks/get` with the returned `taskId`, respecting `pollIntervalMs`. Inspect `status` and then `result.isError` for completed tools. Use `tasks/cancel` to stop work. The current reads finish all interactive steps before promotion, so `tasks/update` accepts stale answers without starting work.
- To receive status directly, include `notifications.taskIds` in `subscriptions/listen`. Check which IDs were acknowledged. Each `notifications/tasks` carries the same task detail as polling. You can mix task and resource filters. SDK versions that discard extension fields from the acknowledgment should use polling. Keep task IDs confidential.
- Retention is five minutes from promotion, in memory, with up to 64 tasks per stdio server or HTTP listener. The result budget is 4 MiB per task and 16 MiB total. A full task pool keeps new reads inline. A result over budget returns a tool error with advice to narrow the request. A disconnect from an already returned task leaves it running. Expiry, cancellation or process shutdown stops pending work. A process restart loses task IDs and results.
- Only the originating profile and a policy that still permits the tool can obtain results. With OAuth the issuer, subject and client must also match. A shared HTTP bearer represents one trust boundary. Use separate instances for different tenants or user groups.

For [other notifications](https://ts.sdk.modelcontextprotocol.io/v2/servers/notifications.html), listen for `toolsListChanged` on dynamic catalogs or subscribe to exact resource URIs. Successful writes through this instance can invalidate page content, task descriptions, database details, view schemas, individual rows and portal client lists when the relevant IDs are known. For example, a cell edit identifies its view. A row deletion without a view ID cannot invalidate a specific view URI. Tier changes can invalidate `fusebase://status`. Re-read after a notification. External edits, unrelated processes and other profiles are outside this feed. Resource updates carry a URI. Task notifications can contain workspace data.

## Poll external changes

For clients implementing [MCP Events](https://modelcontextprotocol.io/extensions/events/overview), set `FUSEBASE_MCP_EVENTS=true` and use protocol `2026-07-28`. The server advertises `io.modelcontextprotocol/events` only under an unfiltered policy. Read-only servers may enable it. Starter and explicit tool filters exclude Events. The two event types follow the same access model as the corresponding resource templates. A database event requires a readable view even when the fixed core tier omits database tools.

1. Call `events/list` to get argument and payload schemas. Use `events/poll` with one of the parameter objects below. Send `Mcp-Method: events/poll` and mirror `name` in `Mcp-Name` on HTTP.
2. The first poll establishes a baseline and returns no changes. Wait `nextPollMs` (normally 30 seconds). Pass the last `cursor` with identical arguments. Save the fresh cursor even when the response is quiet. Stop calling to unsubscribe.
3. A different snapshot returns one observation. Deduplicate retries by `eventId`. Check `data.uri` for the affected resource. Classic page hashes match HTML reads. Native Markdown events include a revision. Schema events carry `schemaHash`. The timestamp is when the server observed the change.
4. A `truncated: true` reply indicates a possible gap. Re-read the resource and resume from the fresh cursor. Signed cursors expire after 24 hours or an earlier `maxAgeMs` limit. Changing target, profile, caller, connection owner or process also resets the baseline.

```json
{"name":"fusebase.page.changed","arguments":{"workspaceId":"WORKSPACE_ID","pageId":"PAGE_ID","contentVersion":"v2"},"cursor":null}
```

```json
{"name":"fusebase.schema.changed","arguments":{"dashboardId":"DASHBOARD_ID","viewId":"VIEW_ID"},"cursor":null}
```

Use `contentVersion: "markdown_v3"` for a native Markdown note. Each poll reads a current snapshot using the configured connection and counts against the shared concurrency limit. Intermediate or reverted edits can be missed. Row values, deletions and complete revision history are outside this feed. A failed read returns an error and no replacement cursor. This beta integration implements poll delivery only. There is no scheduler, webhook or push subscription.

## Server Cards

For [HTTP discovery](https://github.com/modelcontextprotocol/ext-server-card/blob/main/docs/discovery.md), set `MCP_PUBLIC_URL=https://mcp.example.org/mcp` and configure the same host in `MCP_ALLOWED_HOSTS` when your ingress forwards it. Route the following public GET and HEAD paths through the ingress. Leave this feature off when sharing a domain with an existing AI Catalog unless the domain owner coordinates the catalog entries.

| Path | Document |
| --- | --- |
| `/.well-known/ai-catalog.json` | Domain catalog pointing to this card |
| `/mcp/server-card` | Server identity, version, HTTP endpoint and protocol versions |

Both documents have a five-minute public cache lifetime and support conditional requests with ETags. Host and browser origin checks apply. The card takes its address from configuration and contains no token, profile or workspace content. Enabling it also selects the matching reverse-DNS server name `io.github.ryan-haver/fusebase-mcp`. Use authenticated discovery for actual capabilities and [OAuth metadata](OPERATIONS.md#oauth-access-for-managed-clients) for managed access. The card uses the beta schema identifier specified by the [reference schema](https://github.com/modelcontextprotocol/ext-server-card/blob/main/schema.json).

## Caching, routing and telemetry

- Cache hints are private. Modern discovery, fixed tool catalogs and prompt/resource listings have a 60-second lifetime. Dynamic tool lists and tenant content have a zero lifetime. Static skills and both apps have five-minute hints. Keep caches scoped by server, client identity and policy. Refresh after changes.
- Follow the [HTTP transport contract](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) for `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`. `FUSEBASE_MCP_ROUTING_HEADERS=true` adds `x-mcp-header` to `contentVersion` for four modern HTTP page tools. Clients must mirror an explicitly supplied version into `Mcp-Param-Content-Version`. A mismatch yields `-32020` before the tool runs. Leave this off unless the clients and proxy support it.
- `FUSEBASE_OTEL=true` opts the server and gateway clients into SDK spans and duration histograms. Configure the global OpenTelemetry provider and exporters in your Node.js host before startup. This flag installs no collector and sends nothing to a default vendor. Filter session IDs, resource URIs, trace baggage and exception details before export. Use [audit and metrics](OPERATIONS.md#health-metrics-and-logs) for local counters without an exporter.
- The [v2 migration](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2.html) keeps older clients usable. Legacy SSE is available for existing deployments. New integrations should use stdio or Streamable HTTP. The server uses explicit tool inputs, stderr and optional telemetry in place of the deprecated roots, sampling and protocol logging features.
