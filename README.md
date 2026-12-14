# ![FuseBase MCP](assets/readme.svg)

[**Download 3.0.0**](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0) · [Quick start](#quick-start) · [Explore the tools](https://fusebase-mcp.thefusebase.app/tools) · [Project dashboard](https://fusebase-mcp.thefusebase.app/) · [Validation](#release-verification)

**FuseBase MCP** lets your AI client find a page, query a project table or turn meeting notes into tasks. This unofficial [Model Context Protocol](https://modelcontextprotocol.io/) server also works with files, portals and automations.

**[3.0.0](#what-changes-in-30)** is the first stable 3.0 release. It adds [23 tools](https://fusebase-mcp.thefusebase.app/tools?feature=new) since [2.2.0](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v2.2.0). The full catalog has **200 tools (36 core and 164 extended)**. The starter configuration enables 20 read-only tools.

> **Upgrading from 2.x?** Back up your configuration, encrypted profile data and key together. Check the [upgrade notes](CHANGELOG.md#upgrading-from-2x) and try 3.0 in a sandbox before switching a shared server.

## Choose your installation

| Installation | What you get |
| --- | --- |
| [Desktop extension (.mcpb)](https://github.com/ryan-haver/fusebase-mcp/releases/download/v3.0.0/fusebase-mcp-3.0.0.mcpb) | 20 read tools and 9 optional edits in hosts such as Claude Desktop |
| [Portable plugin (.zip)](https://github.com/ryan-haver/fusebase-mcp/releases/download/v3.0.0/fusebase-mcp-3.0.0-plugin.zip) | 20 read-only tools for Claude Code and other plugin hosts |
| [Full server (.tgz)](https://github.com/ryan-haver/fusebase-mcp/releases/download/v3.0.0/fusebase-mcp-3.0.0.tgz) | A local server with configurable tools, web sign-in and client setup commands |
| [Docker or HTTP](#operate-a-shared-server) | A team service with a shared identity and a fixed HTTP tool list |

For the desktop extension or plugin, follow the [bundle setup guide](docs/BUNDLES.md). The bundles are unsigned. Compare each download with its entry in [SHA256SUMS](https://github.com/ryan-haver/fusebase-mcp/releases/download/v3.0.0/SHA256SUMS). The [CycloneDX inventory](https://github.com/ryan-haver/fusebase-mcp/releases/download/v3.0.0/fusebase-mcp-3.0.0.cdx.json) lists the production dependencies.

## Quick start

### 1. Install the full server

With **Node.js 22.19 or newer** and npm, put the downloaded `.tgz` in a new directory. Open a terminal there and inspect the starter tools before connecting a FuseBase account.

```sh
npm install --ignore-scripts ./fusebase-mcp-3.0.0.tgz
npx --no-install fusebase-mcp --version
npx --no-install fusebase-mcp --starter --list-tools
```

With default settings, expect `3.0.0` and `20 active · 20 available`.

<details>
<summary><strong>Build from the 3.0.0 source instead</strong></summary>

```sh
git clone --branch v3.0.0 --depth 1 https://github.com/ryan-haver/fusebase-mcp.git
cd fusebase-mcp
npm ci --ignore-scripts
npm run build
node dist/index.js --version
```

In a checkout, use `node dist/index.js` in place of `npx --no-install fusebase-mcp` below. To follow ongoing development, omit `--branch v3.0.0 --depth 1` when cloning.

</details>

### 2. Choose a connection

Give the server credentials through your MCP client's private environment settings. Desktop apps may start without your shell variables. In a checkout, you can also use an untracked [`.env` beside `package.json`](https://github.com/ryan-haver/fusebase-mcp/blob/v3.0.0/.env.example). Keep credentials out of chat and version control.

- **Pages, folders and members** — Set `FUSEBASE_GATE_TOKEN` to your [Gate token](https://thefusebase.com/guides/fusebase-ai/connect-external-ai-agents-to-fusebase-with-mcp/). Try `list_workspaces`.
- **Tables, views and rows** — Set `FUSEBASE_DASHBOARDS_TOKEN` to your [Dashboards token](https://thefusebase.com/guides/mcp/). Try `list_dashboards`.
- **Tasks, comments and collaborative edits** — Follow the [web sign-in guide](docs/OPERATIONS.md#web-sessions-and-profiles) with `FUSEBASE_HOST` and `FUSEBASE_ORG_ID`. Task tools such as `search_tasks` require [tools outside starter mode](#find-and-load-just-the-tools-you-need).

Tokens work without a browser. For both gateways, use two tokens from the same organization or set `FUSEBASE_TOKEN` if one credential covers both. See [connection details](docs/TOKEN-ROUTES.md) for permissions and hybrid profiles.

### 3. Add a local server

Generate an entry with the correct paths for this computer. The generator prints absolute paths without reading credentials or editing files.

```sh
npx --no-install fusebase-mcp --client-config json
```

Choose `json` for `mcpServers` clients, `codex` for Codex TOML, `vscode` for VS Code or `opencode` for OpenCode V2. Merge the output into [your client settings](docs/OPERATIONS.md#local-clients-and-diagnostics) and restart the client. Keep the installation directory in place.

<details>
<summary><strong>Example JSON for a local checkout</strong></summary>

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

</details>

### 4. Try a read-only workflow

**With Gate**

> Check my FuseBase connections. List my workspaces and let me choose one. Find the three best matches for “onboarding” and show their titles and IDs. Summarize the page I pick and cite it. Make no changes.

**With Dashboards**

> List my tables and let me choose a view. Show its columns, then fetch five rows using only the columns I choose. Leave the shared view unchanged.

If the client cannot connect, run `npx --no-install fusebase-mcp --starter --doctor` for an offline check. Inside the client, use `check_version` to inspect negotiated features and `check_session_health` to test each configured connection online.

## What changes in 3.0

Version 3.0 uses **MCP TypeScript SDK 2.5.0** on the server and gateway clients. Each connection negotiates its own protocol. Modern clients can use `2026-07-28`, and earlier clients can continue with `2025-11-25`.

- **Explore tools and results.** Browse schemas with `search_tools`, filter page matches or sort returned rows locally. All 200 tools expose output schemas for text and graphical clients.
- **Follow a guided workflow.** Use the bundled skills for discovery, pages, tables and editing. Starter mode includes the first three.
- **Run long reads in the background.** Track, subscribe to or cancel [nine supported reads](docs/MCP-V2.md#long-reads-and-change-notifications). Clients without Tasks support receive results inline.
- **Track changes.** Follow resource links, subscribe to updates or [poll for external changes](docs/MCP-V2.md#poll-external-changes) to pages and schemas.
- **Review edits.** [Preview a native Markdown replacement](docs/CONTENT.md#native-markdown-v3), check the revision, then confirm the draft. Set `FUSEBASE_REVIEW=writes` to require review of writes in a form-capable client.

[Client compatibility](docs/MCP-V2.md#compatibility) · [MCP features](https://fusebase-mcp.thefusebase.app/capabilities) · [Page examples](docs/CONTENT.md) · [Table queries](docs/TOKEN-ROUTES.md#read-just-the-rows-and-columns-you-need)

## Find and load just the tools you need

The generated `--starter` configuration pins one profile and 20 reads across both gateways. Removing `--starter` restores the default local policy, which loads 36 core tools and **allows writes**. For a broader read-only catalog, set `FUSEBASE_READ_ONLY=true` and `FUSEBASE_TOOLS=all` or use a [tool allowlist](docs/OPERATIONS.md#limit-the-tool-surface).

Check `canChangeTier` and `activeTools` at `fusebase://status`. In an unrestricted local session, `set_tool_tier` can load a few extra tools for one task.

<details>
<summary><strong>Example · Find three table tools, load them and return to core</strong></summary>

Run these four calls in order.

| Tool | Arguments | Result |
| --- | --- | --- |
| `search_tools` | `{"query":"database rows","connection":"dashboards","readOnly":true}` | Find matching reads |
| `search_tools` | `{"name":"get_database_schema"}` | Inspect the input and output schemas |
| `set_tool_tier` | `{"tier":"focused","tools":["list_dashboards","get_database_schema","get_database_rows"]}` | Add three table tools to core |
| `set_tool_tier` | `{"tier":"core"}` | Return to core |

</details>

Use `{"tier":"all"}` to load every permitted tool. If your client caches the list, set the policy before startup and reconnect. The [tool reference](docs/TOOLS.md) covers inputs, connections and effects for every tool.

### Before editing

- Check [Gate permissions](docs/TOKEN-ROUTES.md#look-up-gate-permissions) for native Markdown. After a timeout, read the page or agent thread before retrying.
- Keep files in separate blocks. Classic page replacement stops if an [inline table could lose an attachment](docs/CONTENT.md#attachments-in-classic-tables).
- **New [Gate uploads](docs/CONTENT.md#attach-a-stored-file-through-gate) are public**, even on private pages. Keep confidential files off that route.

## Operate a shared server

Every caller shares the server's FuseBase identity. Isolate tenants with separate instances and data directories. This local example starts with read-only tools at `http://127.0.0.1:3000/mcp`.

```sh
npx --no-install fusebase-mcp --transport http --host 127.0.0.1 --port 3000 --starter
```

Modern HTTP uses a fixed tool list. Choose it at startup and preview it with `--transport http --list-tools`. For remote access, use TLS and configure `MCP_AUTH_TOKEN` or [OAuth scopes](docs/OPERATIONS.md#oauth-access-for-managed-clients). See [Server Cards](docs/MCP-V2.md#server-cards) for client discovery. Review [routing, metrics and health checks](docs/OPERATIONS.md#network-deployment) before adding replicas.

<details>
<summary><strong>Run the stable container over stdio</strong> · Linux x86-64</summary>

Pass the tokens already set in your environment. The command runs the server until the client disconnects.

```sh
docker run --rm -i -e FUSEBASE_GATE_TOKEN -e FUSEBASE_DASHBOARDS_TOKEN ghcr.io/ryan-haver/fusebase-mcp:latest --starter
```

The `latest` tag follows stable builds. For reproducible deployments, use the full digest reference in the [3.0.0 release notes](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0). The `preview` tag is for prereleases. See [Docker and Compose](docs/OPERATIONS.md#docker) for storage and network setup.

</details>

## Release verification

The [3.0.0 release notes](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0) list the tested commit, container digest, live checks and skips. The [validation dashboard](https://fusebase-mcp.thefusebase.app/validation) shows the exact build behind each result.

| Check | What it covers |
| --- | --- |
| Offline | Local MCP clients exercise all 200 tools. Unit tests check permissions, edits and recovery. |
| Live sandbox | Tests read back changes and run an independent cleanup sweep. Optional tests that need special access or fixtures report their skips separately. |
| Compatibility | Protocol conformance, both client generations, desktop and plugin startup, and the Linux container. |

<details>
<summary><strong>Compare with the first release candidate</strong></summary>

[RC1 downloads](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0-rc.1) · [RC1 CI results](https://github.com/ryan-haver/fusebase-mcp/actions/runs/49248953504) · [Changes since RC1](https://github.com/ryan-haver/fusebase-mcp/compare/v3.0.0-rc.1...v3.0.0)

RC1 passed 1,564 Windows unit tests, 65 conformance checks and 2,289 live assertions across 179 tools. Its live run skipped 25 checks. The stable release uses the same server code with updated packaging, version labels and documentation.

</details>

## Verify and contribute

From a source checkout, run the offline checks without replacing the dashboard's selected test record.

```sh
npm run test:offline -- --archive-only
```

The suite builds, type-checks, lints, measures [coverage](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TESTING.md#server-coverage) and audits the tool catalog. **Live tests can change or delete data and send email.** Read the [testing guide](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TESTING.md) before running them.

[Contributing](https://github.com/ryan-haver/fusebase-mcp/blob/master/CONTRIBUTING.md) · [Report a security issue](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
