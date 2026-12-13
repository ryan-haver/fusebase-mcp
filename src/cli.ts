import { parseArgs } from "node:util";
import { version } from "./version.js";

export const usage = `FuseBase MCP ${version}

Usage
  fusebase-mcp                         Serve a local MCP client over stdio
  fusebase-mcp --starter               Start with read-only page, directory and database tools
  fusebase-mcp --client-config FORMAT  Print a local starter config for json, codex, vscode or opencode
  fusebase-mcp --transport http        Serve /mcp on 127.0.0.1:3000
  fusebase-mcp --doctor [--json]       Check setup offline, without reading secret values from stores
  fusebase-mcp --list-tools [--json]   Show tools available under the shell's policy
  fusebase-mcp --help | --version

Options
  --host HOST      HTTP bind address. Non-loopback requires MCP_AUTH_TOKEN or OAuth
  --port PORT      HTTP port, or 0 for an available port
  --sse            Alias for --transport http, including legacy /sse

Setup
  Set FUSEBASE_GATE_TOKEN for pages or FUSEBASE_DASHBOARDS_TOKEN for tables.
  Set both for combined access. FUSEBASE_TOKEN is a unified token fallback.
  Use FUSEBASE_HOST, FUSEBASE_ORG_ID and fusebase-auth for web sessions.
  Use FUSEBASE_READ_ONLY=true to limit this process to reads on one profile.
  Use search_tools to find tools and set_tool_tier on a session that allows it.
  MCP 2026-07-28 HTTP uses a fixed tool set. Preview it with --list-tools --transport http.
  Set FUSEBASE_TOOLS=all or FUSEBASE_TOOL_ALLOWLIST for extended HTTP tools.
  Use check_version or fusebase://status to inspect negotiated MCP features.
  FUSEBASE_REVIEW=writes requires forms for writes. FUSEBASE_TASK_AFTER_MS=0 keeps reads inline.
  FUSEBASE_MCP_EVENTS=true enables polling for changed pages and view schemas.
  For OAuth access or public Server Cards see docs/OPERATIONS.md and docs/MCP-V2.md.

Help
  https://github.com/ryan-haver/fusebase-mcp#readme`;

export function parseCli(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args, strict: true, allowPositionals: false, options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      doctor: { type: "boolean" },
      starter: { type: "boolean" },
      "client-config": { type: "string" },
      "list-tools": { type: "boolean" },
      json: { type: "boolean" },
      transport: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      sse: { type: "boolean" },
    } });
  } catch {
    // Do not echo unexpected arguments. A user may have pasted a credential.
    throw new Error("Unknown option, unexpected argument or missing value. Run fusebase-mcp --help.");
  }
  const flags = parsed.values;
  if ([flags.help, flags.version, flags.doctor, flags["list-tools"], flags["client-config"] !== undefined].filter(Boolean).length > 1) {
    throw new Error("Select only one of --help, --version, --client-config, --list-tools or --doctor.");
  }
  if (flags["client-config"] !== undefined && (flags.transport !== undefined || flags.sse || flags.starter || flags.port !== undefined || flags.host !== undefined)) {
    throw new Error("--client-config always prints a local stdio starter configuration. Omit server options.");
  }
  if (flags.json && !flags.doctor && !flags["list-tools"]) throw new Error("--json requires --doctor or --list-tools.");
  if (flags.sse && flags.transport) throw new Error("Use either --sse or --transport.");
  return flags;
}

export type CliFlags = ReturnType<typeof parseCli>;

export function resolveTransport(flags: CliFlags, env: NodeJS.ProcessEnv) {
  const transport = (flags.sse ? "http" : flags.transport ?? env.MCP_TRANSPORT ?? "stdio").toLowerCase();
  if (!["stdio", "http", "sse"].includes(transport)) throw new Error("MCP transport must be stdio, http or sse.");
  if (transport === "stdio" && (flags.host !== undefined || flags.port !== undefined)) {
    throw new Error("--host and --port require --transport http.");
  }
  return transport === "stdio" ? "stdio" : "http";
}
