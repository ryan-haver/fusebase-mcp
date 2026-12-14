/** Local documentation. Reads never contact FuseBase or invoke a scraper. */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { suggestions } from "./completion.js";
import { isGuideSegment, parseGuideUrl } from "./guide-url.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const maxFile = 2 * 1024 * 1024;
const maxIndex = 16 * 1024 * 1024;
const maxEntries = 4096;

/** Read at call time so the operator can change the directory without restarting. */
export function guidesDir(): string {
  return path.resolve(process.env.FUSEBASE_GUIDES_DIR || path.join(here, "..", ".cache", "guides"));
}

export const GUIDES_MISSING =
  "No local FuseBase guides were found. Run fusebase-guides (npm run guides:fetch in a checkout) with the same FUSEBASE_GUIDES_DIR as the server.";

export interface GuideEntry {
  section: string;
  title: string;
  slug: string;
  relativePath: string;
  absolutePath: string;
  url?: string;
}

export interface GuideSection { name: string; count: number }

function regularFile(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0 && stat.size <= maxFile ? stat : undefined;
}

function articlePath(root: string, section: string, slug: string) {
  if (!isGuideSegment(section) || !isGuideSegment(slug)) return;
  const dir = path.join(root, section);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const file = path.join(dir, slug + ".md");
  return regularFile(file) ? file : undefined;
}

export function getGuideContent(section: string, slug: string): string | null {
  try {
    const file = articlePath(guidesDir(), section, slug);
    return file ? fs.readFileSync(file, "utf8") : null;
  } catch { return null; }
}

function titleMap(root: string) {
  const titles = new Map<string, string>();
  const index = path.join(root, "index.md");
  if (regularFile(index)) {
    // Index links are labels only. Only directory entries below determine paths.
    for (const line of fs.readFileSync(index, "utf8").split(/\r?\n/)) {
      const match = /^- \[(.{1,512})\]\(([^()]+\.md)\)$/.exec(line);
      if (match) titles.set(match[2].replaceAll("\\", "/"), match[1]);
    }
  }
  return titles;
}

interface Article {
  entry: GuideEntry;
  signature: string;
  body: string;
  normalizedBody: string;
  indexed: boolean;
}
let cached = new Map<string, Article>();

function* guideFiles(root: string) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  let count = 0;
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !isGuideSegment(dir.name)) continue;
    const section = dir.name;
    for (const file of fs.readdirSync(path.join(root, section), { withFileTypes: true })) {
      if (count >= maxEntries) return;
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      const slug = file.name.slice(0, -3);
      if (!isGuideSegment(slug)) continue;
      const relativePath = section + "/" + file.name;
      const absolutePath = path.join(root, relativePath);
      const stat = regularFile(absolutePath);
      if (!stat) continue;
      count++;
      yield { section, slug, relativePath, absolutePath, stat };
    }
  }
}

/** Autocomplete filenames without reading article contents or searching workspace data. */
export function guideSuggestions(field: "section" | "slug", prefix: string, section?: string) {
  const values: string[] = [];
  try {
    for (const entry of guideFiles(guidesDir())) {
      if (field === "slug" && section && entry.section.toLowerCase() !== section.toLowerCase()) continue;
      values.push(entry[field]);
    }
  } catch { return []; }
  return suggestions(values, prefix);
}

function scan(root: string) {
  const articles = new Map<string, Article>();
  const titles = titleMap(root);
  let budget = maxIndex;
  for (const { section, slug, relativePath, absolutePath, stat } of guideFiles(root)) {
    const label = titles.get(relativePath);
    const indexed = budget >= stat.size;
    const signature = JSON.stringify([stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, label, indexed]);
    if (indexed) budget -= stat.size;
    const previous = cached.get(absolutePath);
    if (previous?.signature === signature) {
      articles.set(absolutePath, previous);
      continue;
    }
    let markdown = "";
    if (indexed) {
      try { markdown = fs.readFileSync(absolutePath, "utf8"); }
      catch { continue; } // may have been replaced during a refresh
    }
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
    const frontmatter = header?.[1] ?? "";
    const body = markdown.slice(header?.[0].length ?? 0);
    const title = (label || /^title:\s*"(.+)"\s*$/m.exec(frontmatter)?.[1]?.replaceAll('\\"', '"') ||
      /^#\s+(.+)$/m.exec(body)?.[1] || slug.replaceAll("-", " ")).trim().slice(0, 512).replace(/[\uD800-\uDBFF]$/, "");
    const url = parseGuideUrl(/^url:\s*"([^"]+)"/m.exec(frontmatter)?.[1] ?? "");
    const entry: GuideEntry = { section, title, slug, relativePath, absolutePath };
    if (url?.section === section && url.slug === slug) entry.url = url.url;
    const plain = body.replace(/\s+/g, " ").trim();
    articles.set(absolutePath, { entry, signature, indexed, body: plain, normalizedBody: normalize(plain) });
  }
  return articles;
}

