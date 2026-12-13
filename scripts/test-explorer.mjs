// Exercise two MCP Apps in sandboxed, offline iframes through the built server.
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createFusebaseServer } from "../dist/server.js";

const columns = [
  { key: "n", name: "Project", type: "string" }, { key: "a", name: "Points", type: "number" },
  { key: "b", name: "Points", type: "number" }, { key: "archived", name: "Archived", type: "checkbox" },
];
const rows = Array.from({ length: 10 }, (_, i) => ({
  rowUuid: "record-" + (i + 1), cells: { n: ["Cedar", "Elk", "Beech", "Birch", "Elm", "Oak", "Alder", "Maple", "Pine", "Fir"][i],
    a: [13, -1, 9, 2, 4, 0, 5, 3, 1, 8][i], b: 10 - i, archived: i === 2 },
}));
const pages = [
  { id: "page-1", title: "Team brief", contentVersion: "markdown_v3", snippet: "Ownership and scope for the spring launch" },
  { id: "page-2", title: "Operations", snippet: "Project risks and dependencies" },
  { id: "page-3", title: "<b>Reminder</b>", snippet: "Review the launch notes" },
];
// These are the only upstream operations available. Each fixture passes the real output validation.
const source = {
  searchPages: async () => ({ match: "text", pages, limitReached: true }),
  listPages: async () => ({ total: 21, items: pages.map(p => ({ globalId: p.id, title: p.title })) }),
  getRecentPages: async () => ({ count: 0, notes: [] }),
  listDashboards: async () => ({ page: 1, limit: 25, total: 1, nextPage: null,
    dashboards: [{ dashboardId: "table-1", name: "Projects", views: [{ id: "view-1", name: "Active" }] }] }),
  getViewSchema: async () => ({ columns, schemaHash: "a".repeat(64) }),
  getDatabaseRows: async () => ({ rows, columns, columnKeys: columns.map(c => c.key),
    meta: { page: 1, limit: 10, total: 19, total_pages: 2 }, nextPage: 2 }),
};
const { server } = createFusebaseServer({ allTools: true, buildClient: () => source });
const client = new Client({ name: "explorer-test", version: "1" }, { versionNegotiation: { mode: "auto" } });
const [local, remote] = InMemoryTransport.createLinkedPair();
const connection = serveStdio(() => server, { transport: remote });
const browser = await chromium.launch({ headless: true });
const calls = [];

async function lookup(args) {
  const result = await client.callTool({ name: "search_tools", arguments: args });
  assert(!result.isError);
  return result;
}

