/** Run the official protocol checks that accept a real product catalog. No fixture-only tools. */
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { startHttpServer } from '../dist/http-server.js';
import { createFusebaseServer, SERVER_VERSION } from '../dist/server.js';

const suite = '0.2.0-alpha.12'; // The stable test CLI predates the 2026 protocol.
const root = resolve(process.env.FUSEBASE_TEST_ARTIFACT_DIR || join(import.meta.dirname, '..', 'scratch'));
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, 'conformance-'));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm run test:conformance');
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'protocol-compatibility', private: true }));
// Isolate the conformance CLI and its SDK 1.x dependency from the shipped code.
execFileSync(process.execPath, [npm, 'install', '--ignore-scripts', '--omit=dev', '--no-bin-links',
  '--no-fund', '--no-audit', '@modelcontextprotocol/conformance@' + suite],
{ cwd: dir, timeout: 180000, windowsHide: true, stdio: 'inherit' });
const cli = join(dir, 'node_modules', '@modelcontextprotocol', 'conformance');
assert.equal(JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8')).version, suite);

const common = ['tools-list', 'resources-list', 'prompts-list'];
const sessions = [
  ['2026-07-28', [...common, 'caching', 'sep-2164-resource-not-found', 'http-header-validation', 'server-sse-multiple-streams']],
  ['2025-11-25', ['server-initialize', ...common, 'server-session-lifecycle', 'server-sse-multiple-streams']],
  ['2025-06-18', ['server-initialize', ...common, 'server-session-lifecycle']],
  ['2025-03-26', ['server-session-lifecycle']],
];
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|NO_COLOR)$/i.test(name)));
const handle = await startHttpServer({
  host: '127.0.0.1', port: 0, allowedHosts: ['127.0.0.1'], allowedOrigins: [], maxSessions: 32,
}, era => createFusebaseServer({
  remote: true, stateless: era === 'modern', allTools: true, events: era === 'modern',
  taskAfterMs: era === 'modern' ? 2000 : 0,
  buildClient() { throw new Error('Conformance checks have no upstream connection.'); },
}).server, { version: SERVER_VERSION });

// The two transport-only scenarios do not emit the runner's wire-schema-valid check.
const transportChecks = new Map([
  ['server-session-lifecycle', ['server-session-initialized-accepted', 'server-session-delete-accepted', 'server-session-terminated-returns-404']],
  ['server-sse-multiple-streams', ['server-accepts-multiple-post-streams', 'server-sse-streams-functional']],
]);
let total = 0;
try {
  for (const [spec, scenarios] of sessions) {
    for (const name of scenarios) {
      const output = join(dir, spec + '-' + name);
      const { stdout } = await promisify(execFile)(process.execPath, [
        join(cli, 'dist', 'index.js'), 'server', '--url', 'http://127.0.0.1:' + handle.port + '/mcp',
        '--spec-version', spec, '--scenario', name, '--timeout', '15000', '--output-dir', output,
      ], { cwd: dir, env, windowsHide: true, timeout: 30000 });
      const reports = readdirSync(output, { recursive: true, withFileTypes: true }).filter(f => f.name === 'checks.json');
      assert.equal(reports.length, 1, stdout);
      const checks = JSON.parse(readFileSync(join(reports[0].parentPath, reports[0].name), 'utf8'));
      const required = transportChecks.get(name) ?? ['wire-schema-valid'];
      for (const id of required) assert(checks.some(check => check.id === id), stdout);
      let passed = 0;
      for (const check of checks) {
        // For 2026 the runner reports JSON replies as informational. Both JSON and SSE are valid.
        if (name === 'server-sse-multiple-streams' && spec === '2026-07-28' &&
          check.id === 'server-sse-streams-functional' && check.status === 'INFO' &&
          check.description === 'Server returned JSON responses (SSE streams optional)') {
          console.log(spec, check.description);
          continue;
        }
        assert.equal(check.status, 'SUCCESS', stdout);
        passed++;
      }
      console.log(spec, name, passed, 'checks passed.');
      total += passed;
    }
  }
  console.log('Passed', total, 'checks from the MCP conformance CLI', suite);
} finally {
  await handle.close();
}
