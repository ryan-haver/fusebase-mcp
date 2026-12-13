/** Gate v2 imports HTML or text. Render only Markdown-generated blocks, with no raw HTML passthrough. */
import { attr, escapeHtml, groupAndJoinBlocks, inlineHtml, type RenderedBlock } from "./content-html.js";
import type { ContentBlock, InlineSegment, TableBlock } from "./content-schema.js";
import { markdownToSchema } from "./markdown-parser.js";

function inline(segments: InlineSegment[]) {
  return segments.map(segment => inlineHtml(segment.text ?? "", segment)).join("");
}

function tableHtml(table: TableBlock) {
  const headings = table.columns.map(column => `<th>${escapeHtml(column.text)}</th>`).join("");
  const rows = table.rows.map(row => {
    const cells = row.cells.map(cell => {
      if (!cell) return "<td></td>";
      if (cell.cellType !== "text") throw new Error("Expected literal table text in the Gate renderer.");
      return `<td${attr("align", cell.align)}>${inline(cell.children)}</td>`;
    });
    return `<tr>${cells.join("")}</tr>`;
  });
  return `<table><thead><tr>${headings}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function render(blocks: ContentBlock[]): string {
  const output: RenderedBlock[] = [];
  for (const block of blocks) {
    const { type } = block;
    let html: string;
    switch (block.type) {
      case "paragraph": html = `<p>${inline(block.children)}</p>`; break;
      case "heading": html = `<h${block.level}>${inline(block.children)}</h${block.level}>`; break;
      case "divider": html = "<hr>"; break;
      case "blockquote": html = `<blockquote>${inline(block.children)}</blockquote>`; break;
      case "hint": html = `<aside class="hint"${attr("data-color", block.color)}>${inline(block.children)}</aside>`; break;
      case "toggle":
        html = `<details${block.collapsed ? "" : " open"}><summary>${inline(block.summary)}</summary>${render(block.children)}</details>`;
        break;
      case "code": {
        const language = block.language ? attr("class", "language-" + block.language) : "";
        html = `<pre><code${language}>${escapeHtml(block.code)}</code></pre>`;
        break;
      }
      case "image": {
        const caption = block.caption?.map(s => s.text ?? "").join("") ?? "";
        html = `<img${attr("src", block.src)} alt="${escapeHtml(caption)}">`;
        break;
      }
      case "list":
        for (const item of block.items) {
          output.push({ type, html: "", list: {
            kind: block.style, indent: item.indent ?? 0, inner: inline(item.children), attrs: "", checked: false,
          } });
        }
        continue;
      case "checklist":
        for (const item of block.items) {
          output.push({ type, html: "", list: {
            kind: "check", indent: 0, inner: inline(item.children), attrs: "", checked: !!item.checked,
          } });
        }
        continue;
      case "table": html = tableHtml(block); break;
      default: throw new Error(`Unsupported Markdown block '${block.type}'. Use gateFormat='text' for literal content.`);
    }
    output.push({ type, html });
  }
  return groupAndJoinBlocks(output);
}

export type GateContent = { format: "html" | "text"; content: string };

export function prepareGateContent(markdown: string, format: GateContent["format"] = "html"): GateContent {
  const content = format === "text" ? markdown : render(markdownToSchema(markdown, { preserveTableText: true }));
  if (!content.trim()) throw new Error("Nothing to append. Markdown produced no content. Use gateFormat='text' to keep literal source.");
  return { content, format };
}