async function host(html, first, width, theme, canSearch) {
  const page = await browser.newPage({ viewport: { width, height: 780 }, offline: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => errors.push(request.url()));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.exposeFunction("lookup", async ({ name, arguments: args }) => {
    calls.push(name);
    assert.equal(name, "search_tools");
    return lookup(args);
  });
  await page.setContent('<body style="margin:0"><iframe sandbox="allow-scripts" style="width:100%;height:100vh;border:none"></iframe></body>');
  await page.evaluate(({ html, first, theme, canSearch }) => {
    const host = globalThis;
    const frame = host.document.querySelector("iframe");
    const send = host.send = message => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
    host.addEventListener("message", async event => {
      if (event.source !== frame.contentWindow) return;
      const { id, method, params } = event.data;
      if (method === "ui/initialize") send({ id, result: {
        protocolVersion: params.protocolVersion, hostInfo: { name: "offline-test", version: "1" },
        hostCapabilities: canSearch ? { serverTools: {} } : {}, hostContext: { theme },
      } });
      if (method === "ui/notifications/initialized") {
        send({ method: "ui/notifications/tool-input", params: { arguments: {} } });
        send({ method: "ui/notifications/tool-result", params: first });
      }
      if (method === "tools/call") send({ id, result: await host.lookup(params) });
    });
    frame.srcdoc = html;
  }, { html, first, theme, canSearch });
  const frame = page.frameLocator("iframe");
  const sendResult = result => page.evaluate(params => globalThis.send({ method: "ui/notifications/tool-result", params }), result);
  const finish = async () => {
    assert.deepEqual(errors, []);
    await page.close();
  };
  const fits = async () => assert(await frame.locator("html").evaluate(el => el.scrollWidth <= el.clientWidth));
  const screenshot = async name => {
    if (process.env.FUSEBASE_TEST_ARTIFACT_DIR) {
      await frame.locator("main").screenshot({ path: join(process.env.FUSEBASE_TEST_ARTIFACT_DIR, name + "-" + width + ".png") });
    }
  };
  return { frame, sendResult, fits, screenshot, finish };
}

async function testExplorer(tools) {
  const explorer = tools.find(tool => tool.name === "search_tools");
  const uri = explorer._meta.ui.resourceUri;
  assert.equal(uri, "ui://fusebase/tool-explorer.html");
  const { contents } = await client.readResource({ uri });
  const first = await lookup({});
  for (const [width, theme, canSearch] of [[820, "light", true], [345, "dark", true], [300, "light", false]]) {
    const { frame, fits, screenshot, finish } = await host(contents[0].text, first, width, theme, canSearch);
    await frame.locator("details").first().waitFor();
    assert.equal(await frame.locator("details").count(), 8);
    assert.equal(await frame.locator("html").getAttribute("data-theme"), theme);
    await fits();
    assert.equal(await frame.locator("#filters").isVisible(), canSearch);
    if (canSearch) {
      await frame.locator("#next").click();
      await frame.locator("#count").filter({ hasText: "9–16" }).waitFor();
      await frame.locator("#back").click();
      await frame.locator("#count").filter({ hasText: "1–8" }).waitFor();
      await frame.locator("#query").fill("page content");
      await frame.locator("#effect").selectOption("true");
      await frame.locator("details").filter({ hasText: "get_page_content" }).first().waitFor();
      await frame.locator("#route").selectOption("gate");
      await frame.locator("#tools[aria-busy]").waitFor({ state: "detached" });
      assert.equal(await frame.locator(".write").count(), 0);
      const row = frame.locator("details").filter({ hasText: "get_page_content" }).first();
      await row.locator("summary").click();
      await row.locator("button").click();
      await row.locator(".parameter").first().waitFor();
      await row.getByText("Input schema", { exact: true }).click();
      await row.locator("pre").first().waitFor();
      assert.match(await row.innerText(), /workspaceId/);
      await fits();
      await screenshot("explorer");
      await frame.locator("#query").fill("no-such-xyztool999");
      await frame.locator("#query").press("Enter");
      await frame.getByText("No matching tools").waitFor();
      assert.equal(await frame.locator("details").count(), 0);
    }
    await finish();
    console.log(`Explorer passed at ${width}px, ${theme}, ${canSearch ? "interactive" : "display only"}`);
  }
  assert(calls.length >= 10 && calls.every(name => name === "search_tools"));
}

async function testResults(tools) {
  const uri = "ui://fusebase/results.html";
  const html = (await client.readResource({ uri })).contents[0].text;
  const numCalls = calls.length;
  const workspace = { workspaceId: "ws" };
  const table = { dashboardId: "table-1", viewId: "view-1" };
  async function read(name, args) {
    const tool = tools.find(t => t.name === name);
    assert.equal(tool._meta.ui.resourceUri, uri);
    assert.deepEqual(tool._meta.ui.visibility, ["model"]);
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError && result.structuredContent, name);
    assert.equal(result.content[0].type, "text");
    return result;
  }
  const results = await read("search_pages", { ...workspace, query: "spring" });
  for (const [width, theme] of [[820, "light"], [320, "dark"]]) {
    const { frame, sendResult, fits, screenshot, finish } = await host(html, results, width, theme, true);
    const query = frame.locator("#query");
    const status = frame.locator("#count");
    await frame.getByText("Page matches").waitFor();
    assert.equal(await frame.locator("html").getAttribute("data-theme"), theme);
    assert.equal(await frame.locator("details").count(), 3);
    assert.equal(await frame.locator("details b").count(), 0);
    await frame.getByText("<b>Reminder</b>").waitFor();
    await query.fill("Ownership");
    assert.equal(await frame.locator("details").count(), 1);
    await frame.locator("summary").click();
    await frame.locator("details pre").filter({ hasText: "page-1" }).waitFor();
    await fits();
    await screenshot("matches");
    await sendResult(await read("list_pages", workspace));
    await frame.getByText("Next request · offset 3").waitFor();
    assert.equal(await query.inputValue(), "");
    await sendResult(await read("get_recent_pages", workspace));
    await status.filter({ hasText: "No results returned" }).waitFor();
    await sendResult(await read("list_dashboards", {}));
    await frame.getByText("Projects").click();
    await frame.locator("details pre").filter({ hasText: "view-1" }).waitFor();
    await sendResult(await read("get_database_schema", table));
    await frame.getByText("Database columns").waitFor();
    assert.equal(await frame.locator("details").count(), 4);
    await sendResult(await read("get_database_rows", table));
    await frame.getByText("Next request · page 2").waitFor();
    await frame.locator("#next").click();
    await status.filter({ hasText: "9–10 of 10 loaded" }).waitFor();
    const header = frame.locator("th").filter({ hasText: "Points" }).first();
    await header.locator("button").click();
    const row = frame.locator("tbody tr").first();
    assert.equal(await row.locator("td").nth(2).textContent(), "-1");
    assert.equal(await header.getAttribute("aria-sort"), "ascending");
    await header.locator("button").click();
    assert.equal(await row.locator("td").nth(2).textContent(), "13");
    await fits();
    await screenshot("rows");
    await query.fill("oak");
    assert.equal(await frame.locator("tbody tr").count(), 1);
    await row.locator("button").click();
    await frame.locator("section pre").filter({ hasText: "record-6" }).waitFor();
    await frame.locator("#close").click();
    await query.fill("zzzz-no-results");
    await status.filter({ hasText: "No matching results" }).waitFor();
    await sendResult({ content: [], structuredContent: { rows: [null], columnKeys: [] } });
    await status.filter({ hasText: "Preview unavailable" }).waitFor();
    assert.equal(await frame.locator("tbody tr").count(), 0);
    await fits();
    await finish();
    console.log("Verified all six workspace views at " + width + "px, " + theme);
  }
  assert.equal(calls.length, numCalls);
}

try {
  await client.connect(local);
  const { tools } = await client.listTools();
  await testExplorer(tools);
  await testResults(tools);
} finally {
  await browser.close();
  await client.close();
  await connection.close();
}
