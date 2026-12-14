import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { validateBlocks } from "../../src/content-validation.js";
import { decodeYDocToHtml, decodeYjsToHtml, assertReplaceableTables } from "../../src/yjs-html-decoder.js";
import { addBlocksToDoc } from "../../src/yjs-ws-writer.js";
import { htmlToMarkdown } from "../../src/tools/helpers.js";
import type { ContentBlock, TableCell, TableColumn } from "../../src/content-schema.js";

const label = (text: string) => [{ text }];
const src = "https://example.invalid/demo";
const epoch = Date.UTC(2026, 0, 15);

function roundTrip(blocks: ContentBlock[]) {
  const doc = new Y.Doc();
  try {
    doc.transact(() => addBlocksToDoc(doc, validateBlocks(blocks)));
    const map = doc.getMap<Y.Map<unknown>>("blocks");
    const root = doc.getArray<string>("rootChildren").toArray();
    expect(root.length).toBe(blocks.length);
    for (const [id, block] of map) {
      expect(block.get("id")).toBe(id);
      expect(block.get("type")).toBeTypeOf("string");
    }
    const html = decodeYDocToHtml(doc);
    expect(decodeYjsToHtml(Y.encodeStateAsUpdate(doc))).toBe(html);
    expect(decodeYjsToHtml(Y.encodeStateAsUpdateV2(doc))).toBe(html);
    assertReplaceableTables(doc);
    return { html, markdown: htmlToMarkdown(html), nodes: root.map((id) => map.get(id)!.toJSON()) };
  } finally {
    doc.destroy();
  }
}

