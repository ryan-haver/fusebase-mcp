import { mkdirSync, writeFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGuideContent, guidesAvailable, listGuideSections, searchGuides } from "../../src/guide-loader.js";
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
