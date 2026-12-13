/* global document, window */
// Exercise synthetic evidence only on loopback. Smoke-test the unmodified built
// bundle independently, including direct routes, downloads, embeddings and a11y.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const spa = resolve('apps/client-portal-dashboard/apps/status-dashboard');
const requireSpa = createRequire(pathToFileURL(resolve(spa, 'package.json')));
const { createServer, preview } = await import(pathToFileURL(requireSpa.resolve('vite')).href);
const data = JSON.parse(readFileSync(resolve(spa, 'src/data/project-status.json'), 'utf8'));
const captures = resolve(process.env.FUSEBASE_TEST_ARTIFACT_DIR || 'scratch', 'dashboard-browser');
mkdirSync(captures, { recursive: true });
const errors = [];
const browser = await chromium.launch({ headless: true });
const host = '127.0.0.1';
const settings = { host, port: 0 };
const origin = server => 'http://' + host + ':' + server.httpServer.address().port;
let count = 0;

async function open(width = 1280, colorScheme = 'light') {
  const page = await browser.newPage({ viewport: { width, height: 880 }, colorScheme });
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
  page.setDefaultTimeout(8000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.hostname === host || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    errors.push('Third-party request to ' + url.origin);
    return route.abort();
  });
  return page;
}

async function responsive(page, description) {
  await page.evaluate(() => document.fonts.ready);
  const widths = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  assert(widths[0] <= widths[1], description + ' horizontally overflows ' + widths.join(' > '));
}

async function accessible(page, description) {
  await page.addScriptTag({ path: requireSpa.resolve('axe-core/axe.min.js') });
  const failures = await page.evaluate(async () => {
    const result = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] } });
    return result.violations.map(v => ({ id: v.id, target: v.nodes[0].target, details: v.nodes[0].failureSummary }));
  });
  assert.deepEqual(failures, [], description + ' accessibility');
}

const button = (page, name) => page.getByRole('button', { name });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const contains = async (page, text) => page.waitForFunction(value => document.body.innerText.includes(value), text);
const capture = (page, name) => page.screenshot({ path: resolve(captures, name + '.png') });

async function download(page, label) {
  const pending = page.waitForEvent('download');
  await button(page, label).click();
  const file = await pending;
  return JSON.parse(readFileSync(await file.path(), 'utf8'));
}

