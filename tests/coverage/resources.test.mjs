import assert from "node:assert/strict";
import { it, vi, afterEach } from "vitest";
import { open } from "./protocol.mjs";
import { createFusebaseServer } from "../../src/server.js";
import { registerResources } from "../../src/resources.js";
import { suggestions } from "../../src/completion.js";
import { createAppPage } from "../../src/app-page.js";
import { createGuideConverter, guideArticle } from "../../src/guide-html.js";
import { getGuideContent, guideSuggestions, loadGuideIndex, GUIDES_MISSING } from "../../src/guide-loader.js";
import { scratch } from "./scratch.mjs";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
const stubs = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), unavailable: false, article: "", folder: "" }));
vi.mock("node:fs/promises", async (load) => {
  const actual = await load();
  return {
    ...actual,
    readFile: (path, ...args) =>
      path?.href?.endsWith("/dist/tool-explorer.html") ? stubs.read() : actual.readFile(path, ...args),
  };
});
vi.mock("node:fs", async (load) => {
  const fs = await load();
  return {
    ...fs,
    readFileSync: (path, ...args) => {
      if (path === stubs.article && stubs.unavailable) throw Error("changed");
      return fs.readFileSync(path, ...args);
    },
    readdirSync: (path, ...args) => {
      if (path === stubs.folder && stubs.unavailable) throw Error("unavailable");
      if (path === stubs.folder && stubs.entries) return stubs.entries;
      return fs.readdirSync(path, ...args);
    },
  };
});
vi.mock("../../src/yjs-ws-writer.js", () => ({ writeContentViaWebSocket: stubs.write }));
const root = scratch("resources");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  stubs.unavailable = false;
  stubs.entries = undefined;
});
for (const mode of ["legacy", "auto"])
  it(mode + " completes prompt fields, reads the portal resource, and bounds optional assistant state", async () => {
    const getAiAssistantState = vi
      .fn()
      .mockResolvedValueOnce({ label: "QA marker", extra: "x".repeat(2000) + "tail-marker" })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(Error("private error"));
    const listPortalClients = vi.fn(async () => [{ userId: 1 }]);
    const session = await open(mode, { buildClient: () => ({ getAiAssistantState, listPortalClients }) });
    const { client } = session;
    try {
      for (const [prompt, name, value, expected] of [
        ["design-automation-workflow", "triggerType", "web", "webhook"],
        ["build-hosted-app", "appType", "por", "portal widget"],
        ["workspace-activity-digest", "timeWindow", "last 3", "Last 30 days"],
      ]) {
        const { completion } = await client.complete({
          ref: { type: "ref/prompt", name: prompt },
          argument: { name, value },
        });
        assert.deepEqual(completion.values, [expected]);
      }
      assert.deepEqual(suggestions(["a"], "a".repeat(256)), []);
      const item = await client.readResource({ uri: "fusebase://portals/demo/clients" });
      assert.deepEqual(JSON.parse(item.contents[0].text), [{ userId: 1 }]);
      assert.deepEqual(listPortalClients.mock.calls, [["demo"]]);
      for (let n = 0; n < 3; n++) {
        const prompt = await client.getPrompt({
          name: "configure-ai-persona",
          arguments: { personaName: "QA", specialization: "Tests", targetAudience: "Operators", workspaceId: "w" },
        });
        const text = prompt.messages[0].content.text;
        assert.match(text, /Operators/);
        assert.equal(text.includes("QA marker"), n === 0);
        assert.doesNotMatch(text, /tail-marker|private error/);
      }
      assert.deepEqual(getAiAssistantState.mock.calls, [["w"], ["w"], ["w"]]);
    } finally {
      await session.close();
    }
  });
it("carries optional project details into prompts without starting any service", async () => {
  const session = await open("auto");
  try {
    for (const [name, args, details] of [
      ["create-sop", { title: "Release", scope: "Preview", role: "Reviewer" }, ["Preview", "Reviewer"]],
      ["design-automation-workflow", { goal: "QA", triggerType: "webhook" }, ["webhook"]],
      ["build-hosted-app", { appName: "Widget", appType: "CRM viewer" }, ["CRM viewer"]],
      ["build-event-bridge", { sourceService: "Demo", targetEntity: "Record", eventType: "qa-event" }, ["qa-event"]],
      ["orchestrate-multi-agent-swarm", { objective: "Review", availableRoles: "qa-role" }, ["qa-role"]],
      [
        "portal-embedded-app",
        { appName: "Portal", features: "QA report", portalDomain: "client.invalid" },
        ["QA report", "client.invalid"],
      ],
      ["fullstack-app-architecture", { appName: "Explorer", sidecars: "fixture-cache" }, ["fixture-cache"]],
    ]) {
      const prompt = await session.client.getPrompt({ name, arguments: args });
      for (const detail of details)
        assert(prompt.messages[0].content.text.includes(detail), name + " omitted " + detail);
    }
    assert.equal(session.upstream, 0);
  } finally {
    await session.close();
  }
});

