import { describe, expect, it } from "vitest";
import { createGuideConverter, guideArticle, guideLinks } from "../../src/guide-html.js";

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

  it("selects the current article body without the page header, sidebar or lightbox", () => {
    const { title, html } = guideArticle(`<main><article>
      <a href="/guides/">Back to guides</a><header><h1>My article</h1><p>Guide details</p></header>
      <aside>In this guide</aside><div class="guide-body rounded"><p>Steps</p><pre><code>ls</code></pre></div>
      <div class="guide-lightbox">Next image</div></article></main>`);
    expect(title).toBe("My article");
    expect(html).toBe("<p>Steps</p><pre><code>ls</code></pre>");
  });

  it("keeps the flat CLI guide introduction and code without duplicate labels or navigation", () => {
    const { title, html } = guideArticle(`<main><astro-island><div class="hero-wash">
      <a href="/guides/">Back to guides</a><p>Installing</p><h1>Installing</h1><p>Start here</p></div>
      <section><h2>Steps</h2><button>Copy</button><pre><code>install</code></pre></section>
      <aside>On this page</aside><a href="/guides/">Back to guides</a></astro-island></main>`);
    expect(title).toBe("Installing");
    expect(html).toContain("<p>Start here</p>");
    expect(html).toContain("<pre><code>install</code></pre>");
    expect(html).not.toMatch(/Back to guides|Installing|On this page|Copy/);
  });

  it("keeps the custom CLI tutorial introduction, list and code examples clean", () => {
    const { html } = guideArticle(`<article><a href="/guides/apps/">Back to Apps</a>
      <header><p>Apps</p><h1>Setup</h1><p>Start here</p><div>Read time</div></header>
      <aside><h2>On this page</h2></aside><section><ol><li>1. First</li><li>2. Next</li></ol>
      <code>site<a href="https://example.org">.org</a></code><aside>Important advice</aside></section></article>`);
    const markdown = createGuideConverter().turndown(html);
    expect(markdown).not.toMatch(/Back to|Read time|On this page|Apps|Setup/);
    expect(markdown).toContain("Start here");
    expect(markdown).toMatch(/1\. +First\n2\. +Next/);
    expect(markdown).toContain("`site.org`");
    expect(markdown).toContain("Important advice");
  });

  it("keeps public tables, media, captions and relative article links usable offline", () => {
    const { html } = guideArticle(`<div class="guide-body">
      <table><tr><th></th><th>Role</th></tr><tr><td>Gate</td><td>Read | write</td></tr></table>
      <a href="../help/">Help</a><a href="#intro">Here</a><img data-src="/asset.png" alt="Asset">
      <video src="/video.mp4"><track kind="captions" src="./captions.vtt"></video>
      <audio><source src="/audio.mp3"></audio><iframe src="//example.org/watch"></iframe>
    </div>`, "https://thefusebase.com/guides/basics/start/");
    const markdown = createGuideConverter().turndown(html);
    expect(markdown).toContain("|  | Role |\n| --- | --- |\n| Gate | Read \\| write |");
    expect(markdown).toContain("[Help](https://thefusebase.com/guides/basics/help/)");
    expect(markdown).toContain("[Here](#intro)");
    expect(markdown).toContain("![Asset](https://thefusebase.com/asset.png)");
    expect(markdown).toContain("[Video](https://thefusebase.com/video.mp4)");
    expect(markdown).toContain("[Captions](https://thefusebase.com/guides/basics/start/captions.vtt)");
    expect(markdown).toContain("[Audio](https://thefusebase.com/audio.mp3)");
    expect(markdown).toContain("[Embedded content](https://example.org/watch)");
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
