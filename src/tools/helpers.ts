/**
 * Shared helpers and utilities for MCP tools.
 */

import TurndownService from "turndown";
export { downloadRoot, resolveDownloadPath } from "../attachments.js";
import { publicErrorMessage } from "../error-redaction.js";


/** Object payloads are usable by code and by clients that only render text. */
export function jsonResult(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

/** Preserve the original text shape while exposing stable object keys for arrays and scalars. */
export function jsonResponse(value: unknown, key = "result") {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return jsonResult(value as Record<string, unknown>);
  }
  return namedResult(value, key);
}

/** Use a predictable field for API values whose shape varies by query or service version. */
export function namedResult<T>(value: T, key: string) {
  const data = value ?? null;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: { [key]: data },
  };
}

export function errorResult(error: unknown) {
  const msg = publicErrorMessage(error);
  return {
    content: [{ type: "text" as const, text: `Error: ${msg}` }],
    isError: true,
  };
}

/** Guess MIME type from file extension */
export function guessMime(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  const mimeMap: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf",
    txt: "text/plain", md: "text/markdown", html: "text/html", css: "text/css",
    js: "application/javascript", json: "application/json", csv: "text/csv",
    zip: "application/zip", doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    mp4: "video/mp4", mp3: "audio/mpeg", wav: "audio/wav",
  };
  return mimeMap[ext] || "application/octet-stream";
}

// ─── HTML → Markdown (get_page_content format "markdown") ───

/**
 * Hint colour → GitHub callout type. Mirrors the callout mapping in markdown-parser.ts
 * (NOTE→indigo, TIP→green, IMPORTANT→purple, WARNING→yellow, CAUTION→red) so that a
 * read → write round trip keeps the hint and its colour.
 */
const HINT_CALLOUT: Record<string, string> = {
  indigo: "NOTE",
  green: "TIP",
  purple: "IMPORTANT",
  yellow: "WARNING",
  red: "CAUTION",
};

let turndownService: TurndownService | undefined;

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Backslash-escape text so CommonMark + GFM (markdown-parser.ts) reads it back as the same
 * literal text. Lighter than turndown's default: `_` inside a word (snake_case) cannot start
 * emphasis and is left alone, and `~` (GFM strikethrough) and tag-like `<` are escaped too.
 * Turndown already skips text inside code spans and code blocks.
 */
function escapeMarkdownText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/[*`[\]~]/g, "\\$&")
    .replace(/_/g, (m, off: number, s: string) =>
      WORD_CHAR.test(s[off - 1] ?? "") && WORD_CHAR.test(s[off + 1] ?? "") ? m : "\\_")
    .replace(/<(?=[A-Za-z/!?])/g, "\\<")
    .replace(/&(?=#?\w+;)/g, "\\&")
    .replace(/^(\s*)([-+>]|#{1,6}(?=\s|$)|=+(?=\s*$))/, "$1\\$2")
    .replace(/^(\s*\d+)([.)])(?=\s|$)/, "$1\\$2");
}

function childElements(node: Element): Element[] {
  return Array.from(node.children);
}

function cellSpan(cell: Element, name: "colspan" | "rowspan"): number {
  return Math.min(1000, Math.max(1, Math.trunc(Number(cell.getAttribute(name))) || 1));
}

/** GFM has no merged cells. Preserve column positions with empty slots, including fully covered rows. */
function tableMarkdown(table: Element, values: WeakMap<Element, string>): string {
  const lines: string[] = [];
  const rows = childElements(table).flatMap(child =>
    /^T(HEAD|BODY|FOOT)$/.test(child.nodeName) ? childElements(child) : [child]
  ).filter(row => row.nodeName === "TR");
  const until = new Map<number, number>();
  for (const [index, row] of rows.entries()) {
    const cells: string[] = [];
    const skipSpans = () => {
      while ((until.get(cells.length) ?? 0) > index) cells.push("");
    };
    for (const cell of childElements(row)) {
      if (!/^(TD|TH)$/.test(cell.nodeName)) continue;
      skipSpans();
      const width = cellSpan(cell, "colspan");
      const height = cellSpan(cell, "rowspan");
      for (let i = 0; i < width; i++) {
        if (height > 1) until.set(cells.length, index + height);
        cells.push(i ? "" : values.get(cell) ?? "");
      }
    }
    skipSpans();
    if (!cells.length) continue;
    lines.push("| " + cells.join(" | ") + " |");
    if (lines.length === 1) lines.push("|" + " --- |".repeat(cells.length));
  }
  return lines.join("\n");
}

/** One-line inline markdown of an element's children (captions, summaries, headings). */
function inlineMarkdown(service: TurndownService, el: Element | null | undefined): string {
  if (!el) return "";
  return service.turndown(el.innerHTML).replace(/\s*\n+\s*/g, " ").trim();
}

function createTurndown(): TurndownService {
  const service = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    fence: "```",
    emDelimiter: "*",
    strongDelimiter: "**",
    // A CommonMark hard break ("\" + newline). A bare newline is a soft break, which the
    // parser joins into the same line, so read → write would merge the lines.
    br: "\\",
  });
  service.escape = escapeMarkdownText;
  service.remove(["script", "style"]);

  // Lists: tight items; nested content is indented by the marker width ("- " = 2,
  // "1. " = 3), which is what CommonMark requires for it to stay inside the item.
  service.addRule("listItem", {
    filter: "li",
    replacement(content, node) {
      const parent = node.parentNode as Element | null;
      let prefix = "- ";
      if (parent?.nodeName === "OL") {
        const start = Number(parent.getAttribute("start")) || 1;
        prefix = `${start + childElements(parent).indexOf(node)}. `;
      }
      const pad = " ".repeat(prefix.length);
      const body = content.replace(/^\n+/, "").replace(/\n+$/, "").replace(/\n+/g, "\n").replace(/\n/g, `\n${pad}`);
      return prefix + body + (node.nextSibling ? "\n" : "");
    },
  });

  service.addRule("checkbox", {
    filter: (node) => node.nodeName === "INPUT" && node.getAttribute("type") === "checkbox",
    replacement: (_content, node) => (node.hasAttribute("checked") ? "[x]" : "[ ]"),
  });

  service.addRule("strikethrough", {
    filter: (node) => ["DEL", "S", "STRIKE"].includes(node.nodeName),
    replacement: (content) => (content.trim() ? `~~${content}~~` : content),
  });
  service.addRule("underline", {
    filter: ["u"],
    replacement: (content) => (content.trim() ? `<u>${content}</u>` : content),
  });
  service.addRule("highlight", {
    filter: ["mark"],
    replacement: (content) => (content.trim() ? `==${content}==` : content),
  });

  addTableRules(service);
  addBlockRules(service);
  return service;
}

