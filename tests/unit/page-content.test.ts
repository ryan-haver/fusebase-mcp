import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { validateBlocks } from "../../src/content-validation.js";
import { prepareGateContent } from "../../src/gate-content.js";
import { pageWindow } from "../../src/tools/text-window.js";
import { pageContentHash } from "../../src/content-hash.js";
import { isReadOperation } from "../../src/tool-effects.js";
import { fakeClient, startServer } from "./helpers/server.js";

let session: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
  vi.restoreAllMocks();
});

const ids = { workspaceId: "ws", pageId: "p" };
const v3 = { ...ids, contentVersion: "markdown_v3" };
const note = { globalId: "p", title: "Notes", markdown: "# Hello\n<code>example</code>", revision: 2 };

async function gate() {
  const gateBridge = new FusebaseGateBridge({ gateToken: "test", useEnvironment: false });
  const call = vi.spyOn(gateBridge, "toolCall").mockResolvedValue({ data: { note } });
  session = await startServer(new FusebaseClient({ host: "unit.invalid", orgId: "o", gateBridge, autoRefresh: false }));
  return { server: session, call };
}

describe("native Markdown with revision checks", () => {
  it("creates the note and its initial markdown in a single Gate call", async () => {
    const { server, call } = await gate();
    const result = await server.mcp.callTool({ name: "create_page", arguments: {
      workspaceId: "ws", contentVersion: "markdown_v3", title: "Notes", folderId: "f", markdown: note.markdown,
    } });
    expect(result.structuredContent).toMatchObject({ id: "p", revision: 2, contentWritten: true });
    expect(result.structuredContent).not.toHaveProperty("markdown");
    expect(call).toHaveBeenCalledExactlyOnceWith("createWorkspaceMarkdownNote", {
      orgId: "o", workspaceId: "ws", body: { title: "Notes", parentId: "f", markdown: note.markdown },
    }, "gate", { applyDefaults: false });
  });

  it("reads native markdown exactly and uses the supplied revision on replace and append", async () => {
    const { server, call } = await gate();
    const info = await server.mcp.callTool({ name: "get_page_content", arguments: v3 });
    expect(info.content).toMatchObject([{ text: note.markdown }, { text: expect.stringContaining('"revision":2') }]);
    expect(info.structuredContent).toMatchObject({ revision: 2, format: "markdown" });
    expect(call).toHaveBeenCalledWith("getWorkspaceMarkdownNote", { orgId: "o", workspaceId: "ws", noteId: "p" }, "gate", { applyDefaults: false });
    for (const [tool, api] of [["update_page_content", "updateWorkspaceMarkdownNoteContent"], ["append_page_content", "appendWorkspaceMarkdownNoteContent"]]) {
      const confirmation = tool === "update_page_content" ? { confirm: true } : {};
      const res = await server.callText(tool, { ...v3, revision: 1, markdown: "new", ...confirmation });
      expect(JSON.parse(res.text)).toMatchObject({ id: "p", revision: 2 });
      expect(call).toHaveBeenLastCalledWith(api, { orgId: "o", workspaceId: "ws", noteId: "p", ...confirmation, body: { markdown: "new", revision: 1 } }, "gate", { applyDefaults: false });
    }
  });

  it("previews the exact replacement locally without returning the private draft", async () => {
    const buildClient = vi.fn(() => fakeClient());
    session = await startServer(undefined, { buildClient, review: "writes" });
    const name = "update_page_content";
    const args = { ...v3, revision: 0, markdown: "New private draft 📄" };
    for (const review of [{}, { confirm: false }]) {
      const result = await session.mcp.callTool({ name, arguments: { ...args, ...review } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        id: "p", workspaceId: "ws", contentVersion: "markdown_v3", revision: 0,
        confirmationRequired: true, contentWritten: false,
        preview: { action: "replace", bytes: Buffer.byteLength(args.markdown), clearsContent: false, contentHash: pageContentHash(args.markdown) },
        message: expect.stringContaining("confirm"),
      });
      expect(JSON.stringify(result)).not.toContain(args.markdown);
      expect(isReadOperation(name, { ...args, ...review })).toBe(true);
    }
    expect(isReadOperation(name, { ...args, confirm: true })).toBe(false);
    expect(isReadOperation(name, { ...args, replace: false })).toBe(false);
    expect((await session.callText(name, { ...args, confirm: true })).isError).toBe(true);
    expect(buildClient).not.toHaveBeenCalled();
  });

  it("never silently changes the meaning of confirm on a classic edit or native append", async () => {
    const { server, call } = await gate();
    for (const args of [{ ...ids }, { ...v3, replace: false }]) {
      for (const confirm of [false, true]) {
        expect(await server.callText("update_page_content", { ...args, markdown: "text", confirm }))
          .toMatchObject({ isError: true, text: expect.stringMatching(/confirm.*native/i) });
      }
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("does not retry confirmation failures or mistake them for a permission failure", async () => {
    const { server, call } = await gate();
    call.mockRejectedValueOnce(new Error("CONFIRMATION_REQUIRED: Replace workspace markdown note content is irreversible. private-marker"));
    const res = await server.callText("update_page_content", { ...v3, revision: 2, markdown: "new", confirm: true });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/confirmation/i);
    expect(res.text).not.toMatch(/permissions|private-marker/);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("requires explicit consent to clear and never ignores a v2 revision or malformed v3 input", async () => {
    const { server, call } = await gate();
    for (const args of [
      { ...v3, markdown: "write" }, { ...v3, markdown: " ", revision: 0 }, { ...v3, blocks: [], revision: 1 },
      { ...ids, markdown: "write", revision: 2 }, { ...v3, markdown: "write", revision: -1 },
    ]) expect((await server.callText("update_page_content", args)).isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
    const clear = { ...v3, revision: 1, markdown: "", allowEmpty: true };
    expect(JSON.parse((await server.callText("update_page_content", clear)).text)).toMatchObject({
      contentWritten: false, confirmationRequired: true, preview: { clearsContent: true },
    });
    expect((await server.callText("update_page_content", { ...clear, confirm: true })).isError).toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("reports stale edits, absent revisions and mismatched responses without replay", async () => {
    const { server, call } = await gate();
    call.mockRejectedValueOnce(new Error("markdown_note_revision_conflict"))
      .mockResolvedValueOnce({ note: { ...note, revision: undefined } })
      .mockResolvedValueOnce({ note: { ...note, globalId: "wrong" } });
    for (const message of [/reconcile/i, /verify/i, /verify/i]) {
      const result = await server.callText("append_page_content", { ...v3, markdown: "A", revision: 1 });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(message);
    }
    expect(call).toHaveBeenCalledTimes(3);
  });
});

describe("classic Gate formatting", () => {
  it("sends formatted HTML by default and checks the receipt", async () => {
    const { server, call } = await gate();
    call.mockResolvedValue({ data: { note: { globalId: "p", md: "# Launch" } } });
    const result = await server.callText("append_page_content", { ...ids, markdown: "# Launch\n\n**Soon** & safe" });
    expect(result.isError).toBe(false);
    expect(call).toHaveBeenCalledWith("appendWorkspaceNoteContent", {
      workspaceId: "ws", noteId: "p", body: { format: "html", content: "<h1>Launch</h1>\n<p><strong>Soon</strong> &amp; safe</p>" },
    });
  });

  it("renders GFM, keeps exact money strings and quotes literal HTML and code", () => {
    const markdown = [
      "> [!TIP]", "> Review [guide](https://example.test/?a=1&b=2)", "",
      "- [x] Ready", "- [ ] Verify", "", "1. A", "   - B", "",
      "| Amount | ID |", "| --- | --- |", "| $1,200.00 | 0008 |", "",
      "<details><summary>Open</summary>", "", "Use *emphasis*", "", "</details>", "",
      "<label>sample</label>", "", "```html", "<b>example</b>", "```",
    ].join("\n");
    const { content } = prepareGateContent(markdown);
    for (const expected of [
      '<aside class="hint" data-color="green">', '<a href="https://example.test/?a=1&amp;b=2">guide</a>',
      '<li data-checked="true">', '<li data-checked="false">', "<ol>", "<ul>",
      "<td>$1,200.00</td><td>0008</td>", "<details><summary>Open</summary>", "<em>emphasis</em>",
      "&lt;label&gt;sample&lt;/label&gt;", '<code class="language-html">&lt;b&gt;example&lt;/b&gt;</code>',
    ]) expect(content).toContain(expected);
    expect(content).not.toContain("<label>");
  });

  it("supports literal text on token-only classic writes", async () => {
    const { server, call } = await gate();
    const markdown = "## Draft\n<code>literal</code>\n";
    call.mockResolvedValue({ data: { note: { globalId: "p", md: markdown } } });
    for (const tool of ["append_page_content", "update_page_content"]) {
      const result = await server.callText(tool, { ...ids, markdown, gateFormat: "text", ...(tool === "update_page_content" ? { replace: false } : {}) });
      expect(result.isError).toBe(false);
      expect(call).toHaveBeenCalledWith("appendWorkspaceNoteContent", {
        workspaceId: "ws", noteId: "p", body: { format: "text", content: markdown },
      });
    }
  });

  it.each([{ globalId: "other", md: "different" }, { globalId: "p" }, null])("rejects a mismatched or missing page for both reads and appends", async saved => {
    const { server, call } = await gate();
    call.mockResolvedValue({ data: { note: saved } });
    expect((await server.callText("get_page_content", ids)).isError).toBe(true);
    const result = await server.callText("append_page_content", { ...ids, markdown: "Hi" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/before retrying/);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("does not create an empty or wrongly formatted note when parsing fails", async () => {
    const { server, call } = await gate();
    const args = { workspaceId: "ws", title: "Title" };
    expect((await server.callText("create_page", { ...args, markdown: "<!-- comment -->" })).isError).toBe(true);
    expect((await server.callText("create_page", { ...args, markdown: "x", gateFormat: "text", contentVersion: "markdown_v3" })).isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it("rejects gateFormat when using the collaborative editor", async () => {
    const createPage = vi.fn();
    session = await startServer(fakeClient({ createPage }));
    const result = await session.callText("create_page", { workspaceId: "ws", title: "Title", markdown: "x", gateFormat: "text" });
    expect(result.text).toMatch(/token-only/);
    expect(createPage).not.toHaveBeenCalled();
  });
});

describe("page reading and pagination", () => {
  it("preserves literal HTML examples in classic Gate Markdown and serves them escaped in HTML", async () => {
    const { server, call } = await gate();
    call.mockResolvedValue({ note: { ...note, md: note.markdown } });
    expect((await server.callText("get_page_content", { ...ids, format: "markdown" })).text).toBe(note.markdown);
    expect((await server.callText("get_page_content", ids)).text).toContain("&lt;code&gt;example&lt;/code&gt;");
  });

  it("concatenates Unicode windows losslessly, including a single non-BMP character", () => {
    const document = "a🚀c\n🍁Ω";
    for (const limit of [1, 2, 3, 100]) {
      let offset: number | null = 0;
      let read = "";
      while (offset !== null) {
        const chunk = pageWindow(document, offset, limit);
        expect(chunk.totalLength).toBe(6);
        expect(chunk.text).not.toMatch(/[\uD800-\uDFFF]/u);
        offset = chunk.nextOffset;
        read += chunk.text;
      }
      expect(read).toBe(document);
    }
    expect(() => pageWindow(document, 7, 2)).toThrow(/exceeds/);
  });

  it("rejects a continuation when the source changed between reads", async () => {
    const { server, call } = await gate();
    const result = await server.mcp.callTool({ name: "get_page_content", arguments: { ...v3, maxLength: 2 } });
    expect(result.structuredContent).toMatchObject({ nextOffset: 2 });
    const meta = result.structuredContent;
    if (!meta || typeof meta !== "object" || !("contentHash" in meta)) throw new Error("Missing content hash");
    const args = { ...v3, offset: 2, contentHash: meta.contentHash };
    expect((await server.callText("get_page_content", args)).text).toBe(note.markdown.slice(2));
    call.mockResolvedValue({ note: { ...note, markdown: "Revised" } });
    expect(await server.callText("get_page_content", args)).toMatchObject({ isError: true, text: expect.stringMatching(/restart/i) });
  });
});

describe("validation before classic document mutations", () => {
  it("rejects nested attachment cells before any page operation and preserves ordinary file blocks", async () => {
    const createPage = vi.fn();
    const appendPageContent = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      session = await startServer(fakeClient({ createPage, appendPageContent }));
      const attachment = { cellType: "attachment", attachmentGlobalId: "file-example", src: "/sample.txt" };
      const table = {
        type: "table", columns: [{ text: "File", type: "attachment" }], rows: [{ cells: [attachment] }],
      };
      const nested = { type: "grid", columns: [{ type: "gridCol", width: "auto", children: [
        { type: "step", children: [{ type: "toggle", summary: [], children: [
          { type: "collapsible-heading", level: 1, summary: [], children: [table] },
        ] }] },
      ] }] };
      for (const blocks of [[table], [{ type: "divider" }, nested]]) {
        for (const name of ["create_page", "append_page_content", "update_page_content"]) {
          const args = name === "create_page" ? { workspaceId: "ws", title: "Fixture" } : ids;
          const result = await session.callText(name, { ...args, blocks });
          expect(result.isError).toBe(true);
          expect(result.text).toMatch(/attachment cells.*file block/i);
          expect(result.text).not.toContain(attachment.attachmentGlobalId);
        }
      }
      expect(createPage).not.toHaveBeenCalled();
      expect(appendPageContent).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      const supported = [{ ...table, rows: [{ cells: [null] }] }, { type: "file", fileId: "file-example" }];
      expect(validateBlocks(supported)).toEqual(supported);
      const textCell = { cellType: "text", children: [] };
      expect(() => validateBlocks([{ ...table, rows: [{ cells: [textCell] }] }])).toThrow(/attachment cells/);
      expect(() => validateBlocks([{ ...table, columns: [{ text: "Name", type: "text" }],
        rows: [{ cells: [{ ...textCell, attachmentGlobalId: "file-example" }] }] }])).toThrow(/attachment cells/);
      expect(() => validateBlocks([{ ...table, columns: [{ text: "Name", type: "text" }],
        rows: [{ cells: [{ ...textCell, type: "tableCellAttachment" }] }] }])).toThrow(/attachment cells/);
      expect(() => validateBlocks([{ ...table, columns: [{ text: "Name", type: "text" }, ...table.columns],
        rows: [{ cells: [{ ...textCell, colspan: 2 }, null] }] }])).toThrow(/merge cannot cover an attachment/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects malformed nested blocks and ambiguous content before a page can be created", async () => {
    const createPage = vi.fn();
    const appendPageContent = vi.fn();
    session = await startServer(fakeClient({ createPage, appendPageContent }));
    for (const args of [
      { blocks: [{ type: "unknown" }] },
      { blocks: [{ type: "paragraph", children: ["no"] }] },
      { blocks: [{ type: "step", children: [{ type: "heading", level: 6, children: [] }] }] },
      { blocks: [{ type: "table", columns: [{ text: "x", type: "text" }], rows: [{ cells: [null, null] }] }] },
      { markdown: "A", blocks: [{ type: "divider" }] },
    ]) {
      expect((await session.callText("create_page", { workspaceId: "ws", title: "T", ...args })).isError).toBe(true);
      for (const tool of ["append_page_content", "update_page_content"]) {
        expect((await session.callText(tool, { ...ids, ...args })).isError).toBe(true);
      }
    }
    expect(createPage).not.toHaveBeenCalled();
    expect(appendPageContent).not.toHaveBeenCalled();
  });

  it("preserves valid tables, nested formatting and optional fields", () => {
    const blocks = [{ type: "step", children: [{ type: "paragraph", align: "right", children: [{ text: "x", bold: true }] }] },
      { type: "table", columns: [{ text: "Total", type: "currency", format: { currency: "euro" } }],
        rows: [{ cells: [{ cellType: "currency", value: 3, colspan: 1 }] }] }];
    expect(validateBlocks(blocks)).toEqual(blocks);
  });

  it("keeps the page id and redacts errors when creation succeeds but the append throws", async () => {
    const createPage = vi.fn(async () => ({ globalId: "p", title: "T", workspaceId: "ws" }));
    session = await startServer(fakeClient({ getCookie: () => "", createPage,
      appendPageContent: async () => { throw new Error("transport error token=fixture"); } }));
    const res = await session.mcp.callTool({ name: "create_page", arguments: { workspaceId: "ws", title: "T", markdown: "Hi" } });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ id: "p", contentWritten: false });
    expect(JSON.stringify(res)).not.toContain("fixture");
    expect(createPage).toHaveBeenCalledTimes(1);
  });
});
