import { build } from 'esbuild';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
const output = join(root, 'dist');

async function compile(directory) {
  // Compile to a sibling of dist so relative source maps continue to resolve after publication.
  const compiler = join(root, 'node_modules/typescript/bin/tsc');
  await run(process.execPath, [compiler, '--outDir', directory, '--noEmitOnError'], { cwd: root, windowsHide: true });
  // Each app runs offline in its own sandbox, using only bundled JavaScript and CSS.
  const base = readFileSync(join(root, 'ui/common.css'), 'utf8');
  for (const [entry, file] of [['catalog', 'tool-explorer'], ['results', 'results']]) {
    const app = await build({
      entryPoints: [join(root, 'ui', entry + '.ts')], format: 'iife', target: 'es2022', platform: 'browser',
      write: false, bundle: true, minify: true, legalComments: 'inline', supported: { 'inline-script': false },
    });
    const template = readFileSync(join(root, 'ui', entry + '.html'), 'utf8');
    if (!template.includes('/* COMMON_CSS */')) throw new Error('Missing app stylesheet in ' + entry);
    const html = template.replace('/* COMMON_CSS */', () => base).replace('/* BUNDLED_APP */', () => app.outputFiles[0].text);
    if (!html.includes(app.outputFiles[0].text) || html.match(/<\/script>/gi)?.length !== 1) throw new Error('Unexpected app bundle in ' + entry);
    writeFileSync(join(directory, file + '.html'), html);
  }
}

function discard(path) {
  if (dirname(path) !== root || realpathSync(path) !== path || lstatSync(path).isSymbolicLink()) {
    throw new Error('Refusing to remove a redirected build directory');
  }
  rmSync(path, { recursive: true, maxRetries: 3 });
}

async function buildServer() {
  const staged = mkdtempSync(join(root, '.fusebase-build-'));
  const previous = staged + '-previous';
  try {
    await compile(staged);
    // mkdtemp uses 0700. Publish with normal read/traverse permissions for the runtime user,
    // respecting a tighter operator umask. A partially built directory stays private.
    if (process.platform !== 'win32') chmodSync(staged, 0o755 & ~process.umask());
    const exists = existsSync(output);
    if (exists) {
      const info = lstatSync(output);
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(output) !== output) {
        throw new Error('Refusing to replace a redirected dist directory');
      }
      renameSync(output, previous);
    }
    try {
      renameSync(staged, output);
    } catch (error) {
      if (exists && !existsSync(output)) renameSync(previous, output);
      throw error;
    }
    if (exists) discard(previous);
  } finally {
    if (existsSync(staged)) discard(staged);
  }
}

function report(error) {
  console.error(error.stdout || error.stderr || error);
}

if (process.argv.includes('--watch')) {
  let running = false;
  let queued = false;
  let timer;
  async function rebuild() {
    if (running) { queued = true; return; }
    running = true;
    do {
      queued = false;
      try {
        await buildServer();
        console.log('Built server and MCP Apps. Restart the local server to load changes.');
      } catch (error) { report(error); }
    } while (queued);
    running = false;
  }
  function changed() {
    clearTimeout(timer);
    timer = setTimeout(rebuild, 180);
  }
  for (const dir of ['src', 'ui']) watch(join(root, dir), { recursive: true }, changed);
  watch(join(root, 'tsconfig.json'), changed);
  await rebuild();
} else {
  try { await buildServer(); }
  catch (error) { report(error); process.exitCode = 1; }
}