it("keeps activity, tag and portal context useful when optional upstream data is sparse", async () => {
  const upstream = {
    getCookie: () => "fixture",
    getTaskCount: async () => ({ count: 0 }),
    getActivityStream: async () => ({ message: "activity marker" }),
    getRecentPages: vi
      .fn()
      .mockResolvedValueOnce([{ id: "p", title: "Recent" }])
      .mockRejectedValueOnce(Error("private marker")),
    listPages: vi
      .fn()
      .mockResolvedValueOnce({ items: [{ globalId: "p" }] })
      .mockResolvedValueOnce({}),
    getTags: vi
      .fn()
      .mockResolvedValueOnce({ tags: ["Text", { title: "Title" }, { name: "Name" }, { tag: "Tag" }] })
      .mockRejectedValueOnce(Error("private marker")),
    getPageContent: async () => "Page content",
  };
  const session = await open("legacy", { buildClient: () => upstream });
  const prompt = async (name, args) =>
    (await session.client.getPrompt({ name, arguments: { workspaceId: "w", ...args } })).messages[0].content.text;
  try {
    for (let i = 0; i < 2; i++) {
      const activity = await prompt("workspace-activity-digest", { timeWindow: "This morning" });
      assert.match(activity, /This morning/);
      assert.match(activity, /activity marker/);
      assert.match(activity, /dates is 0/);
      assert.equal(activity.includes('Recent" (p)'), i === 0);
      const portal = await prompt("launch-client-portal", {
        portalName: "Example",
        clientCompany: "Client",
        customDomain: "portal.invalid",
      });
      assert.match(portal, /portal.invalid/);
      assert.equal(portal.includes("Untitled"), i === 0);
      const audit = await prompt("audit-page-governance", { pageId: "p" });
      assert.match(audit, /Page content/);
      assert.equal(audit.includes("Text, Title, Name, Tag"), i === 0);
      assert.doesNotMatch(activity + portal + audit, /private marker/);
    }
  } finally {
    await session.close();
  }
});

it("rejects missing and repeated resource identifiers before looking up a guide", async () => {
  const callbacks = new Map();
  const server = { registerResource: (name, _uri, _meta, handler) => callbacks.set(name, handler) };
  const provider = vi.fn();
  registerResources(server, provider);
  const read = callbacks.get("guide-content");
  for (const section of ["", ["first", "second"]]) {
    await assert.rejects(
      read(new URL("fusebase://guides/basics/sample"), { section, slug: "sample" }),
      /one identifier/,
    );
  }
  assert.equal(provider.mock.calls.length, 0);
});

it("reloads missing app assets after a successful rebuild and handles unavailable guide indexes", async () => {
  vi.stubEnv("FUSEBASE_GUIDES_DIR", join(root, "empty"));
  const session = await open("auto");
  const read = (uri) => session.client.readResource({ uri });
  try {
    stubs.read.mockRejectedValueOnce(Error("ENOENT")).mockResolvedValueOnce("offline app");
    const uri = "ui://fusebase/tool-explorer.html";
    await assert.rejects(read(uri), /npm run build/);
    assert.equal((await read(uri)).contents[0].text, "offline app");
    assert.equal((await read(uri)).contents[0].text, "offline app");
    assert.equal(stubs.read.mock.calls.length, 2);
    assert.equal((await read("fusebase://guides/index")).contents[0].text, GUIDES_MISSING);
    await assert.rejects(read("fusebase://guides/basics/sample"), /guide/i);
  } finally {
    await session.close();
  }
});
it("groups guide links by section and returns a missing task description as null", async () => {
  const path = join(root, "multi");
  vi.stubEnv("FUSEBASE_GUIDES_DIR", path);
  for (const section of ["basics", "other"]) {
    mkdirSync(join(path, section), { recursive: true });
    writeFileSync(join(path, section, "sample.md"), "# Article " + section);
  }
  const session = await open("auto", { buildClient: () => ({ getTaskDescription: async () => null }) });
  const read = (uri) => session.client.readResource({ uri });
  try {
    const index = (await read("fusebase://guides/index")).contents[0].text;
    assert.equal(index.split("fusebase://guides/").length - 1, 2);
    assert.match(index, /basics\/sample/);
    assert.match(index, /other\/sample/);
    await assert.rejects(read("fusebase://guides/basics/missing"), /Guide not found/);
    const task = await read("fusebase://workspaces/w/tasks/t/description");
    assert.deepEqual(JSON.parse(task.contents[0].text), { workspaceId: "w", taskId: "t", description: null });
  } finally {
    await session.close();
  }
});

