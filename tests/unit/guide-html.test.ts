import { describe, expect, it } from "vitest";
import { guideArticle, guideLinks } from "../../src/guide-html.js";

describe("public guide HTML", () => {
  it("discovers canonical article links in order, excluding categories, duplicates and other domains", () => {
    const links = guideLinks(`<a href="/guides/portal">Index</a>
      <a href="/guides/portal/start?ref=nav&amp;goto=one">Get started</a>
      <a href="https://thefusebase.com/guides/mcp/">MCP</a>
      <a href="/guides/portal/start/#again">Repeat</a>
      <a href="/guides/extra/path/deep">Unexpected</a>
      <a href="https://example.org/guides/other">Other</a>`, ["https://thefusebase.com/guides/portal"]);
    expect(links).toEqual([
      { url: "https://thefusebase.com/guides/portal/start/", section: "portal", slug: "start" },
      { url: "https://thefusebase.com/guides/mcp/", section: "general", slug: "mcp" },
    ]);
  });

  it("prefers the BetterDocs header and content, preserving article markup and removing navigation", () => {
    const { title, html } = guideArticle(`<title>Ignored</title><h1>Theme</h1><main>
      <header class="a betterdocs-entry-header"><div><h1>Pages <b>&amp; files</b></h1></div></header>
      <article class="entry-content">Wrong article
        <div class="betterdocs-content post"><div><div class="betterdocs-toc">Index</div>
        <pre><code>&lt;item&gt;</code></pre><a href="/help">Details</a><script>ignore()</script>
        <table><tr><td>Example</td></tr></table><iframe src="https://example.org/"></iframe>
        <aside class="nested betterdocs-entry-footer">Feedback</aside></div></div>
      </article></main>`);
    expect(title).toBe("Pages & files");
    expect(html).toContain("<code>&lt;item&gt;</code>");
    expect(html).toContain('<a href="/help">Details</a>');
    expect(html).toContain("<td>Example</td>");
    expect(html).toContain('<iframe src="https://example.org/">');
    expect(html).not.toMatch(/Feedback|Index|ignore|Theme|Wrong article/);
  });

  it.each([
    ['<h1>Doc</h1><main>site<article>content</article></main>', 'Doc'],
    ['<title>Doc – FuseBase help</title><article>site<p class="post-content">content</p></article>', 'Doc'],
    ['<nav>site</nav><main>content</main>', 'Untitled'],
    ['<style>body{}</style><header>site</header>content<footer>other</footer>', 'Untitled'],
    ['<main><div class="entry-content">content</div><div class="entry-content">later</div></main>', 'Untitled'],
  ])("extracts one fallback article from %s", (page, title) => {
    expect(guideArticle(page)).toEqual({ title, html: "content" });
  });
});
