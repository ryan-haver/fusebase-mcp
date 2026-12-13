import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(import.meta.dirname, '..');
const artifactRoot = resolve(process.env.FUSEBASE_TEST_ARTIFACT_DIR || join(root, 'scratch'));
mkdirSync(artifactRoot, { recursive: true });
const fixture = mkdtempSync(join(artifactRoot, 'package-smoke-'));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this check using npm run test:package');
const runNpm = (args, cwd = root) => execFileSync(process.execPath, [npm, ...args], {
  cwd, encoding: 'utf8', windowsHide: true, timeout: 180000,
});
const packed = JSON.parse(runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', fixture]))[0];
const files = new Set(packed.files.map(file => file.path));
for (const file of files) {
  assert(!/(^|\/)(scratch|data|\.env[^/]*|\.cache|node_modules)(\/|$)/.test(file), 'Private files must not be packed');
}
for (const stale of ['dist/token-builder.js', 'dist/yjs-writer.js']) assert(!files.has(stale));
for (const file of ['README.md', 'LICENSE', 'SECURITY.md', 'CHANGELOG.md', 'docs/TOOLS.md', 'docs/CONTENT.md',
  'dist/tool-explorer.html', 'dist/results.html', 'docs/MCP-V2.md', 'docs/OPERATIONS.md', 'docs/BUNDLES.md', 'docs/TOKEN-ROUTES.md', 'dist/index.js', 'dist/auth.js', 'dist/scrape-guides.js']) {
  assert(files.has(file), 'Missing packaged file ' + file);
}

// Check links before packaging. A file present only in the checkout will not help an installed user.
for (const file of files) {
  if (!file.endsWith('.md')) continue;
  const body = readFileSync(join(root, file), 'utf8');
  for (const match of body.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
    if (/^[a-z]+:/i.test(match[1])) continue;
    const target = new URL(match[1], 'https://package.invalid/' + file);
    assert.equal(target.hostname, 'package.invalid');
    assert(files.has(decodeURIComponent(target.pathname.slice(1))), file + ' refers to an unpackaged file ' + match[1]);
  }
}

const installed = join(fixture, 'consumer');
mkdirSync(installed);
writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: 'fusebase-package-consumer', private: true }));
runNpm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', join(fixture, packed.filename)], installed);
// Run the original client in a separate consumer. No v1 dependency can leak into the product.
async function legacySdk() {
  const folder = join(fixture, 'legacy-consumer');
  mkdirSync(folder);
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'legacy-consumer', private: true }));
  runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-bin-links', '@modelcontextprotocol/sdk@1.32.2'], folder);
  const base = join(folder, 'node_modules', '@modelcontextprotocol', 'sdk');
  assert.equal(JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')).version, '1.32.2');
  const load = name => import(pathToFileURL(join(base, 'dist', 'esm', 'client', name + '.js')).href);
  const { Client: OldClient } = await load('index');
  const { StdioClientTransport: Stdio } = await load('stdio');
  const { StreamableHTTPClientTransport: Http } = await load('streamableHttp');
  const { SSEClientTransport: Sse } = await load('sse');
  async function test(wire, expected, dynamic) {
    const old = new OldClient({ name: 'v1-compat', version: '1.32.2' });
    try {
      await old.connect(wire, { timeout: 10000 });
      const tools = (await old.listTools()).tools;
      assert.equal(tools.length, expected);
      const status = JSON.parse((await old.readResource({ uri: 'fusebase://status' })).contents[0].text);
      assert.equal(status.canChangeTier, dynamic);
      const version = (await old.callTool({ name: 'check_version', arguments: {} })).structuredContent;
      assert.equal(version.mcp.protocolVersion, '2025-11-25');
      assert.equal(version.mcp.features.cacheHints, false);
      assert.equal(version.mcp.features.backgroundReads, false);
      assert.equal(version.mcp.features.events, false);
      assert.equal(version.mcp.features.taskAfterMs, 0);
      assert.equal(old.getServerCapabilities().extensions?.['io.modelcontextprotocol/tasks'], undefined);
      assert.match(version.mcp.sdk.server, /^2\./);
      if (dynamic) {
        const tier = await old.callTool({ name: 'set_tool_tier', arguments: { tier: 'focused', tools: ['get_database_rows'] } });
        assert.equal(tier.structuredContent.activeTools, expected + 1);
        assert.equal((await old.listTools()).tools.length, expected + 1);
      }
      if (wire instanceof Http && wire.sessionId) await wire.terminateSession();
    } finally { await old.close(); }
  }
  return { Stdio, Http, Sse, test };
}
const legacy = process.argv.includes('--legacy-sdk') ? await legacySdk() : undefined;
const pkg = join(installed, 'node_modules', 'fusebase-mcp');
const entry = join(pkg, 'dist/index.js');
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
const env = { ...process.env };
for (const [key, value] of Object.entries(env)) {
  if (/^(FUSEBASE_|MCP_|GATE_MCP_|DASHBOARDS_MCP_|PORT$)|TOKEN|COOKIE|SECRET|PASSWORD/i.test(key) ||
      value?.startsWith('op://')) delete env[key];
}
Object.assign(env, { FUSEBASE_NO_DOTENV: '1', FUSEBASE_DATA_DIR: join(fixture, 'runtime') });
const run = (file, ...args) => execFileSync(process.execPath, [file, ...args], {
  cwd: installed, env, encoding: 'utf8', timeout: 15000, windowsHide: true,
});

