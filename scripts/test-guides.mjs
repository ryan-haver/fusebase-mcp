// Verify an existing guide download end to end. This check never starts the downloader.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { guidesDir, loadGuideIndex, listGuideSections } from "../dist/guide-loader.js";

const articles = loadGuideIndex();
assert(articles.length, "Run npm run guides:fetch first, or select an existing download with FUSEBASE_GUIDES_DIR.");
const manifest = readFileSync(join(guidesDir(), "index.md"), "utf8");
const paths = Array.from(manifest.matchAll(/^- \[.+\]\(([^()]+\.md)\)\r?$/gm), m => m[1].replaceAll("\\", "/"));
assert.deepEqual(articles.map(a => a.relativePath).sort(), paths.sort(), "Guide files and downloaded index differ.");
const sections = listGuideSections(articles);
const ref = { type: "ref/resource", uri: "fusebase://guides/{section}/{slug}" };

for (const mode of ["auto", "legacy"]) {
  const client = new Client({ name: "guide-check", version: "1" }, { versionNegotiation: { mode } });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")],
    env: { FUSEBASE_NO_DOTENV: "1", FUSEBASE_GUIDES_DIR: guidesDir(), FUSEBASE_TOOLS: "all",
      FUSEBASE_DATA_DIR: resolve(process.env.FUSEBASE_TEST_ARTIFACT_DIR || "scratch", "guide-check") },
  });
  let chunks = 0, urls = 0, bytes = 0;
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError && result.structuredContent, name + " failed");
    return result;
  }
  try {
    await client.connect(transport);
    const protocol = client.getNegotiatedProtocolVersion();
    assert.equal(protocol, mode === "auto" ? "2026-07-28" : "2025-11-25");
    const listing = (await call("list_guide_sections")).structuredContent;
    assert.equal(listing.total_guides, paths.length);
    assert.deepEqual(listing.sections, sections);
    const index = (await client.readResource({ uri: "fusebase://guides/index" })).contents[0].text;
    for (const { name: section, count } of sections) {
      const { completion } = await client.complete({
        ref, argument: { name: "slug", value: "" }, context: { arguments: { section } },
      });
      const slugs = new Set(articles.filter(a => a.section === section).map(a => a.slug));
      assert.equal(new Set(completion.values).size, Math.min(count, 100), section);
      assert(completion.values.every(slug => slugs.has(slug)), section);
    }
    for (const { section, slug, relativePath, absolutePath, url } of articles) {
      const uri = "fusebase://guides/" + section + "/" + slug;
      assert(index.includes("](" + uri + ")"), relativePath);
      if (url) urls++;
      for (const query of [relativePath, uri, ...(url ? [url] : [])]) {
        const result = await call("search_guides", { query, includeLinks: true });
        const meta = result.structuredContent;
        assert.equal(meta.total, 1, query);
        assert.equal(meta.results[0].path, relativePath);
        assert(result.content.some(v => v.type === "resource_link" && v.uri === uri && v.mimeType === "text/markdown"), query);
      }
      const exact = await call("search_guides", { query: slug, limit: 1 });
      assert.equal(exact.structuredContent.results[0].slug, slug);
      const source = readFileSync(absolutePath);
      bytes += source.length;
      const hash = createHash("sha256").update(source).digest("hex");
      const resource = (await client.readResource({ uri })).contents[0];
      assert.equal(resource.uri, uri);
      assert.equal(resource.mimeType, "text/markdown");
      assert(Buffer.from(resource.text).equals(source), relativePath);
      let offset = 0;
      const digest = createHash("sha256");
      do {
        const part = await call("get_guide", { section, slug, maxLength: 4096, offset, ...(offset ? { contentHash: hash } : {}) });
        const { contentHash, nextOffset, totalLength } = part.structuredContent;
        assert.equal(contentHash, hash, relativePath);
        const text = part.content[0].text;
        const next = offset + Array.from(text).length;
        assert(next > offset && next <= totalLength, relativePath);
        assert.equal(nextOffset, next === totalLength ? null : next, relativePath);
        digest.update(text);
        offset = nextOffset;
        chunks++;
      } while (offset !== null);
      assert.equal(digest.digest("hex"), hash, relativePath);
    }
    console.log({ protocol, sections: sections.length, articles: paths.length, urls, chunks, bytes });
  } finally {
    await client.close();
  }
}