async function evidenceScenarios() {
  const dev = await createServer({ root: spa, server: settings });
  try {
    await dev.listen();
    const scenarios = [
      ['current', 'Checks passed'], ['working-tree', 'Local changes'], ['stale', 'Earlier build'],
      ['incomplete', 'Run incomplete'], ['missing', 'No results'], ['failed', 'Checks failed'],
      ['offline-only', 'Checks passed'], ['stale-cleanup', 'Earlier build'], ['failed-sweep', 'Checks failed'],
      ['no-assertions', 'Checks passed'],
    ];
    for (const [id, label] of scenarios) {
      const state = ['failed', 'failed-sweep', 'offline-only', 'no-assertions'].includes(id) ? 'current' : id === 'stale-cleanup' ? 'stale' : id;
      const stage = {
        name: 'Unit tests', status: id === 'failed' ? 'failed' : 'passed', kind: 'offline', duration: 1.3, passed: id === 'failed' ? 1 : 2,
        total: 2, skipped: 1, gaps: 0, called: [], excluded: [], tools: null, finishedAt: data.updated,
      };
      const sweep = {
        ...stage, kind: 'live', name: 'Leftover sweep', status: id === 'failed-sweep' ? 'failed' : 'passed',
        total: null, passed: null, called: ['get_page'], excluded: ['refresh_auth', 'download_folder_file', 'get_page', 'get_group_access'], tools: 1, skipped: 4,
      };
      const checks = id === 'missing' ? [] : id === 'offline-only' ? [stage] : id === 'no-assertions' ? [sweep] : [stage, sweep];
      if (id === 'incomplete') checks[1].status = 'not-run';
      const evidence = {
        ...data.evidence, status: state, checks, runId: 'browser-fixture', finishedAt: data.updated,
        startedAt: data.updated, source: { ...data.evidence.source, dirty: state === 'working-tree' },
      };
      const page = await open();
      await page.route('**/src/data/project-status.json*', route => route.fulfill({
        contentType: 'text/javascript', body: 'export default ' + JSON.stringify({ ...data, evidence }) + ';',
      }));
      await page.goto(origin(dev));
      assert.equal(await page.getByTestId('validation-status').innerText(), label, id);
      assert.match(await page.getByTestId('cloud-status').innerText(), /Cloud health unverified/);
      const rate = state !== 'current' || id === 'no-assertions' ? '—' : id === 'failed' ? '50%' : '100%';
      assert.equal(await page.getByTestId('assertion-rate').innerText(), rate, id);
      await contains(page, state === 'current' && !['offline-only', 'failed-sweep'].includes(id) ? 'Sandbox cleanup passed' : 'Cleanup not verified');
      await page.getByRole('link', { name: 'View results' }).click();
      await page.getByRole('heading', { name: 'Validation', level: 1 }).waitFor();
      assert.equal(await page.getByTestId('assertion-rate').innerText(), rate, id);
      if (id.startsWith('failed')) assert.equal(await page.locator('.stage .badge.danger').count(), 1);
      if (id === 'incomplete') await contains(page, 'Not run');
      if (id === 'offline-only') await contains(page, 'Offline only');
      const skipped = page.getByTestId('skipped-tools');
      assert.equal(await skipped.count(), Number(state === 'current' && id !== 'offline-only'), id + ' skipped tools');
      const report = page.getByRole('link', { name: 'Focused live checks and limits' });
      assert((await report.getAttribute('href')).endsWith('/' + evidence.source.commit + '/docs/LIVE-VALIDATION.md'));
      if (id === 'current') {
        assert.equal(await skipped.locator('details').count(), 3);
        assert.equal(await skipped.locator('.chips a').count(), 3);
        assert.equal(await skipped.locator('code', { hasText: 'get_page' }).count(), 0);
        await skipped.getByText('Standalone files (1)').click();
        await contains(page, 'SHA-256 digest');
        const file = skipped.getByRole('link', { name: 'download_folder_file' });
        assert.equal(await file.getAttribute('href'), '/tools?tool=download_folder_file');
        await page.setViewportSize({ width: 345, height: 850 });
        await responsive(page, 'expanded skipped files');
        await accessible(page, 'expanded skipped files');
        await page.setViewportSize({ width: 1280, height: 880 });
        await button(page, /Sandbox 1/).click();
        assert.equal(await page.locator('.stage').count(), 1);
        await page.locator('.stage > summary').click();
        await contains(page, 'refresh_auth');
        assert.deepEqual((await download(page, 'Export results')).checks, checks);
        await page.getByRole('link', { name: '1 called' }).click();
        await heading(page, '1 of ' + data.tools.length + ' tools').waitFor();
      }
      await page.setViewportSize({ width: 375, height: 812 });
      await responsive(page, id);
      await capture(page, 'fixture-' + id);
      await page.close();
      count++;
    }
  } finally { await dev.close(); }
}