assert.equal(run(entry, '--version').trim(), manifest.version);
for (const helper of Object.values(manifest.bin)) assert.match(run(join(pkg, helper), '--help'), /fusebase-/);
const auth = await import(pathToFileURL(join(pkg, 'dist/auth.js')).href);
assert.equal(typeof auth.refreshCookies, 'function');
const inventory = JSON.parse(run(entry, '--list-tools', '--json'));
assert.equal(inventory.totalTools, 200);
assert.equal(inventory.activeTools, 36);
assert.throws(() => run(entry, '--doctor', '--json'), error =>
  error.status === 2 && JSON.parse(error.stdout).ok === false);
const synthetic = randomBytes(24).toString('hex');
env.FUSEBASE_GATE_TOKEN = synthetic;
const diagnosis = run(entry, '--doctor', '--json');
assert(!diagnosis.includes(synthetic));
assert.equal(JSON.parse(diagnosis).ok, true);
const clientConfig = run(entry, '--client-config', 'json');
assert(!clientConfig.includes(synthetic));
delete env.FUSEBASE_GATE_TOKEN;

async function verifyGuidance(client, expected) {
  const skills = new SkillsClient(client);
  assert(skills.supported);
  const listing = await skills.list();
  assert.equal(listing.skills.length, expected);
  for (const skill of listing.skills) assert((await skills.read(skill)).text.includes('name: ' + skill.frontmatter.name));
  const explorer = (await client.listTools()).tools.find(t => t.name === 'search_tools');
  const uri = explorer._meta.ui.resourceUri;
  const result = await client.readResource({ uri });
  assert.match(result.contents[0].text, /Tool explorer/);
  const pages = (await client.listTools()).tools.find(t => t.name === 'search_pages');
  assert.equal(pages._meta.ui.resourceUri, 'ui://fusebase/results.html');
  const viewer = await client.readResource({ uri: pages._meta.ui.resourceUri });
  assert.match(viewer.contents[0].text, /FuseBase results/);
  assert.equal(result.contents[0].mimeType, 'text/html;profile=mcp-app');
}

