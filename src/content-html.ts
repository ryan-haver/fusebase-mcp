/** Shared HTML primitives for editor reads and Gate's HTML input. No Y.js runtime dependency. */
/**
 * Only allow link schemes that can't run script when the link is clicked in FuseBase:
 * http(s), mailto, tel, and relative / fragment links. Anything else (javascript:,
 * vbscript:, data:, file:, ...) keeps its text but loses the link.
 */
export function safeLinkUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  // Browsers ignore control characters and whitespace inside a scheme ("java\tscript:").
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const compact = url.replace(/[\u0000-\u0020]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  if (scheme === undefined) return url; // relative, fragment or query link
  return ["http", "https", "mailto", "tel"].includes(scheme) ? url : undefined;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** ` name="value"` with the value HTML-escaped, or "" when the value is empty. */
export function attr(name: string, value: unknown): string {
  if (name === "href" || name === "src") {
    if (typeof value !== "string" || !safeLinkUrl(value)) return "";
    if (name === "src" && /^(?:mailto|tel):/i.test(value.trim())) return "";
  }
  if (value === undefined || value === null || value === "") return "";
  return ` ${name}="${escapeHtml(String(value))}"`;
}

export function inlineHtml(value: string, attrs: Partial<Record<"link" | "code" | "bold" | "italic" | "strikethrough" | "underline" | "highlight", unknown>>): string {
  // Soft line breaks inside a block become <br>; each line is formatted separately.
  return value.split("\n").map((line) => {
    if (!line) return "";
    let segment = escapeHtml(line);
    // Apply inline formatting in nesting order
    if (attrs.code) segment = `<code>${segment}</code>`;
    if (attrs.bold) segment = `<strong>${segment}</strong>`;
    if (attrs.italic) segment = `<em>${segment}</em>`;
    if (attrs.strikethrough) segment = `<del>${segment}</del>`;
    if (attrs.underline) segment = `<u>${segment}</u>`;
    const href = typeof attrs.link === "string" ? safeLinkUrl(attrs.link) : undefined;
    if (href) segment = `<a${attr("href", href)}>${segment}</a>`;
    if (attrs.highlight) segment = `<mark>${segment}</mark>`;
    return segment;
  }).join("<br>");
}

export type ListKind = "bullet" | "number" | "check";

export interface ListItem {
  kind: ListKind;
  indent: number;
  checked: boolean;
  /** Attributes for the <li> (style) */
  attrs: string;
  /** Inner HTML of the <li> */
  inner: string;
}

export interface RenderedBlock {
  type: string;
  html: string;
  list?: ListItem;
}

const LIST_TAG: Record<ListKind, string> = { bullet: "ul", number: "ol", check: "ul" };
const LIST_OPEN: Record<ListKind, string> = { bullet: "<ul>", number: "<ol>", check: '<ul class="checklist">' };

/** Turn a run of consecutive list items into nested <ul>/<ol> trees using their indent. */
export function renderListRun(items: ListItem[]): string {
  const out: string[] = [];
  const stack: { kind: ListKind; indent: number }[] = [];
  const closeLi = () => { out[out.length - 1] += "</li>"; };
  const closeTop = () => {
    const top = stack.pop()!;
    closeLi();
    out.push(`</${LIST_TAG[top.kind]}>`);
  };

  for (const item of items) {
    while (stack.length && stack[stack.length - 1].indent > item.indent) closeTop();
    const top = stack[stack.length - 1];
    if (top && top.indent === item.indent) {
      if (top.kind === item.kind) {
        closeLi();
      } else {
        closeTop();
        out.push(LIST_OPEN[item.kind]);
        stack.push({ kind: item.kind, indent: item.indent });
      }
    } else {
      // Deeper than the open item (or first item): open a list, nested in the open <li> if any.
      out.push(LIST_OPEN[item.kind]);
      stack.push({ kind: item.kind, indent: item.indent });
    }
    const check = item.kind === "check"
      ? `<input type="checkbox"${item.checked ? " checked" : ""} disabled> `
      : "";
    const dataChecked = item.kind === "check" ? ` data-checked="${item.checked}"` : "";
    out.push(`<li${dataChecked}${item.attrs}>${check}${item.inner}`);
  }
  while (stack.length) closeTop();
  return out.join("\n");
}

export function groupAndJoinBlocks(rendered: RenderedBlock[]): string {
  const output: string[] = [];
  let run: ListItem[] = [];
  const flush = () => {
    if (run.length) output.push(renderListRun(run));
    run = [];
  };
  for (const block of rendered) {
    if (block.list) {
      run.push(block.list);
    } else {
      flush();
      if (block.html) output.push(block.html);
    }
  }
  flush();
  return output.join("\n");
}
