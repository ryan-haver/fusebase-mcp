// Exercise the adapter's preservation of extension nodes not emitted by today's
// two-phase parser. Real Markdown input is covered separately in tests/unit.
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parseInline, markdownToSchema } from "../../src/markdown-parser.js";

vi.mock("mdast-util-from-markdown", () => ({ fromMarkdown: vi.fn() }));

it("ignores an empty paragraph in a block quote supplied by an extension", () => {
  fromMarkdown
    .mockReturnValueOnce({
      type: "root",
      children: [{ type: "blockquote", children: [{ type: "paragraph", children: [] }] }],
    })
    .mockReturnValueOnce({ type: "root", children: [] });
  assert.deepEqual(markdownToSchema("> "), []);
});

it("accepts an empty neighboring text node from a Markdown extension", () => {
  fromMarkdown.mockReturnValueOnce({
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          { type: "text", value: "" },
          { type: "text", value: "==kept==" },
          { type: "text", value: "" },
        ],
      },
    ],
  });
  assert.equal(parseInline("fixture")[0].text, "kept");
});

it("keeps a details block without source offsets as ordinary text", () => {
  const value = "<details>QA</details>";
  const literal = { type: "text", value };
  fromMarkdown.mockReturnValueOnce({ type: "root", children: [{ type: "html", value }] });
  fromMarkdown.mockReturnValueOnce({ type: "root", children: [{ type: "paragraph", children: [literal] }] });
  assert.deepEqual(markdownToSchema(value), [{ type: "paragraph", children: [{ text: value }] }]);
});

it("keeps literal text, formatting and footnote labels from inline extensions", () => {
  fromMarkdown.mockReturnValueOnce({
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          { type: "strong", children: [{ type: "customSpan", children: [{ type: "customLiteral", value: "text" }] }] },
          { type: "footnoteReference", label: "Note", identifier: "note" },
          { type: "footnoteReference", identifier: "second" },
          { type: "customMarker" },
        ],
      },
    ],
  });
  assert.deepEqual(parseInline("fixture"), [{ text: "text", bold: true }, { text: "[^Note][^second]" }]);
});

it("preserves unknown flow content in order without empty or metadata-only blocks", () => {
  fromMarkdown.mockReturnValueOnce({
    type: "root",
    children: [
      {
        type: "customContainer",
        children: [
          { type: "customLiteral", value: "first" },
          { type: "customLiteral", value: "   " },
          { type: "customMarker", value: 42 },
          { type: "customEmpty" },
        ],
      },
      { type: "customLiteral", value: "last" },
    ],
  });
  assert.deepEqual(
    markdownToSchema("fixture"),
    ["first", "last"].map((text) => ({ type: "paragraph", children: [{ text }] })),
  );
});
