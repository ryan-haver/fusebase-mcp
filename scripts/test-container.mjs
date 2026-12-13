import { readFileSync } from "node:fs";
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
const image = process.argv[2] || 'fusebase-mcp:ci';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 120000 }).trim();
const token = randomBytes(24).toString('hex');
async function checkHttp(stateless) {
  const id = docker('run', '-d', '--rm', '-p', '127.0.0.1::3000', '-e', 'MCP_TRANSPORT=http', '-e', 'MCP_HOST=0.0.0.0', '-e', `MCP_AUTH_TOKEN=${token}`, '-e', 'FUSEBASE_NO_DOTENV=1', '-e', `MCP_STATELESS=${stateless}`, image, ...(stateless ? ['--starter'] : []));
  try {
    const port = docker('port', id, '3000/tcp').split(':').at(-1);
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try { if ((await fetch(base + '/health', { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; } } catch { /* container starting */ }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert(ready, 'Container health did not become ready');
    const headers = { Authorization: `Bearer ${token}` };
    for (const path of ['/ready', '/metrics']) {
      assert.equal((await fetch(base + path, { signal: AbortSignal.timeout(5000) })).status, 401);
      assert.equal((await fetch(base + path, { headers, signal: AbortSignal.timeout(5000) })).status, 200);
    }
    const request = (body, session) => fetch(base + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    // Exercise the wire contract independently from the SDK, including required mirrored headers.
    const revision = '2026-07-28';
    async function modern(method, params = {}) {
      const _meta = {
        'io.modelcontextprotocol/clientInfo': {name: 'container-smoke', version: '2'},
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/protocolVersion': revision,
      };
      const response = await fetch(base + '/mcp', {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: {
          ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': revision, 'Mcp-Method': method,
          ...(params.name && { 'Mcp-Name': params.name }), ...(params.uri && { 'Mcp-Name': params.uri }),
        },
        body: JSON.stringify({jsonrpc:'2.0', id:'modern', method, params: {...params, _meta}}),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('mcp-session-id'), null);
      const message = await response.json();
      assert.equal(message.id, 'modern');
      assert.equal(message.result._meta['io.modelcontextprotocol/serverInfo'].name, 'fusebase');
      return message.result;
    }
    const discovery = await modern('server/discover');
    assert(discovery.supportedVersions.includes(revision));
    assert.equal(discovery.capabilities.tools.listChanged, false);
    const modernTools = (await modern('tools/list')).tools;
    assert.equal(modernTools.length, stateless ? 20 : 32);
    assert(!modernTools.some(tool => tool.name === 'set_tool_tier'));
    const current = JSON.parse((await modern('resources/read', {uri: 'fusebase://status'})).contents[0].text);
    assert(current.stateless && current.remote && !current.canChangeTier);
    for (const uri of ['ui://fusebase/tool-explorer.html', 'ui://fusebase/results.html']) {
      const { contents } = await modern('resources/read', { uri });
      assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
      assert.match(contents[0].text, /<script>/);
    }
    const info = await modern('tools/call', {name:'check_version', arguments:{}});
    assert(!info.isError && info.content.length);
    assert.equal(info.structuredContent.mcp.protocolVersion, revision);
    assert.match(info.structuredContent.mcp.sdk.server, /^2\./);
    console.log('Container MCP 2026-07-28 discovery, tools, resources and fixed policy passed.');
    const init = await request({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'container-smoke',version:'1'}}});
    assert(init.ok);
    if (stateless) {
      assert.equal(init.headers.get('mcp-session-id'), null);
      assert.equal((await init.json()).result.serverInfo.name, 'fusebase');
      const initialized = await request({jsonrpc:'2.0',method:'notifications/initialized'});
      assert.equal(initialized.status, 202);
      const listing = await request({jsonrpc:'2.0',id:2,method:'tools/list',params:{}});
      const tools = (await listing.json()).result.tools;
      assert.equal(tools.length, 20);
      assert(tools.every(tool => tool.annotations.readOnlyHint));
      assert(tools.some(tool => tool.name === 'get_database_rows'));
      const status = await request({jsonrpc:'2.0',id:3,method:'resources/read',params:{uri:'fusebase://status'}});
      const config = JSON.parse((await status.json()).result.contents[0].text);
      assert(config.stateless && config.starter && config.profileLocked && !config.canChangeTier);
      console.log('Container stateless HTTP, fixed starter selection and session-free calls passed.');
      return;
    }
    const session = init.headers.get('mcp-session-id'); assert(session);
    await init.text();
    assert((await request({jsonrpc:'2.0',method:'notifications/initialized'}, session)).ok);
    const listing = await request({jsonrpc:'2.0',id:2,method:'tools/list',params:{}}, session);
    assert(listing.ok);
    const tools = await listing.text();
    assert(tools.includes('get_page_content') && tools.includes('search_tools'));
    assert(!tools.includes('"name":"refresh_auth"'));
    const policy = await request({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'search_tools',arguments:{query:'refresh_auth'}}}, session);
    assert(policy.ok);
    assert.match(await policy.text(), /"total"\s*:\s*0/);
    const stats = await fetch(base + '/metrics', { headers, signal: AbortSignal.timeout(5000) });
    assert.match(await stats.text(), /fusebase_mcp_tool_calls_total\{outcome="success"\} 2/);
    assert.equal((await fetch(base + '/mcp', {method:'POST'})).status, 401);
    console.log('Container liveness, readiness, metrics, tool policy and authenticated MCP calls passed. No account credentials or remote mutations.');
  } finally { docker('stop', '-t', '3', id); }
}

await checkHttp(false);
await checkHttp(true);

const probe = readFileSync(new URL('./container-readonly-probe.mjs', import.meta.url),'utf8');
console.log(docker('run','--rm','--read-only','--tmpfs','/runtime:rw,uid=1000,gid=1000','-e','FUSEBASE_DATA_DIR=/runtime','-e','FUSEBASE_NO_DOTENV=1','--entrypoint','node',image,'--input-type=module','-e',probe));
