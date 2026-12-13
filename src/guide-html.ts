import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from "parse5";
import TurndownService from "turndown";
import { parseGuideUrl } from "./guide-url.js";
import { addTableRules } from "./tools/helpers.js";

function* descendants(root: Tree.ParentNode) {
  const stack = root.childNodes.slice().reverse();
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
  }
}

function attribute(node: Tree.Element, name: string) {
  return node.attrs.find(a => a.name === name)?.value ?? "";
}

function classes(node: Tree.Element) {
  return attribute(node, "class").split(/\s+/);
}

/** Accept flat and nested official articles. The same link often occurs in both nav and body. */
export function guideLinks(html: string, categories: readonly string[]) {
  const excluded = new Set(categories.map(url => url.replace(/\/?$/, "/")));
  const links = new Map<string, NonNullable<ReturnType<typeof parseGuideUrl>>>();
  for (const node of descendants(parse(html))) {
    if (!("tagName" in node) || node.tagName !== "a") continue;
    const href = attribute(node, "href");
    if (!href.includes("/guides/")) continue;
    const guide = parseGuideUrl(href);
    if (guide && !excluded.has(guide.url)) links.set(guide.url, guide);
  }
  return [...links.values()];
}

const omit = new Set([
  "betterdocs-toc", "betterdocs-entry-footer", "docs-navigation", "betterdocs-breadcrumb",
  "reading-time", "betterdocs-mobile-nav", "betterdocs-sidebar", "sidebar",
]);
const omitTags = new Set(["nav", "script", "style", "noscript", "template"]);

function text(node: Tree.Element) {
  let value = "";
  for (const child of descendants(node)) if ("value" in child) value += child.value;
  return value.trim();
}

/** Resolve public links for readers who open the Markdown outside the help center. */
function resolveLinks(node: Tree.Element, source: string) {
  if (!["a", "iframe", "img", "video", "audio", "source", "track"].includes(node.tagName)) return;
  for (const attr of node.attrs) {
    if (!["href", "src", "data-src"].includes(attr.name) || !attr.value || attr.value.startsWith("#")) continue;
    try {
      const url = new URL(attr.value, source);
      attr.value = ["http:", "https:", "mailto:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
    } catch { attr.value = ""; }
  }
}

/** Prefer the article over surrounding theme navigation, retaining tables, code and embedded media. */
export function guideArticle(html: string, source?: string) {
  const document = parse(html);
  const candidates = new Map<string, Tree.Element>();
  const headers = new Set<Tree.Element>();
  let heading = "", articleHeading = "", title = "";
  for (const node of descendants(document)) {
    if (!("tagName" in node)) continue;
    const { tagName } = node;
    const names = classes(node);
    if (tagName === "title" && !title) title = text(node).replace(/ [-–|] FuseBase.*$/i, "").trim();
    if (names.includes("betterdocs-entry-header")) headers.add(node);
    if (tagName === "h1") {
      heading ||= text(node);
      for (let p = node.parentNode; p && "tagName" in p; p = p.parentNode) {
        if (headers.has(p)) { articleHeading ||= text(node); break; }
      }
    }
    if (["article", "main", "body"].includes(tagName) && !candidates.has(tagName)) candidates.set(tagName, node);
    for (const name of ["guide-body", "hero-wash", "betterdocs-content", "entry-content", "post-content"]) {
      if (!candidates.has(name) && names.includes(name)) candidates.set(name, node);
    }
  }
  const priority = ["guide-body", "betterdocs-content", "entry-content", "post-content", "article", "main", "body"];
  const content = priority.map(key => candidates.get(key)).find(node => node !== undefined);
  if (!content) throw new Error("Guide page contains no article or body.");
  const flat = content.tagName === "main" && candidates.has("hero-wash");
  const tutorial = content.tagName === "article" && content.childNodes.some(node =>
    "tagName" in node && node.tagName === "a" && /^Back to /i.test(text(node)));
  const keep = (node: Tree.ChildNode) => {
    if (!("tagName" in node)) return true;
    if (content.tagName === "body" && ["header", "footer"].includes(node.tagName)) return false;
    if (flat || tutorial) {
      if (node.tagName === "aside" && /^(?:On this page|In this guide)/i.test(text(node))) return false;
      if (node.tagName === "button" && (flat || text(node) === "Copy")) return false;
      if (node.tagName === "a" && /^Back to /i.test(text(node)) && (flat || node.parentNode === content)) return false;
      if (["p", "h1"].includes(node.tagName) && text(node) === heading) return false;
      if (tutorial && node.parentNode && node.parentNode.nodeName === "header") {
        return node.tagName === "p" && node.parentNode.childNodes.slice(0, node.parentNode.childNodes.indexOf(node))
          .some(el => el.nodeName === "h1");
      }
    }
    return !omitTags.has(node.tagName) && !classes(node).some(name => omit.has(name));
  };
  content.childNodes = content.childNodes.filter(keep);
  for (const node of descendants(content)) {
    if (source && "tagName" in node) resolveLinks(node, source);
    if ("childNodes" in node) node.childNodes = node.childNodes.filter(keep);
    if (tutorial && node.nodeName === "li" && node.parentNode?.nodeName === "ol") {
      const first = node.childNodes[0];
      const index = node.parentNode.childNodes.filter(child => child.nodeName === "li").indexOf(node);
      if (first && "value" in first && first.value.trimStart().startsWith(`${index + 1}. `)) {
        first.value = first.value.replace(/^\s*\d+\.\s+/, "");
      }
    }
  }
  return { title: articleHeading || heading || title || "Untitled", html: serialize(content) };
}

/** Keep links to the original illustrations and media in the offline guide text. */
export function createGuideConverter() {
  const td = new TurndownService({
    headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-",
    emDelimiter: "*", strongDelimiter: "**",
  });
  addTableRules(td);
  // Autolinks inside code should remain literal examples, without Markdown link syntax.
  td.addRule("codeLink", {
    filter: node => node.nodeName === "A" && node.parentElement?.nodeName === "CODE",
    replacement: (_content, node) => node.textContent || "",
  });
  td.addRule("media", {
    filter: ["video", "audio"],
    replacement(content, node) {
      const src = node.getAttribute("src") || node.querySelector("source[src]")?.getAttribute("src");
      const label = node.nodeName === "VIDEO" ? "Video" : "Audio";
      const links = src ? [`[${label}](${src})`] : [];
      for (const track of Array.from(node.querySelectorAll("track[src]"))) {
        const url = track.getAttribute("src");
        if (url) links.push(`[Captions](${url})`);
      }
      return links.length ? "\n\n" + links.join(" · ") + "\n\n" : content;
    },
  });
  td.addRule("iframe", {
    filter: "iframe",
    replacement(_content, node) {
      const src = node.getAttribute("src");
      return src ? `\n\n[Embedded content](${src})\n\n` : "";
    },
  });
  td.addRule("figure", {
    filter: "figure",
    replacement: content => `\n\n${content.trim()}\n\n`,
  });
  td.addRule("img", {
    filter: "img",
    replacement(_content, node) {
      const src = node.getAttribute("src") || node.getAttribute("data-src");
      const alt = node.getAttribute("alt") || "";
      return src ? `![${alt}](${src})` : "";
    },
  });
  return td;
}
