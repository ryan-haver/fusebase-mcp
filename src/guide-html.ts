import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { parseGuideUrl } from "./guide-url.js";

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

/** Prefer the article over surrounding theme navigation, retaining tables, code and embedded media. */
export function guideArticle(html: string) {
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
    for (const name of ["betterdocs-content", "entry-content", "post-content"]) {
      if (!candidates.has(name) && names.includes(name)) candidates.set(name, node);
    }
  }
  const priority = ["betterdocs-content", "entry-content", "post-content", "article", "main", "body"];
  const content = priority.map(key => candidates.get(key)).find(node => node !== undefined);
  if (!content) throw new Error("Guide page contains no article or body.");
  const keep = (node: Tree.ChildNode) => {
    if (!("tagName" in node)) return true;
    if (content.tagName === "body" && ["header", "footer"].includes(node.tagName)) return false;
    return !omitTags.has(node.tagName) && !classes(node).some(name => omit.has(name));
  };
  content.childNodes = content.childNodes.filter(keep);
  for (const node of descendants(content)) {
    if ("childNodes" in node) node.childNodes = node.childNodes.filter(keep);
  }
  return { title: articleHeading || heading || title || "Untitled", html: serialize(content) };
}
