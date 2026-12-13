// Build two local installers from one fresh, locked production install. No project
// data directory, dotfiles, local dependencies or untracked documents enter the bundle.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { zipSync, unzipSync } from "fflate";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = realpathSync(resolve(import.meta.dirname, ".."));
const options = parseArgs({ options: { output: { type: "string" } } }).values;
const output = resolve(options.output ?? join(root, "artifacts", "bundles"));
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run this build with npm run bundle.");
const json = file => JSON.parse(readFileSync(file, "utf8"));
const pkg = json(join(root, "package.json"));
const portable = json(join(root, "mcp.json")).mcpServers.fusebase;
const desktop = json(join(root, "manifest.json"));
const stem = pkg.name + "-" + pkg.version;
const deliverables = [stem + ".mcpb", stem + "-plugin.zip", stem + ".cdx.json", stem + ".sha256"];
for (const file of deliverables) {
  if (existsSync(join(output, file))) throw new Error("Bundle exists. Choose a new folder with npm run bundle -- --output=<folder>.");
}

const tempParent = resolve(process.env.FUSEBASE_TEST_ARTIFACT_DIR || tmpdir());
mkdirSync(tempParent, { recursive: true });
const parent = realpathSync(tempParent);
const staging = mkdtempSync(join(parent, "fusebase-bundle-"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const runNpm = args => execFileSync(process.execPath, [npm, ...args], {
  cwd: staging, encoding: "utf8", timeout: 240_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
});

// npm 10 emits one component per install path. npm 11 already groups equal packages.
// Verify all immutable fields and preserve every installed location for each unique reference.
function normalizeInventory(sbom, packages) {
  const roots = new Map();
  for (const component of sbom.components) {
    const ref = component["bom-ref"];
    const paths = packages.get(component.name + "@" + component.version);
    assert(paths?.length && ref, "Inventory contains an unknown component");
    const properties = (component.properties ?? []).filter(prop => prop.name !== "cdx:npm:package:path");
    const entry = { ...component, properties: [
      ...properties, ...paths.map(value => ({ name: "cdx:npm:package:path", value })),
    ] };
    if (roots.has(ref)) assert.deepEqual(entry, roots.get(ref), "Conflicting inventory records for " + ref);
    roots.set(ref, entry);
  }
  sbom.components = [...roots.values()];
  assert.equal(roots.size, packages.size);
  assert.deepEqual(new Set(sbom.components.map(item => item.name + "@" + item.version)), new Set(packages.keys()));
  const valid = new Set([sbom.metadata.component["bom-ref"], ...roots.keys()]);
  const graph = new Map();
  for (const entry of sbom.dependencies) {
    assert(valid.has(entry.ref) && entry.dependsOn.every(ref => valid.has(ref)), "Unknown dependency reference");
    if (graph.has(entry.ref)) assert.deepEqual(entry, graph.get(entry.ref), "Conflicting dependencies for " + entry.ref);
    graph.set(entry.ref, entry);
  }
  assert.deepEqual(new Set(graph.keys()), valid);
  sbom.dependencies = [...graph.values()];
}

function install() {
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(root, file), join(staging, file));
  runNpm(["ci", "--omit=dev", "--ignore-scripts", "--no-bin-links", "--no-fund", "--no-audit", "--prefer-offline"]);
  // npm's omit selector can drop transitive packages shared by production and development.
  // Inventory the actual prod-only tree without applying another omit filter.
  const { scripts, devDependencies, ...runtime } = pkg;
  assert(scripts && devDependencies);
  writeFileSync(join(staging, "package.json"), JSON.stringify(runtime, null, 2) + "\n");
  const sbom = JSON.parse(runNpm(["sbom", "--offline", "--include=dev", "--sbom-format=cyclonedx"]));
  const installed = json(join(staging, "node_modules", ".package-lock.json")).packages;
  const locked = json(join(staging, "package-lock.json")).packages;
  const packages = new Map();
  for (const [path, info] of Object.entries(installed)) {
    if (!path) continue;
    assert(!info.dev && info.integrity && info.integrity === locked[path]?.integrity, "Unexpected dependency " + path);
    const { name, version } = json(join(staging, path, "package.json"));
    assert.equal(version, info.version);
    const key = name + "@" + version;
    if (!packages.has(key)) packages.set(key, []);
    packages.get(key).push(path);
  }
  assert.equal(sbom.metadata.component.version, pkg.version);
  normalizeInventory(sbom, packages);
  console.log("Verified " + packages.size + " production components against the CycloneDX inventory.");
  return Buffer.from(JSON.stringify(sbom, null, 2) + "\n");
}

function collect(base, path, files) {
  const absolute = join(base, path);
  const info = lstatSync(absolute);
  if (info.isDirectory()) {
    for (const name of readdirSync(absolute).sort()) {
      if (name === ".bin" || name === ".package-lock.json") continue;
      collect(base, path + "/" + name, files);
    }
    return;
  }
  assert(info.isFile() && !info.isSymbolicLink(), "Refusing a linked or special file " + path);
  assert(!/(^|\/)(?:\.git|\.env(?:\..*)?|\.key|\.npmrc|.*\.enc)(?:\/|$)/.test(path), "Unexpected private file " + path);
  if (path.startsWith("dist/") && path !== "dist/tool-explorer.html" && path !== "dist/results.html" && !path.endsWith(".js")) return;
  files[path] = readFileSync(absolute);
}

function archive(shared, manifests) {
  const files = { ...shared };
  for (const path of manifests) collect(root, path, files);
  // Fixed local ZIP timestamp makes entries independent of checkout times.
  const bytes = zipSync(files, { level: 6, mtime: new Date(2000, 0, 1) });
  const expanded = unzipSync(bytes);
  assert.equal(Object.keys(expanded).length, Object.keys(files).length);
  for (const [name, original] of Object.entries(files)) {
    assert(original.equals(expanded[name]), "Bundle read-back failed for " + name);
  }
  return bytes;
}

function expand(value, vars) {
  return value.replace(/\$\{([^}]+)\}/g, (_, variable) => {
    assert(Object.hasOwn(vars, variable), "Unknown bundle variable " + variable);
    return vars[variable];
  });
}

