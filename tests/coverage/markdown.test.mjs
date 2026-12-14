import { it, vi } from "vitest";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { markdownToSchema, parseInline } from "../../src/markdown-parser.js";
import * as parser from "../../src/markdown-parser.js";
import { prepareGateContent } from "../../src/gate-content.js";
import { addBlocksToDoc } from "../../src/yjs-ws-writer.js";
import { decodeYDocToHtml } from "../../src/yjs-html-decoder.js";
import { htmlToMarkdown } from "../../src/tools/helpers.js";

function editor(markdown) {
  const doc = new Y.Doc();
  try {
    addBlocksToDoc(doc, markdownToSchema(markdown));
    return decodeYDocToHtml(doc);
  } finally {
    doc.destroy();
  }
}
const gate = (md) => prepareGateContent(md).content;
it("uses the first matching reference in document order in the editor and Gate", () => {
  for (const prefix of ["", "> "]) {
    const source =
      "[Open][doc]\n\n![File][doc]\n\n" + prefix + "[DOC]: https://first.invalid\n\n[doc]: https://last.invalid";
    for (const render of [gate, editor]) {
      const html = render(source);
      assert.match(html, /href="https:\/\/first.invalid"/);
      assert.match(html, /src="https:\/\/first.invalid"/);
      assert.doesNotMatch(html, /last\.invalid/);
    }
  }
});
it("keeps real calendar dates distinct from invalid and mixed values and preserves missing cells", () => {
  const source =
    "|Day|Count|Invalid|Price|Flag|Code|\n|---|---|---|---|---|---|\n|2024-02-29|&#32;|2026-02-29|$1.23|[x]|\u0060a\\|b\u0060|\n| |3| |4|false|";
  const [table] = markdownToSchema(source);
  assert.deepEqual(
    table.columns.map((c) => c.type),
    ["date", "number", "text", "text", "checkbox", "text"],
  );
  assert.equal(table.rows[0].cells[0].timestamp, Date.UTC(2024, 1, 29));
  assert.equal(table.rows[0].cells[1], null);
  assert.equal(table.rows[1].cells[0], null);
  assert.equal(table.rows[0].cells[5].children[0].text, "a|b");
  assert.deepEqual(table.rows[1].cells[5].children, []);
  assert.match(gate(source), /<td>2024-02-29<\/td><td> <\/td><td>2026-02-29<\/td>/);
  const output = htmlToMarkdown(editor(source));
  assert(output.includes("2024-02-29 |  | 2026-02-29"));
  assert.match(output, /a\\\|b/);
});
it("preserves note references, definition formatting and non-paragraph note bodies", () => {
  const blocks = markdownToSchema("More[^id] here[^b].\n\n[^id]: Details **here**\n\n[^b]:\n    - Entry");
  assert.deepEqual(blocks[0].children, [{ text: "More[^id] here[^b]." }]);
  assert.deepEqual(blocks[1].children, [{ text: "[^id]: Details " }, { text: "here", bold: true }]);
  assert.deepEqual(blocks[2].children, [{ text: "[^b]: " }]);
  assert.equal(blocks[3].items[0].children[0].text, "Entry");
});
it("retains list continuation paragraphs around nested lists and quotation blocks", () => {
  const source = "- first\n\n  second\n\n  > quote\n\n  after\n  - nested\n\n  tail";
  const blocks = markdownToSchema(source);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["list", "blockquote", "paragraph", "list", "paragraph"],
  );
  assert.deepEqual(blocks[0].items[0].children, [{ text: "first\nsecond" }]);
  assert.equal(blocks[2].indent, 1);
  assert.equal(blocks.at(-1).children[0].text, "tail");
  assert.match(gate(source), /<blockquote>quote<\/blockquote>/);
});
it("handles a container with only list children, or a heading around block content", () => {
  const hint = markdownToSchema("> [!NOTE]\n>\n> - item");
  assert.deepEqual(hint[0], { type: "hint", color: "indigo", children: [] });
  assert.equal(hint[1].type, "list");
  const empty = markdownToSchema("> [!TIP]\n>\n> <i></i>");
  assert.deepEqual(empty, [{ type: "hint", color: "green", children: [] }]);
  const mixed = gate("> **strong**\n>\n> ---\n>\n> # end");
  assert.match(mixed, /<blockquote><strong>strong<\/strong><\/blockquote>\s*<hr>\s*<blockquote>end<\/blockquote>/);
});
it("dedents nested details and retains the next paragraph on the same line", () => {
  const source = "<details open><summary>QA</summary>\n    ### Title\n    Body\n</details> tail";
  const [toggle, after] = markdownToSchema(source);
  assert.equal(toggle.collapsed, false);
  assert.equal(toggle.children[0].type, "heading");
  assert.equal(toggle.children[1].children[0].text, "Body");
  assert.equal(after.children[0].text, "tail");
  assert.match(gate(source), /<details open><summary>QA<\/summary>/);
});
it("preserves paragraph breaks and removes formatting-only edge whitespace", () => {
  assert.deepEqual(parseInline("One\r\n\r\nTwo"), [{ text: "One\nTwo" }]);
  assert.deepEqual(markdownToSchema("<i> </i>**Keep**<i> </i>")[0].children, [{ text: "Keep", bold: true }]);
  assert.deepEqual(parseInline("x  \n==text==  \nmore"), [
    { text: "x\n" },
    { text: "text", highlight: { color: "yellow" } },
    { text: "\nmore" },
  ]);
  const images = gate("![alt & caption](https://example.invalid/icon)\n\n![](https://example.invalid/other)");
  assert.match(images, /alt="alt &amp; caption"/);
  assert.match(images, /other" alt=""/);
});
it("rejects unsupported parser results rather than silently dropping content on Gate", () => {
  const parse = vi.spyOn(parser, "markdownToSchema");
  const table = (cell) => [{ type: "table", columns: [{ text: "example" }], rows: [{ cells: [cell] }] }];
  try {
    parse.mockReturnValueOnce(table(null));
    assert.match(gate("sample"), /<td><\/td>/);
    parse.mockReturnValueOnce(table({ cellType: "number", value: 3 }));
    assert.throws(() => gate("sample"), /literal table text/);
    parse.mockReturnValueOnce([{ type: "file", fileId: "placeholder" }]);
    assert.throws(() => gate("sample"), /Unsupported Markdown block/);
  } finally {
    parse.mockRestore();
  }
});
