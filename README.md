# FuseBase MCP

[![CI](https://github.com/ryan-haver/fusebase-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ryan-haver/fusebase-mcp/actions/workflows/ci.yml)
[Project dashboard](https://fusebase-mcp.thefusebase.app/) · [Tool reference](docs/TOOLS.md) · [MCP v2 features](docs/MCP-V2.md) · [Connections](docs/TOKEN-ROUTES.md) · [Content examples](docs/CONTENT.md) · [Operations](docs/OPERATIONS.md) · [Changes](CHANGELOG.md)

Connect an MCP client to FuseBase pages, tasks, files, databases, portals and automations. This unofficial server combines FuseBase's hosted MCP services, collaborative web editor and local tools. Run it as a local subprocess or serve a team over Streamable HTTP.

**Start small.** The full catalog has 200 tools (36 core and 164 extended). The default local session loads core tools and lets the client add specific tools as needed. Administrators can pin a profile, enforce read-only access or publish an exact list of tools.

**MCP v2 is built in.** The server and FuseBase gateway clients use TypeScript SDK 2.x. Use `check_version` to see the negotiated protocol and available features without signing in. New clients can use `2026-07-28` discovery, interactive input, change subscriptions and background reads. Older clients still work.

## Choose your installation

**3.0 RC1** is available as a [GitHub prerelease](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0-rc.1). For an existing deployment, review the [upgrade notes](CHANGELOG.md) and try the candidate in a sandbox first. The [stable release](https://github.com/ryan-haver/fusebase-mcp/releases/latest) remains available.

- **Desktop extension or portable plugin**. Follow the [bundle guide](docs/BUNDLES.md) for a smaller, read-only starting set with Gate and Dashboards. A local build produces two installable archives, SHA-256 checksums and a CycloneDX dependency inventory.
- **Full server**. Build from source below for configurable tools, web sessions or network deployment. See the [upgrade notes](CHANGELOG.md) before replacing an existing server.

## Connect in five minutes

### 1. Build from source

Use Node.js 22.19 or newer and npm. This example pins RC1. To follow ongoing development and receive updates with `git pull --ff-only`, omit `--branch v3.0.0-rc.1 --depth 1`.

```sh
git clone --branch v3.0.0-rc.1 --depth 1 https://github.com/ryan-haver/fusebase-mcp.git
cd fusebase-mcp
npm ci --ignore-scripts
npm run build
node dist/index.js --help
```

### 2. Choose a connection

Set credentials in the server's environment or an untracked `.env` beside `package.json`. [The example file](https://github.com/ryan-haver/fusebase-mcp/blob/master/.env.example) has commented settings. Unset credentials you won't use. Never commit tokens or paste them into a chat.

| What you want to do | What to configure |
| --- | --- |
| Search and read pages, create notes, inspect folders, members or portals | `FUSEBASE_GATE_TOKEN` from the [FuseBase MCP guide](https://thefusebase.com/guides/fusebase-ai/connect-external-ai-agents-to-fusebase-with-mcp/) |
| Discover tables, read rows, edit cells and manage links | `FUSEBASE_DASHBOARDS_TOKEN` from [Dashboards MCP](https://thefusebase.com/guides/mcp/) |
| Use both services | Set both tokens for the same organization or use `FUSEBASE_TOKEN` if the credential works for both |
| Manage tasks, comments, automations, native editor blocks and schema edits | Configure a [local web session](docs/OPERATIONS.md#web-sessions-and-profiles) using `FUSEBASE_HOST` and `FUSEBASE_ORG_ID` |
| Explore without connecting | `node dist/index.js --list-tools` |

Most token setups discover the tenant automatically. No browser installation is needed for tokens. Credentials determine what upstream operations are available. Check [route details](docs/TOKEN-ROUTES.md) for exceptions, including Markdown v3 availability.

To [look up required permissions](docs/TOKEN-ROUTES.md#look-up-gate-permissions), call `fusebase_token_permission_catalog` with `{"operations":["getWorkspaceMarkdownNote","updateWorkspaceMarkdownNoteContent"]}`. It queries the Gate registry without running either operation. Check `check_session_health` for the current token's Markdown grants.

```sh
node dist/index.js --starter --doctor
```

The offline doctor checks configuration and credential presence. It never signs in. After connecting, run `check_session_health` in your MCP client to test configured connections independently.

### 3. Add a local server

Generate a read-only starter configuration with paths for this computer. Choose the format your client uses.

```sh
node dist/index.js --client-config json
```

Use `json` for clients with `mcpServers`, `codex` for TOML, `vscode` for VS Code or `opencode` for OpenCode V2. Merge the printed entry into your [client settings](docs/OPERATIONS.md#local-clients-and-diagnostics) and restart the client. The generator reads no credentials and changes no files. Make sure the server can access the credentials you set in step 2.

Here is the equivalent JSON with example paths.

```json
{
  "mcpServers": {
    "fusebase": {
      "command": "node",
      "args": ["/absolute/path/to/fusebase-mcp/dist/index.js", "--transport", "stdio", "--starter"]
    }
  }
}
```

The `--starter` flag pins one profile and offers 20 read tools across both gateways. It respects narrower administrator policies. Remove the flag to use the full server's configured policy, which allows edits and tier changes by default. For a larger read-only catalog use `FUSEBASE_READ_ONLY=true` with `FUSEBASE_TOOLS=all` or a [custom allowlist](docs/OPERATIONS.md#limit-the-tool-surface).

### 4. Try a real workflow

Ask your client to do the following.

> Check my FuseBase connections. List my workspaces and wait for me to choose one. Find pages about onboarding, show the best three matches with their IDs, then summarize the page I pick. Make no changes.

For a Dashboards-only connection, start with `list_dashboards`. For a Gate connection, start with `list_workspaces`, then `search_pages`. Use the returned identifiers. The [database examples](docs/TOKEN-ROUTES.md#read-just-the-rows-and-columns-you-need) show how to query selected columns and rows without changing a shared view. [Content examples](docs/CONTENT.md) cover reading long documents, adding a table and updating a revision safely.

## Use the new client features

- **Browse tools** with `search_tools`. Compatible hosts show an interactive explorer with connection filters, access hints and input and output schemas. Text clients receive the same results.
- **Explore results** with local page filters, dashboard details and sortable database rows. The viewer works on the returned records and makes no extra API calls. All 200 tools expose structured output schemas.
- **Follow a workflow** using the bundled skills for page research, table queries, discovery and editing. The starter includes the three read workflows.
- **Review changes** in a form-capable client. The default asks before selected high-impact operations when the host supports it. For mandatory review of all writes, set `FUSEBASE_REVIEW=writes` and use a compatible client.
- **Follow slow reads** using the Tasks extension. Capable clients can poll, subscribe to completion or cancel a pending read. Other clients get an inline response.
- **Track changes** by subscribing to updated resources or [polling page and schema snapshots](docs/MCP-V2.md#poll-external-changes) from an Events client.
- **Connect managed clients** with [OAuth read and write scopes](docs/OPERATIONS.md#oauth-access-for-managed-clients) and optional [HTTP Server Cards](docs/MCP-V2.md#server-cards).

The [feature guide](docs/MCP-V2.md) explains required client support, opt-in telemetry and routing, session limits and what to expect when upgrading.

## Find and load just the tools you need

In a full server session with tier changes enabled, call these tools in order. The arguments below are the JSON objects to pass to each tool.

| Tool | Arguments | Result |
| --- | --- | --- |
| `search_tools` | `{"query":"database rows","connection":"dashboards","readOnly":true}` | Relevant tools, required inputs and availability |
| `search_tools` | `{"name":"get_database_schema"}` | The exact input and output schemas |
| `set_tool_tier` | `{"tier":"focused","tools":["list_dashboards","get_database_schema","get_database_rows"]}` | Core plus those three tools |
| `set_tool_tier` | `{"tier":"core"}` | Back to the default selection |

`{"tier":"all"}` enables the full permitted catalog. If your client caches tool lists, reconnect with `FUSEBASE_TOOLS=all` or a fixed allowlist. Inspect `fusebase://status` for the current session's policy and counts. The [generated reference](docs/TOOLS.md) includes connection hints, inputs and effects for every tool.

## Operate a shared server

Every caller shares the server's upstream identity. Run separate instances and storage for different trust boundaries. Start with read-only credentials, a narrow tool policy and a dedicated tenant. The HTTP transport pins one profile and disables sensitive local actions by default.

```sh
node dist/index.js --transport http --host 127.0.0.1 --port 3000
```

Use `http://127.0.0.1:3000/mcp` for Streamable HTTP. Off loopback, configure a private `MCP_AUTH_TOKEN` for shared bearer access or configure the OAuth issuer, resource and public keys. Use TLS at the ingress. Modern HTTP uses a fixed, per-request tool set. Preview it with `node dist/index.js --transport http --list-tools`. Set `FUSEBASE_TOOLS=all` or an allowlist before startup to include database tools. See [routing and affinity](docs/OPERATIONS.md#choose-a-routing-model) before adding replicas. See the [deployment guide](docs/OPERATIONS.md) for Docker, health checks, audit events, metrics, limits and shutdown.

## Verify and contribute

```sh
npm run test:offline
npm run test:offline -- --archive-only   # keep the dashboard's selected run
npm run test:coverage   # all TypeScript files under src/
npm run test:package
npm run test:explorer   # requires Playwright Chromium
npm run bundle     # optional desktop and plugin builds
```

The offline suite builds, type-checks, lints, verifies the generated inventory and runs isolated tests. The package smoke test installs a production tarball in a temporary consumer and can contact the npm registry. **Live tests can create, change or delete records and send email.** Read [Testing](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TESTING.md) before using them.

- [Contributing](https://github.com/ryan-haver/fusebase-mcp/blob/master/CONTRIBUTING.md) and [security reporting](SECURITY.md)
- [Server coverage and thresholds](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TESTING.md#server-coverage)
- [Upstream contract review](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/UPSTREAM-COMPATIBILITY.md)
- [Live verification and remaining gaps](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/LIVE-VALIDATION.md) and [dashboard guide](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/DASHBOARD.md). The [published results](https://fusebase-mcp.thefusebase.app/validation) cover the revision shown there.

Licensed under the [MIT License](LICENSE).