describe("structured editor round trips", () => {
  it("renders zeros, UTC time and a page mention in a table with no display overrides", () => {
    const { html, markdown } = roundTrip([
      {
        type: "table",
        columns: [
          { text: "", type: "rating", format: {} },
          { text: "Complete", type: "progress" },
          { text: "At", type: "date" },
          { text: "Related", type: "mention" },
        ],
        rows: [
          {
            cells: [
              { cellType: "rating", rating: 0 },
              { cellType: "progress", progress: 0 },
              { cellType: "date", timestamp: epoch + 3723000 },
              { cellType: "mention", mention: { mentionType: "page", name: "Details", objectId: "p" } },
            ],
          },
        ],
      },
    ]);
    expect(html).toContain("<td>0/5</td><td>0%</td>");
    expect(html).toContain("2026-01-15T01:02:03.000Z");
    expect(markdown).toContain("Details");
  });

  it("preserves column positions across horizontal, vertical and rectangular merges", () => {
    const text = (value: string): TableCell => ({ cellType: "text", children: label(value) });
    const { html, markdown } = roundTrip([
      {
        type: "table",
        columns: ["A", "B", "C"].map((value) => ({ text: value, type: "text" })),
        rows: [
          { cells: [{ ...text("Area"), colspan: 2, rowspan: 2 }, null, text("First")] },
          { cells: [null, null, text("Second")] },
          { cells: [text("Third"), { ...text("Right"), rowspan: 2 }, null] },
          { cells: [text("Fourth"), null, text("End")] },
          { cells: [{ ...text("All"), colspan: 3, rowspan: 2 }, null, null] },
          { cells: [null, null, null] },
        ],
      },
    ]);
    expect(html).toContain('<td colspan="2" rowspan="2">Area</td><td>First</td>');
    expect(html).toContain("<tr><td>Second</td></tr>");
    expect(markdown.split("\n")).toEqual([
      "| A | B | C |",
      "| --- | --- | --- |",
      "| Area |  | First |",
      "|  |  | Second |",
      "| Third | Right |  |",
      "| Fourth |  | End |",
      "| All |  |  |",
      "|  |  |  |",
    ]);
  });

  it("rejects invalid or overlapping spans before adding any content", () => {
    const text = { cellType: "text", children: label("Keep") } as const;
    const columns: TableColumn[] = ["A", "B"].map((value) => ({ text: value, type: "text" }));
    for (const rows of [
      [{ cells: [{ ...text, colspan: 0 }] }],
      [{ cells: [{ ...text, rowspan: 1.5 }] }],
      [{ cells: [{ ...text, colspan: 3 }, null] }],
      [{ cells: [{ ...text, rowspan: 2 }] }],
      [{ cells: [{ ...text, colspan: 2 }] }],
      [{ cells: [{ ...text, colspan: 2 }, text] }],
      [{ cells: [null, { ...text, rowspan: 2 }] }, { cells: [{ ...text, colspan: 2 }, null] }],
    ]) {
      const blocks: ContentBlock[] = [
        { type: "paragraph", children: label("No partial changes") },
        { type: "table", columns, rows },
      ];
      const doc = new Y.Doc();
      try {
        addBlocksToDoc(doc, [{ type: "paragraph", children: label("Existing") }]);
        const before = Y.encodeStateAsUpdate(doc);
        expect(() => validateBlocks(blocks)).toThrow(/spans|merge/);
        expect(() => addBlocksToDoc(doc, blocks)).toThrow(/spans|merge/);
        expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      } finally {
        doc.destroy();
      }
    }
  });

  it("retains formatted headings, inline values, nested blocks and following plain text", () => {
    const { html, markdown } = roundTrip([
      { type: "heading", level: 1, align: "right", color: "blue", indent: 1, children: label("Heading") },
      {
        type: "paragraph",
        children: [
          {
            text: "Rich",
            bold: true,
            italic: true,
            underline: true,
            strikethrough: true,
            code: true,
            link: src,
            highlight: { color: "red" },
          },
          { text: " plain " },
          { embed: { mention: { type: "note", object_id: "n", name: "QA note" } } },
          { embed: { date: { value: epoch, name: "Next review" } } },
          { embed: { progress: 37 } },
          { text: " " },
          { embed: { progress: "50%" } },
          { text: " " },
          {
            embed: {
              "dropdown-list": {
                selected: 3,
                labels: [
                  { id: 0, name: "Wrong", color: "red" },
                  { id: 3, name: "Done & <reviewed>", color: "green" },
                ],
              },
            },
          },
        ],
      },
      { type: "divider" },
      { type: "hint", color: "green", children: label("Remember") },
      { type: "blockquote", children: label("Note") },
      { type: "list", style: "number", items: [{ children: label("A") }, { indent: 1, children: label("B") }] },
      { type: "list", style: "bullet", items: [{ children: label("C") }] },
      { type: "checklist", items: [{ checked: true, children: label("Approved") }, { children: label("Pending") }] },
      { type: "code", language: "ts", code: "n < 5" },
      {
        type: "grid",
        columns: [
          {
            type: "gridCol",
            width: "auto",
            children: [
              {
                type: "toggle",
                summary: label("Fold"),
                collapsed: true,
                children: [
                  {
                    type: "collapsible-heading",
                    level: 3,
                    summary: label("Nested"),
                    collapsed: true,
                    children: [{ type: "step", children: [{ type: "heading", level: 2, children: label("Review") }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
      { type: "step-aggregator" },
      { type: "outline" },
    ]);
    for (const marker of [
      'style="text-align:right;color:blue;margin-left:2em"',
      "</mark> plain ",
      "QA note",
      "Next review",
      "37% 50% Done &amp; &lt;reviewed&gt;",
      "<hr>",
      'data-color="green"',
      "<blockquote>Note</blockquote>",
      "<ol>",
      "<ul>",
      'data-checked="true"',
      'data-checked="false"',
      "n &lt; 5",
      "grid-column",
      "<summary>Fold</summary>",
      "<h3>Nested</h3>",
      "<h2>Review</h2>",
      "[Steps]",
      "[Table of Contents]",
    ])
      expect(html).toContain(marker);
    expect(markdown).toContain("37% 50% Done");
    expect(html).not.toContain("Wrong");
  });

  it("keeps captions, media IDs and embedded app references across V1 and V2 updates", () => {
    const originalSize = { width: 600, height: 400 };
    const { nodes, html, markdown } = roundTrip([
      { type: "file", fileId: "asset-1", caption: label("File note") },
      { type: "file" },
      { type: "image", src, width: 300, ratio: 1.5, originalSize, caption: label("Image note") },
      { type: "image", src },
      { type: "remote-frame", src, allowOverWidth: true, caption: label("Frame note") },
      { type: "remote-frame", src },
      { type: "bookmark", url: src },
      { type: "button-single", title: "Open item", url: src },
      { type: "foreign-dashboard", databaseId: "base", dashboardId: "dashboard-qa", dashboardViewId: "v1" },
      { type: "board", boardId: "b1" },
      { type: "tasks-list", tasksListId: "t1" },
      { type: "uploader" },
    ]);
    expect(nodes[0]).toMatchObject({ fileId: "asset-1" });
    expect(nodes[2]).toMatchObject({ width: 300, ratio: 1.5, originalSize });
    expect(nodes[4]).toMatchObject({ allowOverWidth: true });
    expect(nodes[8].componentData).toMatchObject({
      databaseId: "base",
      dashboardId: "dashboard-qa",
      dashboardViewId: "v1",
    });
    expect(nodes[9].boardId).toBe("b1");
    expect(nodes[10].tasksListId).toBe("t1");
    for (const marker of ["asset-1", "File note", "Image note", "Frame note", `[Embedded frame](${src})`]) {
      expect(markdown).toContain(marker);
    }
    for (const text of [
      "asset-1",
      "File note",
      "Image note",
      "Frame note",
      "Open item",
      "dashboard-qa",
      "[Kanban Board]",
      "[Task List]",
      "[File Upload]",
      'class="bookmark"',
    ])
      expect(html).toContain(text);
  });

  it("preserves the twelve writable table cell types, formats, references and empty cells", () => {
    const dbSelect = {
      a: { name: "Open", style: "solid", color: "red" },
      b: { name: "Closed", style: "solid", color: "blue" },
    };
    const examples: [TableCell, Partial<TableColumn>?][] = [
      [
        { cellType: "text", children: label("Alpha"), color: "green", align: "right", valign: "top" },
        { sortby: "asc" },
      ],
      [
        { cellType: "number", value: 42, format: { type: "commas" } },
        { format: { type: "number", decimalSeparator: "point", thousandSeparator: "space", colorNumbers: true } },
      ],
      [{ cellType: "currency", value: -1.5, format: { currency: "pound" } }, { format: { currency: "euro" } }],
      [{ cellType: "currency", value: 4 }, { format: { currency: "euro" } }],
      [
        { cellType: "currency", value: 8 },
        { format: { currency: "other", customSymbol: " pts", symbolPosition: "after" } },
      ],
      [{ cellType: "checkbox", checked: true }],
      [
        { cellType: "date", timestamp: epoch },
        { format: { dateFormat: "dd/mm/yyyy", showTime: true, firstDayOfWeek: "monday" } },
      ],
      [{ cellType: "progress", progress: 80 }, { format: { progressStyle: "colored" } }],
      [{ cellType: "rating", rating: 4 }, { format: { ratingIcon: "star", ratingAmount: 6 } }],
      [{ cellType: "link", url: src, text: "Website" }],
      [{ cellType: "singleselect", selected: ["a"] }, { dbSelect }],
      [{ cellType: "multiselect", selected: ["b", "a"] }, { dbSelect }],
      [{ cellType: "collaborator", userId: 32, userName: "Reviewer" }],
      [{ cellType: "mention", mention: { mentionType: "user", name: "Agent", objectId: 54 } }],
      [{ cellType: "mention", mention: { mentionType: "date", name: "Today", value: epoch } }],
      [{ cellType: "mention", mention: { mentionType: "folder", name: "Archive", objectId: "folder" } }],
      [{ cellType: "mention", mention: { mentionType: "workspace", name: "QA workspace", objectId: "ws" } }],
      [{ cellType: "mention", mention: { mentionType: "page", name: "Summary", objectId: "page", workspaceId: "ws" } }],
    ];
    const columns: TableColumn[] = examples.map(([cell, opts], index) => ({
      type: cell.cellType,
      text: "Column " + index,
      ...opts,
    }));
    expect(new Set(columns.map((column) => column.type)).size).toBe(12);
    const { html, nodes } = roundTrip([
      {
        type: "table",
        columns,
        sortableColumn: { columnIndex: 0, order: "asc" },
        rows: [
          { color: "yellow", cells: examples.map(([cell]) => cell) },
          { cells: [{ cellType: "text", children: label("Wide"), colspan: 2 }, null, null] },
        ],
      },
    ]);
    expect(nodes[0].rowsOrder).toEqual(nodes[0].rows);
    expect(nodes[0].sortableColumn).toEqual({ columnId: nodes[0].columns[0], order: "asc" });
    for (const marker of [
      "Alpha",
      ">42<",
      "-£1.5",
      "€4",
      "8 pts",
      "checkbox",
      "2026-01-15",
      "80%",
      "4/6",
      "Website",
      ">Open<",
      "Closed, Open",
      "Reviewer",
      "Agent",
      "Today",
      "Archive",
      "QA workspace",
      "Summary",
      '<td colspan="2">Wide</td><td></td>',
    ])
      expect(html).toContain(marker);
  });
});
