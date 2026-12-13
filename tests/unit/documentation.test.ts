import { readFileSync } from "node:fs";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import { describe, expect, it, vi } from "vitest";
import { validateBlocks } from "../../src/content-validation.js";
import { createFusebaseServer } from "../../src/server.js";
import { serverSettings } from "../../src/settings.js";
import { registeredTools } from "../../src/tools/registry.js";
import { fakeClient, startServer } from "./helpers/server.js";
import { startHttpServer } from "../../src/http-server.js";
import { modernHttp } from "./helpers/modern-http.js";
import { parseEnv } from "node:util";
import { starterConfig, starterTools } from "../../src/starter.js";

function read(path: string) {
  return readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
}

describe("portable clients", () => {
  it("starts a single local stdio server without forcing the extended catalog", () => {
    const shared = JSON.parse(read(".mcp.json")).mcpServers.fusebase;
    const open = JSON.parse(read("opencode.json")).mcp.servers;
    expect(shared).toEqual({ command: "node", args: ["dist/index.js", "--transport", "stdio"] });
    expect(open.fusebase).toEqual({ type: "local", command: [shared.command, ...shared.args], pool: false });
    for (const name of ["gate", "dashboards"]) {
      expect(open["fusebase-" + name + "-direct"]).toEqual({
        type: "remote", disabled: true, oauth: false, url: "https://" + name + "-mcp.thefusebase.com/mcp",
        headers: { Authorization: "Bearer {env:FUSEBASE_" + name.toUpperCase() + "_TOKEN}" },
      });
    }
  });

  it("uses the same command for every supported client configuration and the README example", () => {
    const entry = JSON.parse(starterConfig("json")).mcpServers.fusebase;
    expect(entry.command).toBe(process.execPath);
    expect(entry.args.slice(1)).toEqual(["--transport", "stdio", "--starter"]);
    expect(JSON.parse(starterConfig("vscode")).servers.fusebase).toEqual({ type: "stdio", ...entry });
    expect(JSON.parse(starterConfig("opencode")).mcp.servers.fusebase).toEqual({
      type: "local", pool: false, command: [entry.command, ...entry.args],
    });
    const lines = starterConfig("codex").split("\n");
    expect(lines[0]).toBe("[mcp_servers.fusebase]");
    expect(JSON.parse(lines[1].split(" = ")[1])).toBe(entry.command);
    expect(JSON.parse(lines[2].split(" = ")[1])).toEqual(entry.args);
    const sample = read("README.md").match(/```json\n([\s\S]*?)\n```/)![1];
    expect(JSON.parse(sample).mcpServers.fusebase.args.slice(1)).toEqual(entry.args.slice(1));
  });

  it("keeps read access consistent in all bundles and limits optional desktop edits", async () => {
    const desktop = JSON.parse(read("manifest.json"));
    const local = JSON.parse(read("mcp.json")).mcpServers.fusebase;
    const claude = JSON.parse(read(".claude-plugin/plugin.json")).mcpServers.fusebase;
    expect(local.env.FUSEBASE_TOOL_ALLOWLIST).toBe(claude.env.FUSEBASE_TOOL_ALLOWLIST);
    expect(desktop.user_config.read_only.default).toBe(true);
    for (const key of ["gate", "dashboards"]) {
      expect(desktop.user_config[key]).toMatchObject({ type: "string", default: "", sensitive: true });
    }
    const expectedReads = local.env.FUSEBASE_TOOL_ALLOWLIST.split(",").sort();
    expect(expectedReads).toHaveLength(20);
    expect([...starterTools].sort()).toEqual(expectedReads);
    for (const readOnly of [true, false]) {
      const env = { ...desktop.server.mcp_config.env, FUSEBASE_READ_ONLY: String(readOnly) };
      const settings = serverSettings({ transport: "stdio" }, env);
      const { server, catalog } = createFusebaseServer({ ...settings.policy, buildClient: vi.fn() });
      try {
        expect(catalog.status()).toMatchObject({ readOnly, filtered: true, profileLocked: true, canChangeTier: false });
        const items = catalog.inventory();
        expect(items.filter(i => i.readOnly).map(i => i.name).sort()).toEqual(expectedReads);
        expect(items.every(i => i.connections.some(c => ["gate", "dashboards", "local"].includes(c)))).toBe(true);
        expect(items.filter(i => !i.readOnly).map(i => i.name).sort()).toEqual(readOnly ? [] : [
          "add_database_row", "append_page_content", "create_folder", "create_page", "create_workspace_tag",
          "set_page_favorite", "update_database_cell", "update_page", "update_page_tags",
        ]);
      } finally { await server.close(); }
    }
  });

  it("uses a square, packaged icon and consistent portable metadata", () => {
    const plugin = JSON.parse(read("plugin.json"));
    const codex = JSON.parse(read(".codex-plugin/plugin.json"));
    const desktop = JSON.parse(read("manifest.json"));
    const claude = JSON.parse(read(".claude-plugin/plugin.json"));
    expect(plugin.extensions["com.openai"].interface).toEqual(codex.interface);
    expect(claude.icon).toBe(codex.interface.logo);
    expect(claude.icon).toBe("./" + desktop.icon);
    const png = readFileSync(new URL("../../" + desktop.icon, import.meta.url));
    expect(png.readUInt32BE(0)).toBe(0x89504e47);
    expect(png.readUInt32BE(16)).toBe(png.readUInt32BE(20));
    expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(512);
    expect(png.readUInt32BE(16)).toBeLessThanOrEqual(2048);
    expect(png.length).toBeLessThan(2_000_000);
  });
});

