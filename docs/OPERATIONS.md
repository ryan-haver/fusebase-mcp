# Operating FuseBase MCP

Start with the [local quick start](../README.md). This guide covers the compiled server. The installed command names `fusebase-mcp`, `fusebase-auth` and `fusebase-guides` correspond to `node dist/index.js`, `node dist/auth.js` and `node dist/scrape-guides.js` in a checkout.

## Local clients and diagnostics

For prebuilt archives, read the [desktop and plugin guide](BUNDLES.md). In a built checkout or full installation, run one command below. Merge the output into the indicated file. Keep any other server entries. Restart your client after saving.

| Generate a starter entry | Destination |
| --- | --- |
| `node dist/index.js --client-config json` | [Claude Code](https://code.claude.com/docs/en/mcp) project `.mcp.json`, Claude Desktop config or other clients that accept `mcpServers` |
| `node dist/index.js --client-config codex` | [Codex](https://developers.openai.com/codex/mcp/) `config.toml` |
| `node dist/index.js --client-config vscode` | [VS Code](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) `.vscode/mcp.json` |
| `node dist/index.js --client-config opencode` | [OpenCode V2](https://opencode.ai/docs/mcp-servers/) `opencode.json` |

The generator prints absolute paths for the Node executable and this build. Keep machine-specific paths local. Generate the entry again if either location changes. Credentials come from the server environment or local configuration. Codex receives an `env_vars` list of token names. The generator does not read the values, validate credentials or modify files.

Each entry uses `--transport stdio --starter`. This read-only mode pins the configured profile and limits the server to 20 tools including `search_pages`, `list_dashboards` and `get_database_rows`. For a preview run `node dist/index.js --starter --list-tools`. Explicit allowlists and denylists can narrow the selection. The starter includes status, static skills and the tool explorer. Workspace resources and prompts are disabled. Remove `--starter` for normal server policy, including writes by default.

If you prefer a CLI installer, use an absolute path to a built checkout. Choose one command for your client. Set server credentials separately.

```sh
codex mcp add fusebase -- node "/absolute/path/to/fusebase-mcp/dist/index.js" --transport stdio --starter
claude mcp add --transport stdio fusebase -- node "/absolute/path/to/fusebase-mcp/dist/index.js" --transport stdio --starter
opencode mcp add fusebase -- node "/absolute/path/to/fusebase-mcp/dist/index.js" --transport stdio --starter
```

From the repository root, the shared `.mcp.json` and OpenCode V2 `opencode.json` start the compiled server on stdio and respect your configured tier. Build first. Avoid registering a second copy. OpenCode's direct hosted connections are disabled by default. Enabling them separately connects clients to those services outside this server's tool policy.

| Command | When to use it |
| --- | --- |
| `node dist/index.js -h` or `-v` | Show help or the installed version |
| `node dist/index.js --list-tools --json` | Inspect the catalog under **shell** policy. Skips all credential stores, `.env` and 1Password. Add `--transport http` to preview the 2026 HTTP policy. The doctor reports earlier HTTP tool counts separately. |
| `node dist/index.js --doctor --json` | Validate settings and check for credential sources locally. Reads environment and package-root `.env`. No secret store decryption, resolution, browser login or upstream probes. |
| `node dist/index.js` | Start stdio. Keep stdout for MCP. Logs and optional audit events use stderr. |
| `node dist/index.js --transport http --host 127.0.0.1 --port 3000` | Start Streamable HTTP and legacy SSE. Port `0` selects a free port and logs it to stderr. |

Doctor exit codes are `0` for configuration found, `2` for incomplete setup and `1` for invalid settings or startup errors. A reference or encrypted file can exist and still fail at runtime. After connecting, use `check_session_health` for an online check. It reports Gate, Dashboards and web separately. Check the individual routes on `WARNING`. For `EXPIRED`, renew the affected credential. For `UNREACHABLE`, check endpoints and network access before changing credentials.

Gate is the default for identity, discovery and direct calls when configured. If its identity check fails, these calls stop before dispatch. An explicit `target: "dashboards"` still works when that route verifies. With only Dashboards configured, it remains the default. Use `check_session_health` to diagnose each connection.

If a connection drops before response headers arrive, the bridge can retry discovery and selected read-only requests once after 200 ms. Both attempts share the original timeout and cancellation signal. HTTP errors, unknown operations and writes receive no network retry. If a write loses its response, verify the target before deciding whether to try again.

## Web sessions and profiles

Supply `FUSEBASE_HOST` as a hostname such as `team.nimbusweb.me` without a scheme or path. Set `FUSEBASE_ORG_ID` to the tenant ID. Sign in interactively on a trusted local machine.

```sh
npm run setup:browser
node dist/auth.js
node dist/index.js --doctor
```

- A stored web session permits collaborative editing. Treat `FUSEBASE_COOKIE` and the local browser profile as sensitive. Standard HTTP and read-only sessions never initiate automatic browser login.
- To verify and save environment tokens for a named profile, run `node dist/auth.js --from-env --profile analyst`. For a named web session, run `node dist/auth.js --profile analyst`. Set `FUSEBASE_PROFILE=analyst` when launching the server. Names allow 1–64 letters, digits, underscores and hyphens. `default` selects the unqualified store.
- Named profiles use their own encrypted credentials and ignore default environment tokens and cookies. For the default profile, supplying any environment token selects the environment token set as a unit. A stored cookie can still enable hybrid mode. Use an isolated `FUSEBASE_DATA_DIR` for a token-only service.
- On first account use, the server verifies the organization for each configured gateway, even with an explicit host and organization. Conflicting organization IDs stop the operation. If a gateway is unavailable, only verified routes and a configured web session can be used. Run `check_session_health` for a fresh check of each route. Successful identity lookups are shared for the lifetime of a cached connection.
- The real environment takes precedence over a configured 1Password Environment, then the `.env` next to the package. Set `FUSEBASE_NO_DOTENV=1` to skip that file. See [1Password configuration](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/1PASSWORD.md) for `op://` and service accounts. If a configured server reference or 1Password Environment cannot be loaded, startup stops. Confirm access for the intended account, then restart. Resolve CLI references before starting a container. The image has no `op` or browser binary.
- Encrypted files live in `FUSEBASE_DATA_DIR` (default `data` beside the package). Back up the directory and its key securely. Use `FUSEBASE_SECRET_KEY` with 32 random bytes encoded as hex or base64 for managed deployments. Otherwise the application creates a local `.key` on first use. Changing or losing the key can prevent access. Plan migration before rotating it.

When automatic refresh is enabled, a web request that receives a 401 or login redirect can retry once. Concurrent requests with the same host, organization and profile share a headless refresh. Clients reject expired saved sessions and check tenant metadata before reusing a replacement. A 403 requires a permission check. If a stored key is damaged, restore the original key and encrypted data together from a trusted backup.

## Review sensitive changes

- **API tokens** require a verified organization. An empty `scopes` list binds the token to that organization. Supply only the permissions required and set `expiresAt` to an ISO timestamp with a time zone. The secret appears once in the text response. Keep it out of logs. If issuance is ambiguous, inspect `fusebase_token_list` and revoke any unusable token before retrying.
- **Client invitations** can grant access and send email. Verify the selected workspace and access level before inviting someone. If a sign-in link fails after invitation, inspect the membership before retrying.
- **Database grouping** uses the column schema to derive omitted display fields. If the schema is unavailable, confirm the database, column and read permissions before changing the view.

## Limit the tool surface

Environment switches accept `true` and `false`. Misspelled tool names, invalid values, overlapping lists and empty policies fail at startup. Restart after changing settings.

| Setting | Effect |
| --- | --- |
| `FUSEBASE_TOOLS=core` | Start with core tools. Set `all` to load all permitted tools, including extended ones. The tier controls visibility. |
| `FUSEBASE_READ_ONLY=true` | Fix the selected tier, require a read-only annotation and pin the profile. Mixed tools such as disk-capable attachment download are excluded. |
| `FUSEBASE_LOCK_PROFILE=true` | Pin the initial profile, disallow profile overrides and remove profile management and local CLI tools. |
| `FUSEBASE_TOOL_ALLOWLIST` | Comma-separated exact tool names. Select a fixed catalog across both tiers. Include `search_tools` and `check_session_health` explicitly if needed. |
| `FUSEBASE_TOOL_DENYLIST` | Remove named tools from every tier. Also removes unrestricted upstream calls. Denying `set_tool_tier` fixes the initial tier. |
| `FUSEBASE_REVIEW` | Default `auto`. Use `destructive` to require form approval for selected high-impact actions or `writes` for all write operations. `off` skips built-in review. See [review behavior](MCP-V2.md#reviews-and-form-input). |
| `FUSEBASE_TASK_AFTER_MS` | Delay from 0 to 60000 ms. Default 2000, or 0 with `MCP_STATELESS=true`. Zero keeps reads inline. See [background reads](MCP-V2.md#long-reads-and-change-notifications). |
| `FUSEBASE_MCP_EVENTS` | Off. [Poll page and schema changes](MCP-V2.md#poll-external-changes) from clients with a compatible protocol and unfiltered access. |
| `FUSEBASE_MCP_ROUTING_HEADERS` | Off. Enable the optional content version header only when clients and proxies support it. |
| `FUSEBASE_OTEL` | Off. Enable SDK instrumentation with a separately configured global provider. See [telemetry](MCP-V2.md#caching-routing-and-telemetry). |
| `MCP_TRUSTED_LOCAL_CLIENT=true` | Opt out of the default restrictions for earlier sessionful HTTP clients only. Reserve this for a single trusted local operator with equivalent access to the host. |

An explicit allowlist or denylist disables workspace resources and prompts. Status remains available. When the policy includes the full starter selection it also serves the bundled explorer and applicable workflow files. Neither offers a second path to workspace data. The direct upstream tool can perform writes under the configured token. Keep it out of limited deployments. A local tool policy does not constrain which upstream workspaces the credentials can access. Scope the upstream account too.

For a reporting service with a Dashboards token, use the following environment.

```dotenv
FUSEBASE_READ_ONLY=true
FUSEBASE_TOOL_ALLOWLIST=check_session_health,search_tools,list_dashboards,get_database_schema,get_database_rows
FUSEBASE_AUDIT_LOG=true
FUSEBASE_MAX_CONCURRENT_TOOLS=8
```

## Network deployment

Isolate server processes and data directories by organization and trust boundary. Modern HTTP selects a fixed profile and tool policy. Earlier clients use a separate session and tier by default. Every caller shares upstream credentials. Choose a shared bearer token or [OAuth access](#oauth-access-for-managed-clients) with separate read and write scopes. Configure TLS, rate limits and log retention at your ingress.

By default HTTP pins the configured profile and excludes profile tools, the host CLI, browser refresh, Gate token management, arbitrary upstream calls, portal invitations, magic links, `attach_gate_file` and disk saves. Other writes are possible unless operator policy or upstream permissions prevent them.

| Setting | Default and behavior |
| --- | --- |
| `MCP_TRANSPORT` | `stdio`. `http` and `sse` start the same network service. CLI flags take precedence. |
| `MCP_HOST`, `PORT` | `127.0.0.1`, `3000`. Bind explicitly inside containers. |
| `MCP_PUBLIC_URL` | Off. Public HTTPS `/mcp` address for [Server Cards](MCP-V2.md#server-cards). |
| `MCP_AUTH_TOKEN` | Required off loopback unless OAuth is configured. Use a high-entropy secret, at least 16 characters without whitespace. Send `Authorization: Bearer <secret>`. Keep it separate from FuseBase tokens. |
| `MCP_ALLOWED_HOSTS` | Loopback hosts plus comma-separated extra hostnames accepted in the Host header. Add your ingress hostname. |
| `MCP_ALLOWED_ORIGINS` | No browser origins by default. Use exact comma-separated HTTP(S) origins, such as `https://app.example.com`, without a trailing slash. |
| `MCP_STATELESS` | Off. Set `true` to disable legacy sessions and `/sse`, return JSON to earlier clients and default to inline reads. Modern subscription and progress streams remain available. |
| `MCP_MAX_SESSIONS` | 50 per process shared by earlier sessions, pending initializations and concurrent per-request calls. Modern subscription streams have a separate limit of 50 by default. New requests at capacity receive 503. |
| `MCP_SESSION_IDLE_MS` | 900000. Idle sessions expire. In-flight work extends the lifetime. |
| `FUSEBASE_MAX_CONCURRENT_TOOLS` | 16 for HTTP. No default limit for stdio. One shared budget for tool calls, prompt requests, event polls and resource reads. |
| `MCP_SHUTDOWN_TIMEOUT_MS` | 10000. SIGINT or SIGTERM initiates draining. Set the service manager's grace period above this value. |
| `GATE_MCP_TIMEOUT_MS` | 30000 for upstream Gate and Dashboards requests. |
| `GATE_MCP_MAX_RESPONSE_BYTES` | 33554432 for upstream MCP responses. Use smaller result pages when possible. |
| `GATE_MCP_URL`, `DASHBOARDS_MCP_URL` | Override the [hosted endpoints](TOKEN-ROUTES.md) only for a trusted deployment. These URLs receive the respective credential. |

### OAuth access for managed clients

Use this mode when a team or service needs its own access tokens. The connector acts as an [MCP OAuth resource server](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization). Your authorization server handles registration, end-user login, service credentials, grants and renewal. Configure its issuer and public key set explicitly. The service never forwards an inbound access token to FuseBase.

```dotenv
MCP_TRANSPORT=http
MCP_ALLOWED_HOSTS=mcp.example.org
MCP_OAUTH_RESOURCE_URL=https://mcp.example.org/mcp
MCP_OAUTH_ISSUER=https://login.example.org/tenant
MCP_OAUTH_JWKS_URL=https://login.example.org/tenant/keys
FUSEBASE_READ_ONLY=true
```

1. Set these values for your ingress and issuer. Use the **exact** issuer identifier, including a trailing slash when present. Serve the connector under `/mcp`. Configure FuseBase credentials separately. Leave `MCP_AUTH_TOKEN` and `MCP_TRUSTED_LOCAL_CLIENT` unset. OAuth selects the restricted stateless HTTP policy, which disables `/sse` and defaults to inline reads. Set `FUSEBASE_TASK_AFTER_MS=2000` for background reads on an instance with affinity.
2. Register the HTTPS resource URL as the audience at the issuer. Issue [RFC 9068 JWT access tokens](https://www.rfc-editor.org/rfc/rfc9068.html) with `typ=at+jwt`, a public-key signature (RS256, PS256, ES256 or EdDSA), `iss`, `aud`, `exp`, `iat`, `jti`, `sub`, `client_id` and a space-separated `scope`. Use ordinary bearer tokens. Opaque tokens, ID tokens and sender-constrained tokens are unsupported.
3. Assign `fusebase:read` for all authenticated requests including `/ready` and `/metrics`. Only grant `fusebase:write` **in addition** for callers allowed to run tools without a read-only annotation, including mixed operations such as `download_attachment`. Server policy remains in force. To enable writes, remove the read-only setting, select the necessary tools and choose a [review policy](MCP-V2.md#reviews-and-form-input).
4. Forward `Authorization`, `WWW-Authenticate` and the [protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728.html) URL `/.well-known/oauth-protected-resource/mcp`. Keep authorization headers out of logs. A missing or invalid token gets HTTP 401. Insufficient scopes get 403 with the full requested scope set. After connecting, inspect `mcp.features.oauth` and `oauthWriteScope` in `check_version`. Catalog visibility follows server policy. The scope challenge is evaluated before a tool starts.
5. Test with a reader and a writer in a nonproduction organization. Review issuer key rotation and short token lifetimes. Public keys are fetched on demand and cached for up to five minutes. Long-lived connections close at token expiry. Renew credentials and resubscribe. There is no online token introspection or immediate per-token revocation check.

Enable `MCP_OAUTH_CLIENT_CREDENTIALS=true` only when the issuer supports the [client credentials grant](https://modelcontextprotocol.io/extensions/auth/oauth-client-credentials). For an issuer that supports [enterprise-managed authorization](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization), set `MCP_OAUTH_ENTERPRISE_MANAGED=true`. These flags advertise supported integration paths to modern clients. The issuer must publish the corresponding grant metadata and enforce grant and tenant policies. The client exchanges its identity grant at the issuer and presents the resulting access token to this service.

Task handles, pending approvals and event cursors are bound to the issuer, client and subject. The upstream workspace, live resource invalidations and process limits remain shared. If two users should see different documents, deploy separate instances with appropriate upstream permissions. Public discovery via [Server Cards](MCP-V2.md#server-cards) is independent. If enabled, its endpoint must match the OAuth audience.

### Choose a routing model

For [modern HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), forward `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and any configured `Mcp-Param-Content-Version` header. Support streaming POST responses and disable proxy buffering. The request body limit is 4 MiB including base64 and JSON overhead. On stdio, a file upload can carry up to 32 MiB decoded.

Modern clients use discovery on `/mcp` with no session ID. Set the tier before startup or use a fixed allowlist. An individual task, pending form or change feed belongs to one process. Keep related requests on that process. A restart invalidates pending IDs and state. For a load-balanced deployment without affinity, use inline reads, explicit search queries and a read-only account. Each instance only reports its own changes.

For earlier clients, also forward the session ID header, use session affinity and re-initialize after a 404 for an expired session. Legacy SSE clients can use `/sse` and the advertised `/message` URL when enabled.

To disable legacy sessions, set the following on each replica. Configure the same credentials, upstream endpoints and policy on every instance. The example uses the [starter selection](#local-clients-and-diagnostics).

```sh
MCP_STATELESS=true node dist/index.js --transport http --starter
```

For [stateless earlier clients](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), use `POST /mcp` with one message per request. The server returns JSON for calls and HTTP 202 for accepted notifications. It assigns no session ID. GET and DELETE on `/mcp` return 405. Legacy SSE, session tier changes, profile switching and `MCP_TRUSTED_LOCAL_CLIENT` are unavailable. Use an allowlist or `FUSEBASE_TOOLS=all` without `--starter` for a different selection. Forward `MCP-Protocol-Version` on subsequent requests. Use the default transport if you need progress streams or cancellation notifications to reach an in-flight call.

In either mode metrics, shared limits, upstream connections, caches and write locks are process-local. Stateless operation applies to the MCP client connection. It does not coordinate concurrent edits across replicas. Keep replicas on the same version. Use a single writer for changes that must be serialized.

### Health, metrics and logs

| GET path | Meaning |
| --- | --- |
| `/health` | Public process liveness and version. Host and origin rules still apply. |
| `/ready` | Capacity to accept new work. Returns 200 or 503. Uses the same auth as `/mcp`. |
| `/metrics` | Prometheus text with aggregate session, tool, prompt, event poll and resource counters. Uses the same auth as `/mcp`. |

These endpoints make no upstream checks. Monitor `check_session_health` separately when connectivity matters. Set `FUSEBASE_AUDIT_LOG=true` to emit one JSON event per operation on stderr alongside ordinary diagnostics. The `tool_input` event and `fusebase_mcp_tool_inputs_total` counter report requested, accepted, declined, blocked, invalid and skipped input separately. A skipped review occurs when `auto` has no form-capable client. Fields include `time`, `event`, random `callId`, registered `tool` name, `durationMs` and `outcome`. Events omit arguments, resource URIs, returned data, credentials and caller identity. Use ingress identity logs for attribution.

Web API requests share a per-process queue for each host, including retries and automation sign-in. The next request starts at least 200 ms after the last one was sent, even if a timer ran late. The interval applies to request starts. A slow transfer can overlap another request. Cancelling a queued call removes it from the queue. FuseBase Gate and Dashboards MCP calls use separate upstream limits.

A tool error with `_meta.code` set to `SERVER_BUSY` and `_meta.started` set to `false` means the request did not run. Retry with bounded backoff. If a write times out, is cancelled or loses its connection, read back the target before repeating it. Cancelling an in-flight operation cannot undo an accepted upstream write. Clients can request progress with an MCP progress token.

## Docker

Build locally. The default image contains the runtime, production dependencies and operator docs. It runs as `node`. Supplying `--build-arg FETCH_GUIDES=1` adds public guides during the build.

```sh
docker build -t fusebase-mcp:latest .
docker run --rm -i -e FUSEBASE_GATE_TOKEN -e FUSEBASE_DASHBOARDS_TOKEN fusebase-mcp:latest --starter
```

For network service, set `MCP_AUTH_TOKEN` or the OAuth settings above, plus upstream credentials in your environment or private Compose `.env`. Set `FUSEBASE_READ_ONLY=true` for a read-only instance. Then run the following from the checkout.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

Compose publishes the port on loopback only and mounts `./data` at `/app/data`. Ensure the container's `node` user can access the mount. Restrict its contents and backups. A mount containing a web session can change routing. Use a dedicated directory per instance. To stop, run `docker compose down`.

## Guides, resources and prompts

The [MCP workflows and interactive views](MCP-V2.md#guided-workflows-and-discovery) ship with the server. The separate FuseBase guides are optional. Run `node dist/scrape-guides.js` explicitly to download public articles. Set `FUSEBASE_GUIDES_DIR` in the **shell** for the downloader and the server. The default is `.cache/guides` beside the package. `--force` rewrites unchanged pages. `--sync-nlm NOTEBOOK` additionally sends guide URLs to NotebookLM through the local `nlm` CLI and requires explicit approval from the notebook owner.

Use `list_guide_sections`, `search_guides` and `get_guide` offline. The search index examines up to 4096 entries with a 16 MiB body index and a 2 MiB limit per file. Check the reported indexed and available counts. `get_guide` accepts the same [chunking arguments](CONTENT.md#read-a-long-page) as `get_page_content`. The downloader saves Markdown with links to images, videos and captions. Opening those links requires network access. Run `npm run test:guides` in a checkout to compare the server's results with the downloaded index and files.

For a specific article, pass its public FuseBase guide URL, `fusebase://guides/{section}/{slug}` URI or relative path to `search_guides`. The lookup uses the local cache and makes no network request. An exact slug comes first, followed by exact titles and keyword matches. A section and slug together distinguish articles with the same filename. Keep percent escapes as returned.

```json
{"query":"https://thefusebase.com/guides/mcp/","includeLinks":true}
```

Use MCP resource discovery for `fusebase://status`, `fusebase://workspaces`, `fusebase://guides/index` and `fusebase://work/connectors`. Templates include the following.

- `fusebase://workspaces/{workspaceId}/pages/{pageId}` and its classic `/markdown` variant
- `fusebase://workspaces/{workspaceId}/pages/{pageId}/markdown-v3` for native Markdown with `_meta.revision` when Gate supports it
- `fusebase://databases/{databaseId}` and `fusebase://dashboards/{dashboardId}/views/{viewId}/schema`
- `fusebase://dashboards/{dashboardId}/views/{viewId}/rows/{rowUuid}` for all cells on a single row in this view
- `fusebase://workspaces/{workspaceId}/tasks/{taskId}/description` for a task description
- `fusebase://portals/{portalId}/clients` and `fusebase://guides/{section}/{slug}`

Use `prompts/list` for workflows such as `summarize-page`, `create-sop` and `workspace-activity-digest`. Clients with [MCP completion](https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion) can suggest prompt options and local guide paths. For guide filenames, include the chosen section in `context.arguments.section`. Completions use local values and require no extra FuseBase request. Stateful clients can also complete recent workspace, page, task, portal, database, dashboard, view and row IDs. For child IDs, supply the parent IDs in `context.arguments`. Pass `contentVersion: "markdown_v3"` to `summarize-page` or `audit-page-governance` for a native Markdown page. Treat external page and file contents as untrusted data. Review generated plans before invoking any writes.

Local FuseBase CLI tools use the installed CLI and its own login. Working directories default to the current directory and package `apps` directory. `FUSEBASE_CLI_ALLOWED_DIRS` adds paths separated by the platform path delimiter. Use `FUSEBASE_LOCK_PROFILE=true` to exclude CLI tools entirely.

For a single-app deployment, check the directory and environment with `fusebase_cli_list_apps`. Select the exact app by its ID, subdomain, name or path. For example, call `fusebase_cli_deploy` with the following arguments in a product that has a `prod` environment.

```json
{"cwd":"/absolute/path/to/product","environment":"prod","app":"apps/status","skipStoreProvision":true}
```

Omitting `app` deploys the whole product. Omitting `skipStoreProvision` permits the CLI to provision stores. A first deployment may assign an ID to a local declaration. The server waits up to 25 minutes by default. Set `timeoutSeconds` to 30 through 1800 and allow the same wait plus network overhead in the client. Long commands send progress every 15 seconds to clients that request it. A timeout stops the local wait. The remote deployment can continue, so check the build logs before retrying. Read back the app list before changing access or collecting logs. `fusebase_cli_app_update` replaces the entire access list when `access` is supplied. An empty string removes every grant. Inspect the original principals before changing access and check the result afterward.

For `fusebase_cli_logs`, pass the deployed app ID in `appPath`. Use `type: "build"` for build output or `type: "remote"` for backend logs. Runtime filters include `logType` (`console` or `system`), `container`, and ISO 8601 `from` and `to` values up to seven days apart. Log ingestion can lag. A frontend-only deployment may have no runtime logs.
