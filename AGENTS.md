# FuseBase MCP — AI Agent Instructions & Playbook

> **Target Audience:** Autonomous AI coding agents (Claude Code, OpenAI Codex, Cursor Agent, Antigravity, Devin, Aider, OpenCode, Windsurf).
> **Purpose:** Connect to, interact with, and manipulate FuseBase workspaces efficiently with zero token waste and zero context clutter.

---

## 1. Context Protection & Tool Tiers (CRITICAL)

The unrestricted local server has 200 tools (36 core and 164 extended). Start in core for everyday work. HTTP and operator policy can reduce these counts.

1. Call `search_tools` with a query or connection to discover permitted tools. An exact `name` returns the full input and output schemas. Check `isError` before consuming `structuredContent`.
2. When you need database, portal or automation features, load the tools for the task. For example, call `set_tool_tier` with `{"tier":"focused","tools":["list_dashboards","get_database_schema","get_database_rows"]}`. A new selection replaces the previous one for this session.
3. For broader access, use `{"tier":"all"}` or launch with `FUSEBASE_TOOLS=all`. Return with `{"tier":"core"}`. Respect fixed read-only, profile and operator restrictions.

Use `check_version` or `fusebase://status` to check [MCP v2 features](docs/MCP-V2.md). Modern HTTP has no persistent tier. If `canChangeTier` is false, use only the configured tools. For interactive requests, show the complete arguments to the user and wait for an explicit answer. Never manufacture an approval. For background reads, follow the returned task ID until a terminal status and check the tool result.

See [the generated reference](docs/TOOLS.md) for connection and effect hints.

---

## 2. Authentication Modes (Zero-Browser Recommended)

FuseBase MCP supports three authentication methods:

### Mode 1: Pure Token Mode (Recommended for Autonomous Agents)
Gate and Dashboards tokens connect directly to the hosted MCP services without a browser. Gate covers page search and navigation, classic text appends, membership, portals and isolated stores. Dashboards covers table discovery, rows, views and relations. Confirm options and permissions in [the route guide](docs/TOKEN-ROUTES.md).
```bash
# In your agent config or .env:
FUSEBASE_GATE_TOKEN=your_gate_mcp_token
FUSEBASE_DASHBOARDS_TOKEN=your_dashboards_mcp_token
# or unified platform token:
# FUSEBASE_TOKEN=your_token
```
> **Zero Configuration:** The server discovers missing tenant settings on demand. Verify connections with `check_session_health` and use `list_workspaces` to choose a workspace. No cookies or local browser binaries needed.

### Mode 2: Cached Session Cookie (Local Machines Only)
If browser cookies were already authenticated on the machine, the server automatically reads encrypted cookies from `data/cookie.enc` or environment `FUSEBASE_COOKIE`. This enables real-time Y.js CRDT WebSocket collaboration.

### Mode 3: Hybrid Mode
Configure both for access to token and web capabilities. Classic collaborative editing uses the web session. Many database operations also prefer the session when one is present. Review the route before any write.

---

## 3. Token-Saving Conventions

When working with page content:
1. **Always read Markdown, not raw HTML**:
   ```json
   {
     "tool": "get_page_content",
     "arguments": {
       "workspaceId": "YOUR_WORKSPACE_ID",
       "pageId": "YOUR_PAGE_ID",
       "format": "markdown"
     }
   }
   ```
   Use `maxLength` with `nextOffset` and `contentHash` when a document is large. See [examples](docs/CONTENT.md).