async function production(url) {
  const page = await open();
  const response = await page.goto(url);
  assert(response.ok());
  await heading(page, 'Project overview').waitFor();
  const app = page.getByTestId('dashboard');
  assert.equal(await app.getAttribute('data-source-hash'), data.evidence.source.sourceHash);
  assert.equal(await app.getAttribute('data-run-id'), data.evidence.runId);
  assert.equal(await app.getAttribute('data-commit'), data.evidence.source.commit);
  assert.equal(await page.getByTestId('validation-status').innerText() === 'Checks passed',
    data.evidence.status === 'current' && data.evidence.checks.every(c => c.status === 'passed'));
  const responseManifest = await page.request.get(new URL('/release.json', url).href);
  assert.equal(responseManifest.status(), 200);
  const published = await responseManifest.json();
  const identity = {
    commit: data.evidence.source.commit, sourceHash: data.evidence.source.sourceHash, evidenceRunId: data.evidence.runId,
  };
  if (process.env.FUSEBASE_DASHBOARD_RELEASE) {
    const manifest = JSON.parse(process.env.FUSEBASE_DASHBOARD_RELEASE);
    assert.equal(typeof manifest.buildId, 'string');
    assert.deepEqual(manifest, { ...identity, buildId: manifest.buildId, updated: data.updated });
    assert.deepEqual(published, { ...identity, buildId: manifest.buildId });
    assert.equal(await page.getByTestId('validation-status').innerText(), 'Checks passed');
  } else {
    assert.deepEqual(published, { ...identity, preview: true, buildId: null });
  }
  await contains(page, 'v' + data.version);
  await contains(page, data.protocol.modernProtocol);
  await contains(page, 'SDK ' + data.protocol.sdk.server);
  await button(page, /Show all .*categories/).click();
  assert.equal(await page.locator('.bar-row').count(), new Set(data.tools.map(t => t.category)).size);
  await page.getByRole('link', { name: /Databases and views/ }).click();
  const total = data.tools.length;
  const results = n => heading(page, n + ' of ' + total + ' tools').waitFor();
  await results(data.tools.filter(t => t.category === 'Databases and views').length);
  await button(page, 'Clear filters').click();
  await results(total);
  await button(page, 'Next').click();
  await contains(page, 'Page 2 of');
  await button(page, 'Previous').click();
  await page.getByRole('combobox', { name: 'All profiles' }).selectOption('starter');
  await results(data.profiles.starter.length);
  await page.getByRole('combobox', { name: 'All tiers' }).selectOption('core');
  await page.getByRole('combobox', { name: 'All connections' }).selectOption('gate');
  const expected = data.tools.filter(t => data.profiles.starter.includes(t.name) && t.tier === 'core' && t.connections.includes('gate'));
  await results(expected.length);
  const exported = await download(page, 'Export JSON');
  assert.deepEqual(exported.map(t => t.name).sort(), expected.map(t => t.name).sort());
  await page.reload();
  await results(expected.length);
  await page.getByRole('searchbox').fill('no_such_registered_tool');
  await heading(page, 'No matching tools').waitFor();
  await button(page, 'Reset search').click();
  await page.getByRole('searchbox').fill('get_page_content');
  const row = button(page, /^get_page_content/).first();
  await row.click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  await contains(page, 'Required output fields');
  assert.equal(new URL(page.url()).searchParams.get('tool'), 'get_page_content');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.textContent.includes('get_page_content'));
  await page.keyboard.press('Control+k');
  await page.getByRole('textbox', { name: 'Search project' }).waitFor();
  await page.keyboard.type('list_dashboards');
  await page.keyboard.press('Enter');
  await dialog.getByText('list_dashboards', { exact: true }).waitFor();
  await page.reload();
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await button(page, 'Use dark theme').click();
  await page.reload();
  await button(page, 'Use light theme').waitFor();
  await page.getByRole('link', { name: 'Quick setup', exact: true }).first().click();
  await button(page, 'Codex').click();
  await contains(page, '--client-config codex');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await button(page, 'Copy client command').click();
  assert.equal(await page.evaluate(() => window.navigator.clipboard.readText()), 'node dist/index.js --client-config codex');
  await page.setViewportSize({ width: 390, height: 844 });
  await button(page, 'Open menu').click();
  await dialog.getByRole('link', { name: 'Release history' }).click();
  await heading(page, 'Release history').waitFor();
  await page.getByRole('link', { name: 'Filter catalog' }).click();
  await results(data.tools.filter(t => !data.history.baseline.includes(t.name)).length);
  await page.close();
  count++;
}

async function layouts(url) {
  const routes = ['', 'tools', 'validation', 'capabilities', 'setup', 'releases', 'tools?tool=get_page_content',
    ...['prompts', 'resources', 'templates', 'skills', 'apps'].map(k => 'capabilities?view=' + k)];
  for (const [width, theme] of [[1410, 'light'], [375, 'dark']]) {
    const page = await open(width, theme);
    for (const [i, route] of routes.entries()) {
      await page.goto(new URL(route, url).href);
      await page.getByTestId('dashboard').waitFor();
      if (route.includes('tool=')) await page.getByRole('dialog').waitFor();
      if (route.includes('view=')) assert(await page.locator('.resources section').count() > 0);
      await responsive(page, theme + ': ' + route);
      await accessible(page, theme + ': ' + route);
      if (i < 7) await capture(page, theme + '-' + i);
      count++;
    }
    await page.close();
  }
  const embedded = await open();
  await embedded.setContent('<iframe width="850" height="730" src="' + url + '"></iframe>');
  const frame = embedded.frameLocator('iframe');
  await frame.getByTestId('dashboard').waitFor();
  assert.equal(await frame.getByRole('button', { name: /Use .* theme/ }).count(), 0);
  for (const dark of [true, false]) {
    const actual = await frame.locator('html').evaluate((element, dark) => {
      element.classList.toggle('dark', dark);
      element.style.setProperty('--background', dark ? '#324054' : '#f0faf7');
      return element.ownerDocument.defaultView.getComputedStyle(element.ownerDocument.body).backgroundColor;
    }, dark);
    assert.equal(actual, dark ? 'rgb(50, 64, 84)' : 'rgb(240, 250, 247)');
  }
  await embedded.close();
  count++;
}

try {
  await evidenceScenarios();
  const server = await preview({ root: spa, preview: settings });
  try {
    await production(origin(server));
    await layouts(origin(server));
  } finally { await new Promise(done => server.httpServer.close(done)); }
  assert.deepEqual(errors, []);
  console.log('Dashboard browser checks: ' + count + '/' + count + ' passed. Evidence, downloads, navigation, a11y, themes, embeds and production bundle.');
} finally { await browser.close(); }