const starter = JSON.parse(clientConfig).mcpServers.fusebase;
assert.equal(starter.command, process.execPath);
assert.equal(starter.args[0], entry);
const starterClient = new Client({ name: 'starter-smoke', version: '1' });
try {
  await starterClient.connect(new StdioClientTransport({ ...starter, cwd: installed, env, stderr: 'pipe' }));
  assert.equal(starterClient.getNegotiatedProtocolVersion(), '2025-11-25');
  const reads = (await starterClient.listTools()).tools;
  assert.equal(reads.length, 20);
  await verifyGuidance(starterClient, 3);
  assert(reads.every(tool => tool.annotations?.readOnlyHint === true));
  for (const name of ['check_session_health', 'search_pages', 'list_dashboards', 'get_database_rows']) {
    assert(reads.some(tool => tool.name === name), 'Missing starter tool ' + name);
  }
  const status = await starterClient.readResource({ uri: 'fusebase://status' });
  assert.equal(JSON.parse(status.contents[0].text).starter, true);
  assert.equal(JSON.parse(status.contents[0].text).mcp.protocolVersion, '2025-11-25');
} finally { await starterClient.close(); }

if (legacy) await legacy.test(new legacy.Stdio({ command: process.execPath, args: [entry], cwd: installed, env, stderr: 'pipe' }), 36, true);
const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: installed, env, stderr: 'pipe' });
const client = new Client({ name: 'package-smoke', version: '1' }, { versionNegotiation: { mode: 'auto' } });
try {
  await client.connect(transport);
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  const version = (await client.callTool({ name: 'check_version', arguments: {} })).structuredContent;
  assert.equal(version.mcp.protocolVersion, '2026-07-28');
  assert.match(version.mcp.sdk.server, /^2\./);
  assert.match(version.mcp.sdk.client, /^2\./);
  await verifyGuidance(client, 4);
  assert((await client.listTools()).tools.every(t => t.outputSchema?.type === 'object'));
  assert(client.getServerCapabilities().extensions['io.modelcontextprotocol/tasks']);
  assert.equal((await client.listTools()).tools.length, inventory.activeTools);
  const { completion } = await client.complete({
    ref: { type: 'ref/prompt', name: 'summarize-page' },
    argument: { name: 'contentVersion', value: 'mark' },
  });
  assert.deepEqual(completion.values, ['markdown_v3']);
  const { resourceTemplates } = await client.listResourceTemplates();
  assert(resourceTemplates.some(template => template.uriTemplate.endsWith('/pages/{pageId}/markdown-v3')));
  const search = await client.callTool({ name: 'search_tools', arguments: { name: 'get_database_schema' } });
  assert(search.structuredContent.results[0].outputSchema);
  await client.callTool({ name: 'set_tool_tier', arguments: { tier: 'focused', tools: ['get_database_schema'] } });
  assert.equal((await client.listTools()).tools.length, inventory.activeTools + 1);
  await client.callTool({ name: 'set_tool_tier', arguments: { tier: 'all' } });
  assert.equal((await client.listTools()).tools.length, inventory.totalTools);
} finally { await client.close(); }