function articles() {
  try { cached = scan(guidesDir()); }
  catch { cached.clear(); }
  return [...cached.values()];
}

export function guidesAvailable(): boolean {
  return articles().length > 0;
}

export function loadGuideIndex(): GuideEntry[] {
  return articles().map(({ entry }) => ({ ...entry }));
}

function normalize(value: string) {
  return value.toLowerCase().replace(/[-_\s]+/g, " ").trim();
}

/** A copied path selects a cached entry. It is never opened or fetched as a URL. */
function lookupPath(query: string): string | undefined {
  const source = query.trim();
  if (/^(?:https:\/\/thefusebase\.com)?\/guides\//i.test(source)) {
    const guide = parseGuideUrl(source);
    if (guide) return guide.section + "/" + guide.slug + ".md";
  }
  const match = /^(?:fusebase:\/\/guides\/)?([^/]+)\/([^/]+?)(?:\.md)?$/i.exec(source);
  if (match && isGuideSegment(match[1]) && isGuideSegment(match[2])) return match[1] + "/" + match[2] + ".md";
}

/** Normalization collapses runs of separators, including Markdown table dividers. */
function sourceOffset(body: string, offset: number) {
  for (const word of body.matchAll(/[^ _-]+/g)) {
    if (offset < 0) break; // A path or title hit without a matching word in the body.
    const length = word[0].toLowerCase().length;
    if (offset < length) {
      if (length === word[0].length) return word.index + offset;
      // Some letters expand into multiple code points when lowercased.
      let at = word.index;
      for (const character of word[0]) {
        offset -= character.toLowerCase().length;
        if (offset < 0) break;
        at += character.length;
      }
      return at;
    }
    offset -= length + 1;
  }
  return 0;
}

/** Include both halves of a Unicode character at an excerpt boundary. */
function excerpt(body: string, first: number) {
  let start = Math.max(0, first - 70);
  let end = start + 220;
  if (start && /[\uDC00-\uDFFF]/.test(body.charAt(start))) start--;
  if (/[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end++;
  return (start ? "…" : "") + body.slice(start, end) + (body.length > end ? "…" : "");
}

/** Search exact phrases and multiword queries, preferring titles and slugs. */
export function searchGuidePage(query: string, limit = 10, offset = 0) {
  const all = articles();
  const pathQuery = lookupPath(query);
  const target = pathQuery?.toLowerCase();
  // A bare slash can also occur in a phrase such as "A/B".
  const byPath = target && (/^(?:https:|fusebase:|\/guides\/)|\.md$/i.test(query.trim()) ||
    all.some(a => a.entry.relativePath.toLowerCase() === target));
  const filename = query.trim().replace(/\.md$/i, "");
  const phrase = normalize(isGuideSegment(filename) ? filename : query);
  const terms = [...new Set(phrase.split(" ").filter(Boolean))];
  const hits = all.flatMap(({ entry, body, normalizedBody: text }) => {
    if (byPath) {
      if (entry.relativePath.toLowerCase() !== target) return [];
      return [{ rank: Number(entry.relativePath === pathQuery), score: 0, entry, body, first: -1 }];
    }
    if (!terms.length) return [];
    const title = normalize(entry.title), slug = normalize(entry.slug), section = normalize(entry.section);
    const rank = slug === phrase ? 2 : title === phrase ? 1 : 0;
    let score = title.includes(phrase) ? 100 : text.includes(phrase) ? 15 : 0;
    for (const term of terms) {
      if (title.includes(term)) score += 20;
      else if (slug.includes(term)) score += 12;
      else if (section.includes(term)) score += 6;
      else if (text.includes(term)) score++;
      else return [];
    }
    const index = text.indexOf(phrase);
    const first = index >= 0 ? index : terms.map(term => text.indexOf(term)).find(i => i >= 0) ?? -1;
    return [{ rank, score, entry, body, first }];
  });
  hits.sort((a, b) => b.rank - a.rank || b.score - a.score || a.entry.relativePath.localeCompare(b.entry.relativePath));
  const results = hits.slice(offset, offset + limit).map(({ entry, body, first }) => ({
    ...entry, snippet: excerpt(body, sourceOffset(body, first)),
  }));
  const next = offset + results.length;
  return {
    results, total: hits.length, nextOffset: next < hits.length ? next : null,
    available: all.length, indexed: all.filter(article => article.indexed).length,
  };
}

export function searchGuides(query: string, limit = 10) {
  return searchGuidePage(query, limit).results;
}

export function listGuideSections(index = loadGuideIndex()): GuideSection[] {
  const counts = new Map<string, number>();
  for (const { section } of index) counts.set(section, (counts.get(section) ?? 0) + 1);
  return Array.from(counts, ([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
}
