# FuseBase MCP for desktop clients

Search your workspace, summarize a page or inspect a table. These community builds start **read-only** and use FuseBase's hosted Gate and Dashboards services. They include the production dependencies. The client must supply Node.js 22.19 or later.

Download the [3.0 RC1 assets](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0-rc.1) and the accompanying `SHA256SUMS`. The `.tgz` is the full server package for npm. Choose the `.mcpb` or `-plugin.zip` for clients that install bundles directly.

| Choose | What you get |
| --- | --- |
| `.mcpb` for desktop extension hosts | 20 read tools, with 9 optional edits controlled by the **Read-only access** switch |
| `-plugin.zip` for [Agent Plugins](https://agent-plugins.org/specification) and Claude Code | The same 20 reads with a fixed policy |
| [Full server](https://github.com/ryan-haver/fusebase-mcp#readme) | All tool categories, configurable policy, web login, resources, prompts and HTTP deployment |

## Before installing

Use a trusted source for the archive and its SHA-256 digest. These local builds are unsigned. A matching checksum verifies the file against that digest. Check your organization's policy on custom extensions and access to workspace data.

From the folder containing the archives and checksum file, compare the hashes using one of these commands. For a GitHub release, use `SHA256SUMS` in place of the local build's `.sha256` file. The release file covers the server tarball, both bundles and the dependency inventory. When downloading just one file, compare its digest with the corresponding entry.

- In PowerShell, run `Get-FileHash -Algorithm SHA256 -Path .\*.mcpb,.\*-plugin.zip` and compare the hashes to `Get-Content .\*.sha256`.
- On macOS, run `shasum -a 256 -c fusebase-mcp-*.sha256` with all the listed files in the same folder. On Linux, use `sha256sum -c fusebase-mcp-*.sha256`.

## Install the desktop extension

1. Open the desktop client's extension manager. In [Claude Desktop](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop), go to Extensions, open advanced settings and choose the local extension installer. Select the `.mcpb` file.
2. Supply a scoped [Gate token](https://thefusebase.com/guides/fusebase-ai/connect-external-ai-agents-to-fusebase-with-mcp/) for pages, a [Dashboards token](https://thefusebase.com/guides/mcp/) for tables, or both for the same organization. Use the extension's sensitive settings fields. Keep tokens out of chats and files you share.
3. Leave **Read-only access** enabled. Try the request below. If you later need edits, disable read-only access in extension settings and reconnect.

Optional edits include creating pages and folders, appending page content, moving pages within a workspace, adding workspace tags, changing page tags and favorites, adding table rows and updating cells. Confirm the workspace and intended changes before use. Deletion, unrestricted calls, browser login and CLI execution are excluded.

## Install the read-only plugin

Use a client that supports local [stdio plugins](https://developers.openai.com/plugins/deploy/desktop-only). Give its server process `FUSEBASE_GATE_TOKEN`, `FUSEBASE_DASHBOARDS_TOKEN` or both through your secret manager. Confirm the client passes them into the plugin. Choose the ZIP or extract it to a dedicated folder and select the folder containing `plugin.json`, depending on your client.

With [Claude Code](https://code.claude.com/docs/en/cli-reference), try `claude --plugin-dir "/path/to/fusebase-mcp-VERSION-plugin.zip"` for one session. Replace the path with your actual archive. For clients supporting standalone MCP servers, you can also use `node /path/to/extracted/dist/index.js --transport stdio`. **Launching the Node entry point directly bypasses the client manifest.** Set `FUSEBASE_READ_ONLY=true` and your tool allowlist explicitly in that case.

## Explore available tools

Call `check_version` without arguments to inspect `mcp.features`. Use `search_tools` to browse the permitted catalog, with an interactive explorer on hosts that support MCP Apps. Compatible hosts can also show page matches, dashboard schemas and sortable rows without extra API calls. These builds include three read workflows for discovery, pages and tables. The optional edit selection keeps the same read workflows. The [MCP v2 guide](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/MCP-V2.md) covers client support, input forms and background reads.

## Try a first request

> Check my FuseBase connections. If Gate is connected, show the workspaces I can read and let me choose one. Search it for onboarding pages, then summarize the one I select. If only Dashboards is connected, show the available tables and ask which one to inspect.

Use `check_session_health` if access fails. A missing connection means the matching tools are unavailable until you supply credentials. A permissions error may require a more narrowly scoped request or help from the workspace owner.

## Data and upgrades

The manifests skip the project `.env` file. Desktop state lives in `~/.fusebase-mcp/desktop`. The plugin uses its client's plugin data directory. Use a dedicated account and protect access to local state. Page and table data pass through the AI client. Review its retention settings. Reinstall a trusted newer build to update. Keep secrets and per-user data outside the archive.

## Build from source

Use a checkout and a recent npm with [CycloneDX support](https://docs.npmjs.com/cli/v11/commands/npm-sbom/). Run `npm ci --ignore-scripts` followed by `npm run bundle`. Only the package registry is needed for missing dependencies. The build writes both archives, the `.cdx.json` software bill of materials and `.sha256` checksums to `artifacts/bundles/`. Use `npm run bundle -- --output=artifacts/another-build` to keep multiple builds.

The build checks package versions and dependency integrity metadata, starts each manifest through an MCP client with no account, compares the tool sets, and reads back every archive entry. Desktop installation and tenant-specific permissions still require testing in the target environment.
