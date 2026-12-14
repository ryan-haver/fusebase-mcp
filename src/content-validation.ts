/**
 * Check the compact "blocks" argument before creating a page or replacing a document.
 * Keep this recursive schema off tools/list so the three core tools stay small.
 */
import { z } from "zod";
import type { ContentBlock, InlineSegment, TableBlock, TableCell } from "./content-schema.js";

const text = z.string();
const id = text.min(1);
const flag = z.boolean().optional();
const level = z.union([z.literal(1), z.literal(2), z.literal(3)]);
const inline: z.ZodType<InlineSegment[]> = z.array(z.looseObject({
  text: text.optional(), bold: flag, italic: flag, code: flag, underline: flag, strikethrough: flag,
  link: text.optional(), highlight: z.union([text, z.object({ color: text })]).optional(),
  embed: z.union([
    z.object({ mention: z.object({ type: z.enum(["workspace", "folder", "note"]), object_id: id, name: text }) }),
    z.object({ date: z.object({ value: z.number(), name: text }) }),
    z.object({ progress: z.union([z.number(), text]) }),
    z.object({ "dropdown-list": z.object({ selected: z.number(), labels: z.array(z.object({ id: z.number(), name: text, color: text })) }) }),
  ]).optional(),
}).refine(s => s.text !== undefined || s.embed !== undefined, "Expected text or embed"));

const cell: z.ZodType<TableCell> = z.discriminatedUnion("cellType", [
  z.looseObject({ cellType: z.literal("text"), children: inline }),
  z.looseObject({ cellType: z.enum(["singleselect", "multiselect"]), selected: z.array(text) }),
  z.looseObject({ cellType: z.literal("progress"), progress: z.number().min(0).max(100) }),
  z.looseObject({ cellType: z.literal("checkbox"), checked: z.boolean() }),
  z.looseObject({ cellType: z.literal("date"), timestamp: z.number() }),
  z.looseObject({ cellType: z.literal("number"), value: z.number() }),
  z.looseObject({ cellType: z.literal("currency"), value: z.number() }),
  z.looseObject({ cellType: z.literal("link"), url: id }),
  z.looseObject({ cellType: z.literal("rating"), rating: z.number() }),
  z.looseObject({ cellType: z.literal("collaborator"), userId: z.number(), userName: text }),
  z.looseObject({ cellType: z.literal("attachment"), attachmentGlobalId: id, src: id }),
  z.looseObject({ cellType: z.literal("mention"), mention: z.discriminatedUnion("mentionType", [
    z.looseObject({ mentionType: z.literal("date"), name: text, value: z.number() }),
    z.looseObject({ mentionType: z.literal("user"), name: text, objectId: z.number() }),
    z.looseObject({ mentionType: z.enum(["folder", "workspace", "page"]), name: text, objectId: id }),
  ]) }),
]);

