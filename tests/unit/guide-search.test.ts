import { mkdirSync, writeFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGuideContent, guidesAvailable, listGuideSections, searchGuidePage, searchGuides } from "../../src/guide-loader.js";
import { downloadArticle, guideFlags, guideHash } from "../../src/guide-download.js";
import { startServer } from "./helpers/server.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("offline guide corpus", () => {
  let root: string, dir: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "fusebase-docs-"));
    dir = join(root, "guides");
    mkdirSync(join(dir, "basics"), { recursive: true });
    vi.stubEnv("FUSEBASE_GUIDES_DIR", dir);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("refreshes when the guides directory, index or article changes", () => {
    expect(guidesAvailable()).toBe(false);
    const article = join(dir, "basics", "article.md");
    writeFileSync(article, "# Databases\n\nPreview your changes.");
    expect(searchGuides("preview changes")[0].title).toBe("Databases");
    writeFileSync(join(dir, "index.md"), "## basics (1)\n- [Updated title](basics/article.md)\n- [Bad](../extra.md)");
    expect(searchGuides("title")[0].title).toBe("Updated title");
    writeFileSync(article, "# New article\nSpace for revised content");
    expect(searchGuides("preview")).toHaveLength(0);
    expect(searchGuides("revised")).toHaveLength(1);
    vi.stubEnv("FUSEBASE_GUIDES_DIR", join(root, "empty"));
    expect(listGuideSections()).toEqual([]);
  });

  it("ignores empty, malformed and unrelated files while matching by section", () => {
    for (const filename of ["_invalid.md", "example.html", "empty.md", "intro.md"]) {
      writeFileSync(join(dir, "basics", filename), filename === "empty.md" ? "" : "# Welcome");
    }
    expect(searchGuides(" -- __ ")).toEqual([]);
    expect(searchGuides("basics").map(entry => entry.slug)).toEqual(["intro"]);
  });

  it("ignores linked sections and paths outside the corpus", () => {
    const sibling = join(root, "other");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "foo.md"), "not in the corpus");
    symlinkSync(sibling, join(dir, "linked"), "junction");
    writeFileSync(join(dir, "index.md"), "## other (1)\n- [Out](../other/foo.md)\n");
    expect(getGuideContent("linked", "foo")).toBeNull();
    expect(guidesAvailable()).toBe(false);
  });

  it("returns navigable article links only when requested and permitted", async () => {
    writeFileSync(join(dir, "basics", "pages.md"), "# Pages\nSearch and read");
    const s = await startServer();
    try {
      const call = (includeLinks: boolean) => s.mcp.callTool({ name: "search_guides", arguments: { query: "Pages", includeLinks } });
      expect((await call(false)).content).toHaveLength(1);
      const result = await call(true);
      const uri = "fusebase://guides/basics/pages";
      expect(result.content[1]).toMatchObject({ type: "resource_link", uri });
      expect((await s.mcp.readResource({ uri })).contents[0]).toMatchObject({ text: expect.stringContaining("Search and read") });
    } finally { await s.close(); }
  });

  it("keeps an encoded guide slug identical in search, the index and the resource reader", async () => {
    const slug = "management-of-visib%d1%96lity-status-for-portal-pages";
    const uri = "fusebase://guides/basics/" + slug;
    const body = "# Portal visibility\nManage published pages.";
    writeFileSync(join(dir, "basics", slug + ".md"), body);
    const s = await startServer();
    try {
      const result = await s.mcp.callTool({ name: "search_guides", arguments: { query: "portal visibility", includeLinks: true } });
      expect(result.content[1]).toMatchObject({ type: "resource_link", uri, mimeType: "text/markdown" });
      expect((await s.mcp.readResource({ uri: "fusebase://guides/index" })).contents[0]).toMatchObject({ text: expect.stringContaining("(" + uri + ")") });
      expect((await s.mcp.readResource({ uri })).contents[0]).toMatchObject({ uri, text: body });
      expect(searchGuides(slug)[0]?.slug).toBe(slug);
    } finally { await s.close(); }
  });

  it("puts exact slugs and titles ahead of partial matches with stable paging", () => {
    writeFileSync(join(dir, "basics", "mcp.md"), "# Connect a client\nA quick guide.");
    writeFileSync(join(dir, "basics", "a.md"), "# MCP configuration\nConnect.");
    writeFileSync(join(dir, "basics", "b.md"), "# MCP\nReference.");
    expect(searchGuides("MCP").map(g => g.slug)).toEqual(["mcp", "b", "a"]);
    expect(searchGuides("MCP configuration", 1)[0].slug).toBe("a");
    expect(searchGuidePage("mcp.md", 1, 1)).toMatchObject({ total: 3, nextOffset: 2, results: [{ slug: "b" }] });
  });

  it("finds a saved guide by path or official URL without contacting the network", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    mkdirSync(join(dir, "general"));
    writeFileSync(join(dir, "general", "mcp.md"), "# Overview");
    writeFileSync(join(dir, "basics", "mcp.md"), "# Installation\nA/B testing");
    expect(searchGuides("A/B").map(g => g.relativePath)).toEqual(["basics/mcp.md"]);
    for (const query of ["basics/mcp", "basics/mcp.md", "fusebase://guides/basics/mcp", "https://thefusebase.com/guides/basics/mcp/?ref=docs#client"]) {
      expect(searchGuides(query).map(g => g.relativePath)).toEqual(["basics/mcp.md"]);
    }
    expect(searchGuides("https://thefusebase.com/guides/mcp/").map(g => g.relativePath)).toEqual(["general/mcp.md"]);
    expect(searchGuidePage("fusebase://guides/basics/mcp", 1, 1)).toMatchObject({ total: 1, nextOffset: null, results: [] });
    expect(searchGuides("https://example.org/guides/mcp/")).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("looks up a pasted link with a long fragment and returns the matching guide link", async () => {
    writeFileSync(join(dir, "basics", "page.md"), "# First page");
    const s = await startServer();
    try {
      const query = "https://thefusebase.com/guides/basics/page/#" + "heading-".repeat(30);
      const result = await s.mcp.callTool({ name: "search_guides", arguments: { query, includeLinks: true } });
      expect(result.structuredContent).toMatchObject({ count: 1, total: 1, results: [{ path: "basics/page.md" }] });
      expect(result.content[1]).toMatchObject({ type: "resource_link", uri: "fusebase://guides/basics/page" });
    } finally { await s.close(); }
  });

  it("does not substitute a page mentioning a missing guide for the requested article", () => {
    const url = "https://thefusebase.com/guides/basics/missing/";
    const uri = "fusebase://guides/basics/missing";
    writeFileSync(join(dir, "basics", "links.md"), "# Links\n" + url + " " + uri);
    expect(searchGuides(url)).toEqual([]);
    expect(searchGuides(uri)).toEqual([]);
  });

  it("centers excerpts on the match after long Markdown separators", () => {
    writeFileSync(join(dir, "basics", "table.md"), "# Data\n|" + "-".repeat(300) + "|\nA billing-cycle example");
    expect(searchGuides("billing cycle")[0].snippet).toContain("billing-cycle");
  });

  it("maps the first normalized match and expanded lowercase letters to the original excerpt", () => {
    writeFileSync(join(dir, "basics", "example.md"), "_".repeat(300) + "billing " + "İ".repeat(160) + "marker");
    expect(searchGuides("billing")[0].snippet).toContain("billing");
    expect(searchGuides("marker")[0].snippet).toContain("marker");
    expect(searchGuides("basics/example.md")[0].snippet).toMatch(/^_{220}…$/);
  });

  it("counts cached articles and returns sections alphabetically", () => {
    mkdirSync(join(dir, "advanced"));
    writeFileSync(join(dir, "advanced", "links.md"), "# Links");
    writeFileSync(join(dir, "basics", "start.md"), "# Start");
    writeFileSync(join(dir, "basics", "pages.md"), "# Pages");
    expect(listGuideSections()).toEqual([{ name: "advanced", count: 1 }, { name: "basics", count: 2 }]);
  });

  it("keeps Unicode characters intact at excerpt boundaries", () => {
    writeFileSync(join(dir, "basics", "emoji.md"), "# Emoji\n" + "a".repeat(211) + "📄" + "b".repeat(69) + "marker");
    for (const query of ["emoji", "marker"]) {
      const snippet = searchGuides(query)[0].snippet;
      expect(snippet).toBe(Buffer.from(snippet).toString());
      expect(snippet).toContain("📄");
    }
  });

  it("does not split an emoji when shortening titles for the catalog or links", async () => {
    const first = "a".repeat(127);
    const title = first + "📄" + "b".repeat(382) + "📄";
    writeFileSync(join(dir, "basics", "titles.md"), "# " + title);
    const s = await startServer();
    try {
      const response = await s.mcp.callTool({ name: "search_guides", arguments: { query: "titles", includeLinks: true } });
      expect(response.structuredContent).toMatchObject({ results: [{ title: title.slice(0, -2) }] });
      expect(response.content[1]).toMatchObject({ type: "resource_link", name: first });
    } finally { await s.close(); }
  });

  it("completes only local guide names and uses the supplied section", async () => {
    const s = await startServer();
    const ref = { type: "ref/resource" as const, uri: "fusebase://guides/{section}/{slug}" };
    const complete = (name: string, value: string, section = "") =>
      s.mcp.complete({ ref, argument: { name, value }, context: { arguments: { section } } }).then(r => r.completion);
    try {
      expect((await complete("section", "")).values).toEqual([]);
      mkdirSync(join(dir, "billing"));
      for (const file of ["basics/gate", "basics/guides", "billing/guides", "billing/groups"]) {
        writeFileSync(join(dir, file + ".md"), "# Title");
      }
      expect((await complete("section", "B")).values).toEqual(["basics", "billing"]);
      expect((await complete("slug", "g")).values).toEqual(["gate", "groups", "guides"]);
      expect((await complete("slug", "GU", "basics")).values).toEqual(["guides"]);
      expect((await complete("slug", "", "billing")).values).toEqual(["groups", "guides"]);
      expect((await complete("slug", "", "unknown")).values).toEqual([]);
      for (let i = 0; i < 102; i++) writeFileSync(join(dir, "basics", "part-" + i + ".md"), "# Test");
      const many = await complete("slug", "part-", "basics");
      expect(many).toMatchObject({ total: 102, hasMore: true });
      expect(many.values).toHaveLength(100);
    } finally { await s.close(); }
  });

  it("pages through the exact guide source and detects a local edit", async () => {
    const s = await startServer();
    const guide = join(dir, "basics", "test.md");
    const args = { section: "basics", slug: "test" };
    try {
      writeFileSync(guide, "# 🌍\nHello");
      const result = await s.mcp.callTool({ name: "get_guide", arguments: { ...args, maxLength: 3 } });
      expect(result.content).toMatchObject([{ text: "# 🌍" }, { text: expect.stringContaining('"nextOffset":3') }]);
      expect(result.structuredContent).toMatchObject({ ...args, format: "markdown", nextOffset: 3, totalLength: 9 });
      const contentHash = (result.structuredContent as { contentHash: string }).contentHash;
      const next = { ...args, contentHash, offset: 3 };
      expect((await s.callText("get_guide", next)).text).toBe("\nHello");
      writeFileSync(guide, "# Changed");
      expect(await s.callText("get_guide", next)).toMatchObject({ isError: true, text: expect.stringMatching(/restart/i) });
    } finally { await s.close(); }
  });

  it("ranks titles ahead of body text and exposes only relative paths, official URLs and excerpts", async () => {
    const s = await startServer();
    try {
      expect((await s.callText("search_guides", { query: "Gate" })).isError).toBe(true);
      writeFileSync(join(dir, "basics", "read.md"), "# Reading notes\nLearn about the Gate connector here.");
      const url = "https://thefusebase.com/guides/basics/gate/";
      writeFileSync(join(dir, "basics", "gate.md"), `---\ntitle: "Gate connector"\nurl: "${url}"\n---\n${"text ".repeat(100)}`);
      const result = await s.mcp.callTool({ name: "search_guides", arguments: { query: "Gate connector", limit: 1 } });
      expect(result.structuredContent).toMatchObject({
        count: 1, total: 2, nextOffset: 1, results: [{ title: "Gate connector", path: "basics/gate.md", url }],
      });
      expect(JSON.stringify(result)).not.toContain("absolutePath");
      const next = await s.callText("search_guides", { query: "Gate connector", limit: 1, offset: 1 });
      expect(JSON.parse(next.text)).toMatchObject({ nextOffset: null, results: [{ slug: "read", snippet: expect.stringContaining("connector") }] });
      expect((await s.callText("get_guide", { section: "basics", slug: "unknown" })).isError).toBe(true);
      expect((await s.callText("get_guide", { section: "basics", slug: "gate" })).text).toContain("text text");
      expect(JSON.parse((await s.callText("list_guide_sections")).text)).toEqual({ total_guides: 2, sections: [{ name: "basics", count: 2 }] });
    } finally { await s.close(); }
  });
});