2. **Append content non-destructively**:
   Use `append_page_content` with GitHub-style markdown. GitHub callouts (`> [!NOTE]`, `> [!WARNING]`, `> [!TIP]`) become native colored hint blocks in the web editor. Gate-only classic append renders Markdown as escaped HTML by default. Use `gateFormat: "text"` for the literal source.
   For native pages, read with `contentVersion: "markdown_v3"` and keep the returned revision. Preview a replacement with that revision and the complete draft. Show the proposed changes and target to the user. Repeat with `confirm: true` only after approval. Check `contentWritten` and verify the resulting page. See [native Markdown](docs/CONTENT.md#native-markdown-v3).
3. **Attachments**:
   `download_attachment` returns images as native MCP image objects and streams files to disk without bloating conversational context.
4. **Local guides**. Use `search_guides` with a phrase, official article URL, resource URI or `section/slug`. Add `includeLinks: true` for resource links. A help article can describe capabilities outside the current account's grants. Check discovery before acting.

---

## 4. Choosing the Right Database Primitive

FuseBase provides two distinct database models:

| Primitive | What It Is | Best Used For | Toolset |
|---|---|---|---|
| **Inline Document Table** | A table block embedded inside a page alongside markdown text and headers. | Meeting notes, character sheets, portfolio summaries, visual progress bars. | Handled via `append_page_content` or `update_page_content` using TableBlock schema. |
| **Relational Database (Dashboards)** | Standalone workspace-level relational table with multiple views (Grid, Kanban, Calendar), custom columns, lookups, and formula fields. | Enterprise trackers, CRM pipelines, bug trackers, multi-user project management. | `create_database`, `add_database_column`, `add_database_row`, `link_database_rows`, `create_view`. *(Requires Extended Tier).* |

---

## 5. Safety & Guardrails

- **`[DESTRUCTIVE]` Tag**: Tools marked `[DESTRUCTIVE]` (e.g. `delete_page`, `delete_database`, `delete_database_row`, `delete_relation`, `delete_automation_flow`) permanently destroy data. Confirm IDs before executing.
- **Scratch Directory**: Store scratch scripts, temporary data scrapers, and JSON payloads in `scratch/`. Never commit temporary files or secrets.

---

## 6. How to Run / Connect to FuseBase MCP

### Option A: Local Node.js (Stdio)
```bash
# 1. Build if not already built
npm ci --ignore-scripts && npm run build

# 2. Run over stdio
node dist/index.js
```

### Option B: Docker Container (Stdio — Zero Local Dependencies)
```bash
docker run -i --rm \
  -e FUSEBASE_GATE_TOKEN="your_token" \
  -e FUSEBASE_DASHBOARDS_TOKEN="your_token" \
  fusebase-mcp:latest
```

### Option C: Docker Container (Remote SSE / HTTP Network Service)
Set a dedicated random `MCP_AUTH_TOKEN` in the launching shell first.
```bash
docker run -d --name fusebase-mcp -p 127.0.0.1:3000:3000 \
  -e FUSEBASE_GATE_TOKEN="your_token" \
  -e FUSEBASE_DASHBOARDS_TOKEN="your_token" \
  -e MCP_TRANSPORT="http" \
  -e MCP_HOST="0.0.0.0" \
  -e MCP_AUTH_TOKEN \
  fusebase-mcp:latest
```
Connect to `http://localhost:3000/mcp` (Streamable HTTP; legacy SSE at `/sse`) with header `Authorization: Bearer <MCP_AUTH_TOKEN>`. Check `/health` for liveness. For individual access and separate read and write scopes, see [managed OAuth](docs/OPERATIONS.md#oauth-access-for-managed-clients). The port is published on loopback only; see `docker-compose.yml` before exposing it.

---

## 7. Client Configuration Examples

### Cursor IDE (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "fusebase": {
      "command": "node",
      "args": ["/absolute/path/to/fusebase-mcp/dist/index.js"],
      "env": { "FUSEBASE_READ_ONLY": "true" }
    }
  }
}
```

### Claude Desktop and Claude Code

Use the same JSON format as Cursor or register a local server in Claude Code.

```bash
claude mcp add --env FUSEBASE_READ_ONLY=true --transport stdio fusebase -- node "/absolute/path/to/fusebase-mcp/dist/index.js"
```

For writes, use an operator-approved configuration. Never store real credentials in a committed client configuration. See [operations](docs/OPERATIONS.md) for profiles, limits and deployment.
