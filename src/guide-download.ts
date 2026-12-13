import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { readBoundedText } from "./response-body.js";

export const guideHelp = `fusebase-guides [--force] [--sync-nlm NOTEBOOK]

Download public FuseBase guides to FUSEBASE_GUIDES_DIR or the package cache.
  --force              Rewrite unchanged articles
  --sync-nlm NOTEBOOK  Add public guide URLs to this NotebookLM notebook using nlm
  --help               Show these options without downloading anything`;

export function guideFlags(args: string[]) {
  let flags;
  try {
    flags = parseArgs({ args, strict: true, allowPositionals: false, options: {
      help: { type: "boolean", short: "h" },
      force: { type: "boolean" },
      "sync-nlm": { type: "string" },
    } }).values;
  } catch {
    throw new Error("Invalid options. Run fusebase-guides --help.");
  }
  const notebook = flags["sync-nlm"];
  if (notebook !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(notebook)) {
    throw new Error("Provide a valid NotebookLM notebook ID.");
  }
  return { help: flags.help, force: flags.force, notebook };
}

/** Exclude the scraper timestamp only in the generated front matter. */
export function guideHash(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n").replace(
    /^(---\ntitle:[^\n]*\nurl:[^\n]*\nsection:[^\n]*\n)lastScraped:[^\n]*\n---\n/, "$1---\n",
  );
  return createHash("sha256").update(normalized).digest("hex");
}

export async function downloadArticle(url: string) {
  const signal = AbortSignal.timeout(20_000);
  let location = new URL(url);
  for (let hop = 0; hop <= 4; hop++) {
    if (location.origin !== "https://thefusebase.com" || !location.pathname.startsWith("/guides/") ||
        location.username || location.password) {
      throw new Error("Expected a public FuseBase guide URL.");
    }
    const response = await fetch(location, {
      signal, redirect: "manual", headers: { "User-Agent": "FuseBase-Guide-Scraper/1.0", Accept: "text/html" },
    });
    if (response.ok) return readBoundedText(response, 8 * 1024 * 1024);
    await response.body?.cancel().catch(() => {});
    const redirect = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !redirect) {
      throw new Error(`HTTP ${response.status} while downloading a guide.`);
    }
    location = new URL(redirect, location);
  }
  throw new Error("Too many redirects while downloading a guide.");
}