describe("operator examples", () => {
  it("keeps relative documentation links usable in an installed npm package", () => {
    const files = new Set<string>(JSON.parse(read("package.json")).files);
    const missing: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const base = new URL(file, "https://package.invalid/");
      const visit = (node: Nodes) => {
        if (node.type === "link" || node.type === "definition" || node.type === "image") {
          const target = new URL(node.url, base);
          if (target.origin === base.origin && !files.has(decodeURIComponent(target.pathname.slice(1)))) {
            missing.push(file + " links to " + node.url);
          }
        }
        if ("children" in node) node.children.forEach(visit);
      };
      visit(fromMarkdown(read(file)));
    }
    expect(missing).toEqual([]);
  });

  it.each([

    { path: "docs/CONTENT.md", names: [
      "search_pages", "get_page_content", "append_page_content", "append_page_content", "append_page_content",
      "update_page_content", "update_page_content", "attach_gate_file",
    ] },
    { path: "docs/TOKEN-ROUTES.md", names: [
      "list_org_groups", "get_group_access", "stage_portal_page", "count_isolated_sql_rows",
      "get_database_rows", "update_view", "fusebase_token_permission_catalog",
    ] },
  ])("keeps $path valid against registered inputs and editor blocks", async ({ path, names }) => {
    const { server } = createFusebaseServer({ buildClient: vi.fn() });
    try {
      const tools = registeredTools(server);
      const examples = [...read(path).matchAll(/```json\n([\s\S]*?)\n```/g)];
      expect(examples).toHaveLength(names.length);
      for (const [i, [, json]] of examples.entries()) {
        const input = JSON.parse(json);
        const parsed = await tools.get(names[i])!.inputSchema!["~standard"].validate(input);
        expect(parsed.issues, names[i]).toBeUndefined();
        if (input.blocks) expect(validateBlocks(input.blocks)).toEqual(input.blocks);
      }
    } finally { await server.close(); }
  });

  it("runs the MCP guide's search and poll examples through the wire handlers", async () => {
    const client = fakeClient({
      searchPages: async () => ({ match: "text", pages: [], nextOffset: null }), readPageDocument: async () => ({ format: "html", text: "example" }),
      getViewSchema: async () => ({ schemaHash: "a".repeat(64) }),
    });
    const http = await startHttpServer({ host: "127.0.0.1", port: 0, maxSessions: 4, allowedHosts: ["127.0.0.1"], allowedOrigins: [] },
      () => createFusebaseServer({ stateless: true, events: true, buildClient: () => client }).server, { version: "test" });
    try {
      const call = modernHttp("http://127.0.0.1:" + http.port);
      const examples = [...read("docs/MCP-V2.md").matchAll(/```json\n([\s\S]*?)\n```/g)].map(([, json]) => JSON.parse(json));
      expect(examples).toHaveLength(3);
      const search = await call("tools/call", { name: "search_pages", arguments: examples[0] });
      expect(search.result.structuredContent).toMatchObject({ pages: [] });
      for (const params of examples.slice(1)) {
        const first = await call("events/poll", params);
        expect(first.result).toMatchObject({ events: [], truncated: false, cursor: expect.any(String) });
        const next = await call("events/poll", { ...params, cursor: first.result.cursor });
        expect(next.result).toMatchObject({ events: [], truncated: false });
      }
    } finally { await http.close(); }
  });

  it("parses the OAuth deployment example without contacting the issuer", () => {
    const examples = [...read("docs/OPERATIONS.md").matchAll(/```dotenv\n([\s\S]*?)\n```/g)];
    const config = serverSettings({}, parseEnv(examples[1][1]));
    expect(config.http?.oauth).toMatchObject({ resource: "https://mcp.example.org/mcp" });
    expect(config.policy).toMatchObject({ oauth: true, stateless: true, readOnly: true, remote: true });
  });

  it("can complete the README discovery and focused-tier examples without an account", async () => {
    const buildClient = vi.fn();
    const session = await startServer(undefined, { buildClient });
    try {
      const calls = [...read("README.md").matchAll(/^\| `(search_tools|set_tool_tier)` \| `(\{.+?\})` \|/gm)];
      expect(calls).toHaveLength(4);
      for (const [, name, input] of calls) {
        const result = await session.callText(name, JSON.parse(input));
        expect(result.isError, result.text).toBe(false);
        if (name === "search_tools") expect(JSON.parse(result.text).total).toBeGreaterThan(0);
      }
      expect(buildClient).not.toHaveBeenCalled();
      expect(session.catalog.status().tier).toBe("core");
    } finally { await session.close(); }
  });

  it("starts the documented reporting policy with exactly the selected reads", async () => {
    const env = parseEnv(read("docs/OPERATIONS.md").match(/```dotenv\n([\s\S]*?)\n```/)![1]);
    const settings = serverSettings({ transport: "http" }, env);
    const { server, catalog } = createFusebaseServer({ ...settings.policy, buildClient: vi.fn() });
    try {
      expect(catalog.status()).toMatchObject({ readOnly: true, remote: true, profileLocked: true, canChangeTier: false });
      expect(catalog.inventory().map(t => t.name).sort()).toEqual(env.FUSEBASE_TOOL_ALLOWLIST!.split(",").sort());
    } finally { await server.close(); }
  });
});