// Launch the actual packaged bootstrap, including its HTTP policy and shared runtime.
async function verifyHttp(stateless) {
  const child = spawn(process.execPath, [entry, '--transport', 'http', '--port', '0'], {
    cwd: installed, env: { ...env, MCP_AUTH_TOKEN: synthetic, MCP_STATELESS: String(stateless),
      MCP_PUBLIC_URL: 'https://mcp.example.org/mcp', FUSEBASE_MCP_EVENTS: 'true' }, windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  try {
    const base = await new Promise((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out starting the packed server')), 15000);
      timer.unref();
      let text = '';
      child.stderr.setEncoding('utf8').on('data', chunk => {
        text = (text + chunk).slice(-4096);
        const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(text);
        if (match) { clearTimeout(timer); resolveUrl(match[1]); }
      });
      exited.then(([code]) => reject(new Error('Packed server exited with code ' + code)), reject);
    });
    const headers = { Authorization: 'Bearer ' + synthetic };
    const card = await (await fetch(base + '/mcp/server-card', { signal: AbortSignal.timeout(5000) })).json();
    assert.equal(card.version, manifest.version);
    assert.equal(card.remotes[0].url, 'https://mcp.example.org/mcp');
    assert(!JSON.stringify(card).includes(synthetic));
    if (legacy) {
      await legacy.test(new legacy.Http(new URL(base + '/mcp'), { requestInit: { headers } }), stateless ? 32 : 33, !stateless);
      if (!stateless) await legacy.test(new legacy.Sse(new URL(base + '/sse'), {
        requestInit: { headers }, eventSourceInit: { fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers, ...headers } }) },
      }), 33, true);
    }
    const get = (path, auth = false) => fetch(base + path, { headers: auth ? headers : {}, signal: AbortSignal.timeout(5000) });
    assert.equal((await (await get('/health')).json()).version, manifest.version);
    for (const path of ['/ready', '/metrics', '/mcp']) assert.equal((await get(path)).status, 401);
    assert.equal((await get('/ready', true)).status, 200);
    assert.match(await (await get('/metrics', true)).text(), /fusebase_mcp_session_limit/);
    const modern = new Client({ name: 'packed-modern', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    const direct = new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } });
    try {
      await modern.connect(direct);
      assert.equal(modern.getNegotiatedProtocolVersion(), '2026-07-28');
      assert.equal(modern.getServerVersion().name, card.name);
      const extensions = modern.getServerCapabilities().extensions;
      assert(extensions['io.modelcontextprotocol/events']);
      assert.equal(Boolean(extensions['io.modelcontextprotocol/tasks']), !stateless);
      assert.equal(direct.sessionId, undefined);
      const tools = (await modern.listTools()).tools;
      assert.equal(tools.length, 32);
      await verifyGuidance(modern, 3);
      assert(!tools.some(tool => tool.name === 'set_tool_tier'));
      const status = await modern.readResource({ uri: 'fusebase://status' });
      assert.equal(JSON.parse(status.contents[0].text).stateless, true);
      assert.equal(JSON.parse(status.contents[0].text).mcp.protocolVersion, '2026-07-28');
      const progress = [];
      const search = await modern.callTool({ name: 'search_tools', arguments: { name: 'get_page' } }, {
        onprogress: step => progress.push(step.progress),
      });
      assert.equal(search.structuredContent.results[0].name, 'get_page');
      assert.deepEqual(progress, [0, 1]);
    } finally { await modern.close(); }
    if (stateless) return;
    const remote = new Client({ name: 'packed-http', version: '1' }, { versionNegotiation: { mode: 'legacy' } });
    const connection = new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } });
    try {
      await remote.connect(connection);
      assert.equal(remote.getNegotiatedProtocolVersion(), '2025-11-25');
      assert(connection.sessionId);
      const httpTools = (await remote.listTools()).tools;
      assert.equal(httpTools.length, 33);
      assert(!httpTools.some(tool => tool.name === 'refresh_auth'));
      await remote.callTool({ name: 'set_tool_tier', arguments: { tier: 'all' } });
      const all = (await remote.listTools()).tools;
      assert(!all.some(tool => /^(fusebase_token_|fusebase_cli_|fusebase_direct_tool_call$)/.test(tool.name)));
      for (const name of ['create_portal_magic_link', 'invite_portal_client', 'attach_gate_file']) {
        assert(!all.some(tool => tool.name === name), 'Restricted tool exposed over HTTP: ' + name);
      }
      await connection.terminateSession();
    } finally { await remote.close(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  }
}
await verifyHttp(false);
await verifyHttp(true);
if (legacy) {
  console.log('Original SDK 1.32.2 client passed over stdio, Streamable HTTP, stateless HTTP and SSE.');
}
console.log('Packed production install, docs, offline CLI, generated client configuration, App, skills, completions, resource templates, MCP 2026-07-28 and 2025-11-25 stdio, authenticated HTTP, progress, metrics and remote policy passed.');