it("does not serve a cached article during a failed refresh", () => {
  vi.stubEnv("FUSEBASE_GUIDES_DIR", root);
  const folder = join(root, "basics");
  const article = join(folder, "sample.md");
  mkdirSync(folder);
  writeFileSync(article, "# Original");
  assert.equal(loadGuideIndex().length, 1);
  stubs.article = article;
  stubs.unavailable = true;
  writeFileSync(article, "# New content here");
  assert.equal(getGuideContent("basics", "sample"), null);
  assert.deepEqual(loadGuideIndex(), []);
  stubs.folder = root;
  assert.deepEqual(guideSuggestions("slug", ""), []);
  assert.deepEqual(loadGuideIndex(), []);
  stubs.unavailable = false;
  assert.equal(getGuideContent("basics", "sample"), "# New content here");
});
it("limits autocompletion to 4096 files even in a large offline collection", () => {
  const base = join(root, "large");
  const folder = join(base, "basics");
  mkdirSync(folder, { recursive: true });
  for (const slug of ["sample", "past-limit"]) writeFileSync(join(folder, slug + ".md"), "QA");
  vi.stubEnv("FUSEBASE_GUIDES_DIR", base);
  stubs.folder = folder;
  const sample = { isFile: () => true, name: "sample.md" };
  stubs.entries = [...Array(4096).fill(sample), { ...sample, name: "past-limit.md" }];
  assert.deepEqual(guideSuggestions("slug", "past"), []);
  stubs.entries.shift();
  assert.deepEqual(guideSuggestions("slug", "past"), ["past-limit"]);
});
it("preserves figure content and discards malformed guide links", () => {
  const entry = guideArticle(
    '<article><figure><figcaption>Summary</figcaption><a href="https://[">Broken</a></figure></article>',
    "https://thefusebase.com/guides/basics/demo/",
  );
  const text = createGuideConverter().turndown(entry.html);
  assert.match(text, /Summary/);
  assert.match(text, /Broken/);
  assert.doesNotMatch(text, /https:/);
});
it("retains media fallback text and captions without producing links for missing sources", () => {
  const td = createGuideConverter();
  const html =
    '<article><audio><source src="/audio.ogg"><track src="/en.vtt"><track src=""></audio>' +
    '<video>Video unavailable</video><img data-src="/picture.png"><img alt="No source"><iframe></iframe>' +
    '<a href="https://user@example.invalid/file">No credentials</a></article>';
  const page = guideArticle(html, "https://thefusebase.com/guides/basics/demo/");
  const md = td.turndown(page.html);
  assert.match(md, /\[Audio\].+audio.ogg/);
  assert.match(md, /\[Captions\].+en.vtt/);
  assert.match(md, /Video unavailable/);
  assert.match(md, /picture.png/);
  assert.doesNotMatch(md, /user@|Embedded content|\]\(\)/);
});

it("checks editor availability before app creation and keeps the created ID on a partial write", async () => {
  const createPage = vi.fn(async () => ({ globalId: "p", workspaceId: "w", title: "QA" }));
  const args = {
    workspaceId: "w",
    title: "QA",
    appUrl: "https://example.invalid",
    description: "## Notes",
    folderId: "f",
  };
  const client = { host: "example.invalid", getCookie: () => "", createPage };
  await assert.rejects(createAppPage(client, args), /session cookie/);
  assert.equal(createPage.mock.calls.length, 0);
  client.getCookie = () => "synthetic";
  stubs.write.mockResolvedValueOnce({ success: false });
  const result = await createAppPage(client, args);
  assert.equal(result.id, "p");
  assert.match(result.error, /unconfirmed/);
  assert.match(result.recovery, /Read it/);
  assert.deepEqual(createPage.mock.calls, [["w", "QA", "f"]]);
  assert.deepEqual(
    stubs.write.mock.calls[0][4].map((b) => b.type),
    ["heading", "remote-frame"],
  );
});
it("offers programmatic tier changes and direct catalog notifications", async () => {
  const ctx = createFusebaseServer({
    buildClient() {
      throw Error("no service");
    },
  });
  assert.equal(ctx.catalog.status().activeTools, 36);
  ctx.enableExtendedTools();
  assert.equal(ctx.catalog.status().activeTools, 200);
  ctx.server.sendToolListChanged();
  await ctx.server.close();
});
