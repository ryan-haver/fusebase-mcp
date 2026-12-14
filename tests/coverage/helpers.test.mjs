import { it } from "vitest";
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registeredTools } from "../../src/tools/registry.js";
import { htmlToMarkdown, addTableRules } from "../../src/tools/helpers.js";
import { guessMime, namedResult } from "../../src/tools/helpers.js";
import { McpServer } from "@modelcontextprotocol/server";
import { registerCoreTools } from "../../src/tools/core-tools.js";

it("handles captions, embedded frames and a partial table during conversion", () => {
  const md = htmlToMarkdown(
    '<table><caption>Sample</caption><tr><td>Value</td></tr></table><iframe src="https://example.invalid/frame">Frame</iframe><iframe>Unavailable</iframe>',
  );
  assert.match(md, /\*Sample\*/);
  assert.match(md, /\[Embedded frame\]\(https:\/\/example\.invalid\/frame\)/);
  assert.equal(md.split("Sample").length, 2);
  const rules = {};
  addTableRules({
    addRule(name, rule) {
      rules[name] = rule;
    },
  });
  const row = { nodeName: "TR", children: [{ nodeName: "OTHER" }, { nodeName: "TD", getAttribute: () => null }] };
  assert.equal(rules.table.replacement("", { children: [row] }).trim(), "|  |\n| --- |");
});

it("checks additional formatting for empty input, table variants and images", () => {
  assert.equal(registeredTools({}).size, 0);
  assert.equal(guessMime("archive."), "application/octet-stream");
  assert.equal(guessMime("unknown.bin"), "application/octet-stream");
  assert.deepEqual(namedResult(undefined, "info").structuredContent, { info: null });
  assert.equal(htmlToMarkdown(""), "");
  for (const tag of ["s", "u", "mark", "figcaption"]) {
    assert.equal(htmlToMarkdown("<" + tag + "><iframe>Unavailable</iframe></" + tag + ">"), "");
  }
  assert.match(htmlToMarkdown("<p>_hello_</p>"), /\\_hello\\_/);
  const md = htmlToMarkdown(
    "<p>x_</p><details open><p>Text</p></details><details><summary><h2>Section</h2></summary></details><details><p>Other</p></details>",
  );
  assert(md.includes("## Section") && md.includes("<details open>") && md.includes("Details"));
  const img = htmlToMarkdown(
    '<figure><img src="/image" alt="description"></figure><figure><img></figure><figure><img alt="z" src="/a"></figure>',
  );
  assert(img.includes("![description](/image)"));
  assert(img.includes("![]()"));
  const snippet = htmlToMarkdown('<aside class="hint"><p>First</p><p>Last</p></aside>');
  assert.match(snippet, /> First\n>\n> Last/);
  const table =
    "<table><thead><tr></tr><tr><th>A</th><th>B</th></tr></thead>" +
    '<tbody><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c</td></tr></tbody>' +
    '<tfoot><tr><td colspan="2">foot</td></tr></tfoot></table>';
  assert.equal(htmlToMarkdown(table), "| A | B |\n| --- | --- |\n| a | b |\n|  | c |\n| foot |  |");
});

it("rejects a missing query when an embedding application registers core tools without form input middleware", async () => {
  const raw = new McpServer({ name: "offline", version: "1" });
  let calls = 0;
  registerCoreTools(
    raw,
    () => {
      calls++;
      throw Error("no upstream");
    },
    { getCatalog: () => ({ remote: false, filtered: false }) },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const connection = serveStdio(() => raw, { transport: b });
  const sdk = new Client({ name: "standalone", version: "1" });
  await sdk.connect(a);
  try {
    const r = await sdk.callTool({ name: "search_pages", arguments: { workspaceId: "w" } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Provide a search query/);
    assert.equal(calls, 0);
  } finally {
    await sdk.close();
    await connection.close();
  }
});