/** GFM tables for both page and guide readers. Use the first row if no explicit header exists. */
export function addTableRules(service: TurndownService) {
  const values = new WeakMap<Element, string>();
  service.addRule("tableCell", {
    filter: ["th", "td"],
    replacement(content, node) {
      const text = content.trim().replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|");
      values.set(node, text);
      return text;
    },
  });
  service.addRule("tableSection", {
    filter: ["thead", "tbody", "tfoot", "tr", "caption"],
    replacement: () => "",
  });
  service.addRule("table", {
    filter: "table",
    replacement(_content, node) {
      const caption = inlineMarkdown(service, childElements(node).find((c) => c.nodeName === "CAPTION"));
      return `\n\n${tableMarkdown(node, values)}${caption ? `\n\n*${caption}*` : ""}\n\n`;
    },
  });
}

function addBlockRules(service: TurndownService) {
  // Hints → GitHub callouts (read back by markdown-parser.ts as hints of the same colour).
  service.addRule("hint", {
    filter: (node) => node.nodeName === "ASIDE" && node.classList.contains("hint"),
    replacement(content, node) {
      const type = HINT_CALLOUT[node.getAttribute("data-color") || ""] || "NOTE";
      const lines = content.trim().replace(/\n{3,}/g, "\n\n").split("\n");
      return `\n\n> [!${type}]\n${lines.map((l) => (l ? `> ${l}` : ">")).join("\n")}\n\n`;
    },
  });

  // Toggles → <details> (markdown-parser.ts reads them back as toggles); collapsible
  // headings → the heading followed by its body.
  service.addRule("summary", {
    filter: ["summary"],
    replacement: () => "",
  });
  service.addRule("details", {
    filter: ["details"],
    replacement(content, node) {
      const summary = childElements(node).find((c) => c.nodeName === "SUMMARY");
      const heading = summary && childElements(summary).find((c) => /^H[1-6]$/.test(c.nodeName));
      const body = content.trim();
      if (heading) {
        const hashes = "#".repeat(Number(heading.nodeName[1]));
        return `\n\n${hashes} ${inlineMarkdown(service, heading)}${body ? `\n\n${body}` : ""}\n\n`;
      }
      const title = inlineMarkdown(service, summary) || "Details";
      const open = node.hasAttribute("open") ? " open" : "";
      return `\n\n<details${open}>\n<summary>${title}</summary>\n\n${body}\n\n</details>\n\n`;
    },
  });

  // Images with captions → ![caption](src) (markdown-parser.ts uses the alt text as caption).
  service.addRule("imageFigure", {
    // The server-side DOM can return undefined for a missing image.
    filter: (node) => node.nodeName === "FIGURE" && Boolean(node.querySelector("img")),
    replacement(_content, node) {
      const img = node.querySelector("img")!;
      const caption = inlineMarkdown(service, node.querySelector("figcaption"));
      const alt = caption || img.getAttribute("alt") || "";
      return `\n\n![${alt}](${img.getAttribute("src") || ""})\n\n`;
    },
  });
  service.addRule("figcaption", {
    filter: ["figcaption"],
    replacement: (content) => (content.trim() ? `\n\n*${content.trim()}*\n\n` : ""),
  });
  service.addRule("iframe", {
    filter: ["iframe"],
    replacement: (_content, node) => {
      const src = node.getAttribute("src");
      return src ? `\n\n[Embedded frame](${src})\n\n` : "";
    },
  });
}

/** Convert decoded page HTML to markdown for token-efficient document reading. */
export function htmlToMarkdown(html: string): string {
  if (!html) return "";
  turndownService ??= createTurndown();
  return turndownService
    .turndown(html)
    .replace(/\u00a0/g, " ") // non-breaking spaces
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