describe("guide downloader", () => {
  it("detects article edits independently of scrape time and line endings", () => {
    const original = '---\ntitle: "Test"\nurl: "url"\nsection: "basics"\nlastScraped: "yesterday"\n---\nlastScraped: "body"';
    expect(guideHash(original)).toBe(guideHash(original.replace("yesterday", "today").replaceAll("\n", "\r\n")));
    expect(guideHash(original)).not.toBe(guideHash(original.replace("body", "content")));
    expect(guideHash(original)).not.toBe(guideHash(original.replace("Test", "New")));
  });

  it("requires explicit notebook setup", () => {
    expect(guideFlags([]).notebook).toBeUndefined();
    expect(guideFlags(["--force", "--sync-nlm", "abc-123"])).toMatchObject({ force: true, notebook: "abc-123" });
    expect(() => guideFlags(["--sync-nlm"])).toThrow();
    expect(() => guideFlags(["--sync-nlm", "two names"])).toThrow();
  });

  it("only follows redirects within official guides and bounds the response", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 302, headers: { location: "/guides/real/" } }))
      .mockResolvedValueOnce(new Response("Hello"))
      .mockResolvedValueOnce(new Response("", { status: 301, headers: { location: "https://other.invalid/" } }))
      .mockResolvedValueOnce(new Response("", { headers: { "content-length": String(9 * 1024 * 1024) } }));
    vi.stubGlobal("fetch", fetch);
    const url = "https://thefusebase.com/guides/example/";
    await expect(downloadArticle(url)).resolves.toBe("Hello");
    await expect(downloadArticle(url)).rejects.toThrow("public FuseBase guide");
    await expect(downloadArticle(url)).rejects.toThrow("exceeds");
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
