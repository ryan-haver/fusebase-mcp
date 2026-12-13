# Claude Code & Claude Desktop Guide for FuseBase MCP

This file provides project commands, architecture guidelines, and best practices when working with FuseBase MCP using Anthropic's Claude Code or Claude Desktop.

---

## Quick Reference Commands

- **Build Project**: `npm run build`
- **Watch / Dev Mode**: `npm run dev`
- **Run Server (Stdio)**: `node dist/index.js`
- **Run Server (HTTP)**: `node dist/index.js --transport http --port 3000` (loopback by default, shared `MCP_AUTH_TOKEN` or [OAuth](docs/OPERATIONS.md#oauth-access-for-managed-clients) required off loopback)
- **Run Tests**:
  - Offline unit tests: `npm test`
  - Typecheck / lint: `npm run typecheck` / `npm run lint`
  - All offline stages (what CI runs): `npm run test:offline`
  - Live suites (need credentials + `FUSEBASE_WORKSPACE_ID` sandbox): `npm run test:live`
  - Known bugs are pinned as `it.fails` / `knownGap()` with IDs from `docs/PLAN-review-remediation.md`; remove the marker when you fix one.
- **Validation gate** (see [docs/TESTING.md](docs/TESTING.md)): install with `npm run hooks:install`. Every commit runs the offline checks; every push also runs the live suites. In live tests every write must be proven by a fresh read (`verifyWrite`), and a leftover sweep checks the sandbox is clean.

---

## Adding FuseBase MCP to Claude

### Claude Code CLI

```bash
claude mcp add --env FUSEBASE_READ_ONLY=true --transport stdio fusebase -- node "/absolute/path/to/fusebase-mcp/dist/index.js"
```

For Claude Desktop use the [README example](README.md#3-add-a-local-server). Run `node dist/index.js --doctor` for local checks and `check_session_health` for upstream connectivity.

## Secrets
- Secrets (Gate/Dashboards tokens, `FUSEBASE_SECRET_KEY`) live in 1Password. `.env` (gitignored) holds only `op://` references and IDs, and the server is started with `op run --env-file=.env`. See [docs/1PASSWORD.md](docs/1PASSWORD.md).
- Never print, log or commit secret values, and never commit anyone's real `.env` or MCP client config (vault/item names, Environment IDs, accounts). The shared `.mcp.json` stays generic; personal `op run` launches go in a local-scope entry.
- New tokens go into 1Password; add only the reference to `.env`. Check with `scripts/check-1password.ts` (names only) under a single `op run`, not many separate `op` calls: each one needs its own approval.
- `data/*.enc` (cookies, agent credentials) stay on disk, encrypted with `FUSEBASE_SECRET_KEY`.

## Protocol and client support

Use `check_version` or read `fusebase://status` to inspect the negotiated protocol, forms, workflow skills, interactive explorer and background reads. See [MCP v2](docs/MCP-V2.md). Modern HTTP has a fixed tool set. Only call `set_tool_tier` when `canChangeTier` is true. Require actual user approval whenever a review form appears.

## Token hygiene and context management

- Start with core tools. Find additional tools with `search_tools`. Use `set_tool_tier` in focused mode to activate just the required names. Read-only deployments have a fixed selection.
- Read pages using `get_page_content` with `format: "markdown"`. For large pages use `maxLength`, `nextOffset` and `contentHash`.
- See [AGENTS.md](AGENTS.md), [the tool catalog](docs/TOOLS.md) and [supported routes](docs/TOKEN-ROUTES.md). Keep the reference current with `npm run docs:tools`.