async function smoke(config, variables, expectedTools) {
  const env = Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, expand(value, variables)]));
  assert.equal(config.command, "node");
  const transport = new StdioClientTransport({
    command: process.execPath, args: config.args.map(arg => expand(arg, variables)),
    cwd: config.cwd ? expand(config.cwd, variables) : parent, env, stderr: "pipe",
  });
  const client = new Client({ name: "bundle-check", version: pkg.version }, { versionNegotiation: { mode: "auto" } });
  try {
    await client.connect(transport);
    assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [...expectedTools].sort());
    if (env.FUSEBASE_READ_ONLY === "true") assert(tools.every(t => t.annotations.readOnlyHint));
    const result = await client.callTool({ name: "check_version", arguments: {} });
    assert.equal(result.structuredContent.version, pkg.version);
    assert.deepEqual(result.structuredContent.mcp.features.skills, ["fusebase-find", "fusebase-pages", "fusebase-tables"]);
    const explorer = tools.find(tool => tool.name === "search_tools");
    const app = await client.readResource({ uri: explorer._meta.ui.resourceUri });
    assert.match(app.contents[0].text, /Tool explorer/);
    assert.deepEqual((await client.listResourceTemplates()).resourceTemplates.map(t => t.uriTemplate), ["skill://fusebase/{+path}"]);
    assert.equal(client.getServerCapabilities().prompts, undefined);
    assert.equal(result.structuredContent.mcp.protocolVersion, "2026-07-28");
    assert.match(result.structuredContent.mcp.sdk.server, /^2\./);
  } finally { await client.close(); }
}

try {
  const inventory = install();
  const shared = {};
  collect(staging, "package.json", shared);
  collect(staging, "node_modules", shared);
  collect(root, "dist", shared);
  collect(root, "assets/icon.png", shared);
  for (const file of pkg.files) if (file !== "dist") collect(root, file, shared);
  // Show installation instructions first in an extracted package. Retain the full server guide separately.
  shared["SERVER.md"] = shared["README.md"];
  shared["README.md"] = readFileSync(join(root, "docs", "BUNDLES.md"));
  for (const [name, content] of Object.entries(shared)) {
    if (!name.startsWith("dist/")) continue;
    const dest = join(staging, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, { flag: "wx" });
  }
  assert(shared["dist/index.js"]);
  assert(shared["dist/tool-explorer.html"]);
  assert(shared["dist/results.html"]);
  for (const path of ["manifest.json", "plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    assert.equal(json(join(root, path)).version, pkg.version, "Version mismatch in " + path);
  }

  const reads = portable.env.FUSEBASE_TOOL_ALLOWLIST.split(",");
  const config = desktop.server.mcp_config;
  const vars = {
    PLUGIN_ROOT: staging, PLUGIN_DATA: staging, CLAUDE_PLUGIN_ROOT: staging, CLAUDE_PLUGIN_DATA: staging,
    __dirname: staging, HOME: staging, "user_config.read_only": String(desktop.user_config.read_only.default),
    "user_config.gate": "", "user_config.dashboards": "",
  };
  await smoke(portable, vars, reads);
  await smoke(json(join(root, ".claude-plugin/plugin.json")).mcpServers.fusebase, vars, reads);
  await smoke(config, vars, reads);
  await smoke(config, { ...vars, "user_config.read_only": "false" }, config.env.FUSEBASE_TOOL_ALLOWLIST.split(","));
  console.log("Checked desktop and plugin startup, read-only defaults and the optional edit catalog.");

  const desktopZip = archive(shared, ["manifest.json"]);
  const pluginZip = archive(shared, ["plugin.json", "mcp.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]);
  const results = [desktopZip, pluginZip, inventory];
  const sums = results.map((bytes, i) => sha(bytes) + "  " + deliverables[i]).join("\n") + "\n";
  mkdirSync(output, { recursive: true });
  [...results, sums].forEach((content, i) => {
    writeFileSync(join(output, deliverables[i]), content, { flag: "wx" });
    console.log(deliverables[i] + " (" + content.length + " bytes)");
  });
  console.log("Verified local bundles in " + output);
} finally {
  // This directory was created exclusively by the current build, under a resolved parent.
  if (dirname(staging) === parent && basename(staging).startsWith("fusebase-bundle-") &&
      !lstatSync(staging).isSymbolicLink() && realpathSync(staging) === staging) {
    rmSync(staging, { recursive: true, maxRetries: 3 });
  }
}