const children: z.ZodType<ContentBlock[]> = z.lazy(() => z.array(block));
const item = z.looseObject({ children: inline, indent: z.number().optional(), checked: flag });
const column = z.looseObject({
  text, type: z.enum(["text", "number", "currency", "checkbox", "date", "singleselect", "multiselect",
    "progress", "rating", "link", "mention", "collaborator", "attachment"]),
  dbSelect: z.record(text, z.object({ name: text, style: text, color: text })).optional(),
});
const block: z.ZodType<ContentBlock> = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("paragraph"), children: inline }),
  z.looseObject({ type: z.literal("heading"), level, children: inline }),
  z.looseObject({ type: z.literal("hint"), children: inline }),
  z.looseObject({ type: z.literal("blockquote"), children: inline }),
  z.looseObject({ type: z.literal("divider") }),
  z.looseObject({ type: z.literal("list"), style: z.enum(["bullet", "number"]), items: z.array(item).min(1) }),
  z.looseObject({ type: z.literal("checklist"), items: z.array(item).min(1) }),
  z.looseObject({ type: z.literal("code"), code: text, language: text.optional() }),
  z.looseObject({ type: z.literal("toggle"), summary: inline, children, collapsed: flag }),
  z.looseObject({ type: z.literal("collapsible-heading"), summary: inline, children, level, collapsed: flag }),
  z.looseObject({ type: z.literal("table"), columns: z.array(column).min(1), rows: z.array(z.looseObject({ cells: z.array(cell.nullable()) })) })
    .refine(t => t.rows.every(row => row.cells.length <= t.columns.length), "Table rows must fit the declared columns"),
  z.looseObject({ type: z.literal("grid"), columns: z.array(z.looseObject({ type: z.literal("gridCol"), width: text, children })).min(1) }),
  z.looseObject({ type: z.literal("file"), fileId: id.optional(), caption: inline.optional() }),
  z.looseObject({ type: z.literal("remote-frame"), src: id, caption: inline.optional() }),
  z.looseObject({ type: z.literal("uploader") }),
  z.looseObject({ type: z.literal("foreign-dashboard"), databaseId: id, dashboardId: id, dashboardViewId: id }),
  z.looseObject({ type: z.literal("board"), boardId: id }),
  z.looseObject({ type: z.literal("tasks-list"), tasksListId: id }),
  z.looseObject({ type: z.literal("button-single"), title: text, url: id }),
  z.looseObject({ type: z.literal("step"), children }),
  z.looseObject({ type: z.literal("step-aggregator") }),
  z.looseObject({ type: z.literal("image"), src: id, caption: inline.optional() }),
  z.looseObject({ type: z.literal("bookmark"), url: text.optional() }),
  z.looseObject({ type: z.literal("outline") }),
]);

/** Validate merges before editing. Every covered slot must be an explicit empty cell. */
export function mergedCells(table: TableBlock) {
  const covered = new Map<number, Set<number>>();
  for (const [r, row] of table.rows.entries()) {
    for (const [c, cell] of row.cells.entries()) {
      if (!cell) continue;
      const { colspan = 1, rowspan = 1 } = cell;
      if (colspan === 1 && rowspan === 1) continue;
      if (!Number.isSafeInteger(colspan) || !Number.isSafeInteger(rowspan) || colspan < 1 || rowspan < 1 ||
          r + rowspan > table.rows.length || c + colspan > table.columns.length) {
        throw new Error("Table spans must be positive whole numbers within the table.");
      }
      for (let y = r; y < r + rowspan; y++) {
        const slots = covered.get(y) ?? new Set<number>();
        for (let x = c; x < c + colspan; x++) {
          if (y === r && x === c) continue;
          if (table.columns[x]?.type === "attachment") {
            throw new Error("A table merge cannot cover an attachment column. Leave its cells empty or use a separate file block.");
          }
          if (x >= table.rows[y].cells.length || table.rows[y].cells[x] || slots.has(x)) {
            throw new Error("Overlapping or incomplete table merge. Put null in each covered cell.");
          }
          slots.add(x);
        }
        covered.set(y, slots);
      }
    }
  }
  return covered;
}

/** A native file cell has no verified encoder. Check the entire tree before any mutation. */
export function assertWritableTables(blocks: ContentBlock[]): void {
  for (const block of blocks) {
    switch (block.type) {
      case "table":
        if (block.rows.some(row => row.cells.some((cell, index) => cell && (
          cell.cellType === "attachment" || block.columns[index]?.type === "attachment" ||
          ("type" in cell && cell.type === "tableCellAttachment") ||
          ("attachmentGlobalId" in cell && Boolean(cell.attachmentGlobalId))
        )))) {
          throw new Error("Inline table attachment cells cannot be written safely. Use a file block outside the table or add the attachment in the FuseBase editor.");
        }
        mergedCells(block);
        break;
      case "grid":
        for (const column of block.columns) assertWritableTables(column.children);
        break;
      case "step":
      case "toggle":
      case "collapsible-heading":
        assertWritableTables(block.children);
        break;
    }
  }
}

export function validateBlocks(blocks: unknown[]): ContentBlock[] {
  const result = children.safeParse(blocks);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid blocks.${issue.path.join(".")} (${issue.message}). Use Markdown or check docs/CONTENT.md.`);
  }
  assertWritableTables(result.data);
  return result.data;
}
