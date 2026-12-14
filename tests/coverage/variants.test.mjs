/** Partial writes, missing confirmations, and optional tool paths using in-memory services. */
import { it, vi, afterEach, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { open } from "./protocol.mjs";
import { file, digest, ok, page, column, command, identity, uuid, argsByName, fixtures } from "./fixtures.mjs";
import { FusebaseCliManager } from "../../src/cli-manager.js";

import * as cryptoModule from "../../src/crypto.js";
import * as guides from "../../src/guide-loader.js";

import * as markdown from "../../src/markdown-parser.js";

const editorWrite = vi.hoisted(() => vi.fn());
vi.mock("../../src/yjs-ws-writer.js", () => ({ writeContentViaWebSocket: editorWrite }));
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Unexpected network request");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  editorWrite.mockReset();
});
it("protects partial results, wrong scopes, missing targets, profile errors and alternate file content", async () => {
  const alternate = {
    getCookie: () => "offline-example",
    host: "example.invalid",
    refreshAuth: () => false,
    refreshAuthInteractive: () => {
      throw Error("Timeout waiting");
    },
    upsertPage: (ws, id, changes) => {
      assert.equal(ws, "w");
      assert.equal(id, "p");
      assert.deepEqual(changes, { title: "Renamed", parentId: "target" });
    },
    createFolder: () => ({ globalId: "folder", workspaceId: "different" }),
    createDatabase: () => ({ success: false }),
    getCommentThreads: () => [{}],
    duplicateDatabase: () => ({ success: true, data: { global_id: "dup" } }),
    updateDatabase: () => {
      throw Error("cannot rename");
    },
    downloadAttachment: () => ({ ...file, mime: "image/png" }),
  };
  const target = { workspaceId: "w", pageId: "p" };
  const { client, close } = await open("auto", { review: "auto", buildClient: () => alternate });
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const fails = async (name, args = {}, expected) => {
    const r = await call(name, args);
    assert.equal(r.isError, true, name);
    assert.doesNotMatch(r.content[0].text, /Input validation error|Output validation error/);
    if (expected) assert.match(r.content[0].text, expected);
    return r;
  };
  try {
    const success = await call("update_page", { ...target, title: "Renamed", parentId: "target" });
    assert.equal(success.structuredContent?.success, true, success.content[0].text);
    await fails("refresh_auth", {}, /failed/);
    await fails("refresh_auth", { interactive: true }, /proxy/);
    alternate.refreshAuth = () => true;
    vi.spyOn(cryptoModule, "loadEncryptedCookie").mockReturnValue({
      savedAt: new Date().toISOString(),
      meta: { cookieCount: 1 },
    });
    const age = await call("refresh_auth");
    assert.match(age.content[0].text, /Cookie age: 0min.*1 cookies/);
    vi.spyOn(cryptoModule, "listConfiguredProfiles").mockImplementation(() => {
      throw Error("offline profile storage");
    });
    await fails("list_agent_profiles", {}, /offline profile/);
    await fails("switch_active_profile", { profile: "two words" }, /Invalid profile/);
    await fails("create_folder", { workspaceId: "w", title: "Wrong workspace" }, /unexpected workspace/);
    await fails("append_page_content", target, /must be provided/);
    await fails("update_page_content", target, /either/);
    await fails(
      "update_page_content",
      { ...target, replace: false, expectedContentHash: digest },
      /expectedContentHash/,
    );
    editorWrite.mockResolvedValueOnce({ success: false, error: "offline editor failed" });
    await fails("update_page_content", { ...target, markdown: "Test" }, /offline editor failed/);
    vi.spyOn(guides, "searchGuidePage").mockImplementation(() => {
      throw Error("offline guide search");
    });
    vi.spyOn(guides, "loadGuideIndex").mockImplementation(() => {
      throw Error("offline guide listing");
    });
    await fails("search_guides", { query: "test" }, /offline guide search/);
    await fails("list_guide_sections", {}, /offline guide listing/);
    await fails("create_database", { title: "Test" }, /not confirmed/);
    await fails("unlink_database_rows", { relationId: "relation", sourceRowUuid: "row", unlinkAll: true }, /not both/);
    await fails("create_dashboard_table", { title: "Test" });
    for (const name of ["get_database_detail", "update_database", "delete_database", "duplicate_database"])
      await fails(name);
    const partial = await fails("duplicate_database", { databaseId: "db", title: "Renamed" });
    assert.equal(partial.structuredContent.databaseId, "dup");
    assert.equal(partial.structuredContent.renamed, false);
    await fails("create_view", { dashboardId: "db", groupByColumnKey: "key", representationType: "table" }, /kanban/);
    await fails("duplicate_view", { dashboardId: "db" });
    await fails("import_csv", { dashboardId: "db", viewId: "v" });
    await fails("fusebase_post_comment", { workspaceId: "w", text: "Test" }, /noteId/);
    await fails("get_comment_threads", { ...target, includeComments: true }, /thread has no ID/);
    await fails("fusebase_direct_tool_call", { opId: "getWorkspaceNote" }, /require a Gate/);
    const image = await call("download_attachment", {
      workspaceId: "w",
      attachmentId: "image",
      filename: "example.png",
    });
    assert.equal(image.content[0].type, "image");
    assert.equal(image.content[0].mimeType, "image/png");
    assert.equal(image.content[0].data, file.base64);
  } finally {
    await close();
  }
});
async function variants(fn) {
  const alternate = { getCookie: () => "", host: "example.invalid" };
  const { client, registry, close } = await open("auto", { review: "auto", buildClient: () => alternate });
  const invoke = async (name, args = {}, fail = false) => {
    const v = await client.callTool({ name, arguments: args });
    const text = v.content.find((c) => c.type === "text")?.text ?? "";
    assert.doesNotMatch(text, /Input validation error|Output validation error/, name + " " + text.slice(0, 150));
    assert.equal(Boolean(v.isError), fail, name + " " + text.slice(0, 160));
    if (!fail) registry.get(name).outputSchema.parse(v.structuredContent);
    return { ...v.structuredContent, rendered: text };
  };
  const reject = async (name, args, expected) => {
    const r = await invoke(name, args, true);
    if (expected) assert.match(r.rendered, expected);
    return r;
  };
  try {
    await fn(alternate, invoke, reject);
  } finally {
    await close();
  }
}
it("tracks page, profile, guide, task and file variants", () =>
  variants(async (s, call, reject) => {
    const ws = { workspaceId: "w" },
      pg = { ...ws, pageId: "p" },
      dest = { folderId: "a", parentId: "b" };
    const task = { ...ws, taskListId: "list", title: "New" },
      editTask = { ...ws, taskId: "t" };
    const create = { ...ws, title: "Title" };
    const blocks = [{ type: "paragraph", text: "Hello" }];
    s.refreshAuth = () => true;
    vi.spyOn(cryptoModule, "loadEncryptedCookie").mockReturnValue({ savedAt: new Date().toISOString() });
    assert.match((await call("refresh_auth")).rendered, /Cookie age/);
    s.refreshAuth = () => {
      throw "offline failure";
    };
    await reject("refresh_auth", {}, /offline failure/);
    assert.equal((await call("switch_active_profile", { profile: "default" })).activeProfile, "default");
    await reject("list_pages", { ...ws, ...dest }, /disagree/);
    s.listPages = () => ({ items: [page], total: 1 });
    const folder = await call("list_pages", { ...ws, folderId: "f" });
    assert.equal(folder.scope, "folder");
    assert.equal(folder.folderId, "f");
    await reject("create_page", { ...create, ...dest }, /disagree/);
    await reject("create_page", { ...create, blocks, contentVersion: "markdown_v3" }, /markdown only/);
    await reject("create_page", { ...create, blocks }, /Structured blocks/);
    await reject("update_page", { ...pg, ...dest }, /disagree/);
    await reject("update_page", pg, /destination folder/);
    s.createFolder = () => ({ id: "f" });
    assert.equal((await call("create_folder", create)).id, "f");
    s.movePageAndResolve = () => ({ pageId: "p", previousPageId: "p", idChanged: false });
    assert.equal((await call("move_page", pg)).destinationFolderId, "root");
    assert.equal(
      (await call("move_page", { ...pg, targetWorkspaceId: "new", folderId: "next" })).destinationWorkspaceId,
      "new",
    );
    s.listFiles = () => [{ globalId: "a1", filename: "first.png", format: "png", type: "file", size: 5 }];
    assert.equal((await call("list_files", ws)).files[0].filename, "first.png");
    s.getLabels = () => [{ globalId: "l1", title: "Label", color: "purple" }];
    assert.equal((await call("get_labels", ws)).labels[0].id, "l1");
    await reject(
      "download_attachment",
      { ...ws, attachmentId: "a", filename: "test.txt", overwrite: true },
      /saveToDisk/,
    );
    s.getPageTags = () => ["sample"];
    assert.deepEqual((await call("get_tags", pg)).tags, ["sample"]);
    await reject("append_page_content", { ...pg, revision: 2, markdown: "Test" }, /Revision/);
    await reject("append_page_content", { ...pg, blocks }, /Structured blocks/);
    await reject("update_page_content", { ...pg, hashFormat: "html" }, /requires/);
    await reject("update_page_content", { ...pg, contentVersion: "markdown_v3", gateFormat: "html" }, /classic/);
    await reject("update_page_content", { ...pg, replace: false, markdown: " " }, /nonempty/);
    s.appendPageContent = () => ({ success: false, error: "missing" });
    await reject("update_page_content", { ...pg, replace: false, markdown: "Added" }, /missing/);
    s.getCookie = () => "offline";
    s.upsertPage = vi.fn();
    await call("update_page", { ...pg, title: "Title" });
    await call("update_page", { ...pg, parentId: "f" });
    assert.equal(s.upsertPage.mock.calls.length, 2);
    await reject("update_page_content", { ...pg, replace: false, markdown: "   " }, /Nothing to append/);
    s.createPage = vi.fn(() => ({ globalId: "p", workspaceId: "w" }));
    editorWrite.mockResolvedValueOnce({ success: false });
    const result = await reject("create_page", { ...create, markdown: "Text" }, /Write unconfirmed/);
    assert.equal(result.contentWritten, false);
    vi.spyOn(markdown, "markdownToSchema").mockReturnValue([]);
    await reject("create_page", { ...create, markdown: "Invalid" }, /produced no blocks/);
    assert.equal(s.createPage.mock.calls.length, 1);

    s.createTask = () => ({ success: false });
    await reject("create_task", task, /not confirmed/);
    s.createTask = () => ({ id: "t", workspaceId: "other" });
    await reject("create_task", task, /not confirmed/);
    s.searchTasks = () => ({ limit: 2, total: 8, offset: 2, tasks: [] });
    await reject("search_tasks", { ...ws, offset: 2 }, /did not advance/);
    s.updateTask = vi.fn(() => ({ id: "t" }));
    await reject("update_task", editTask, /at least one change/);
    await call("update_task", { ...editTask, priority: "high" });
    assert.equal(s.updateTask.mock.calls[0][2].priority, "high");
    vi.spyOn(guides, "guidesAvailable").mockReturnValue(false);
    vi.spyOn(guides, "loadGuideIndex").mockReturnValue([]);
    await reject("get_guide", { section: "sample", slug: "test" }, /No local/);
    await reject("list_guide_sections", {}, /No local/);
  }));
it("checks inconsistent feed data, comment paging and portal choices", () =>
  variants(async (s, call, reject) => {
    const ws = { workspaceId: "w" },
      pg = { ...ws, pageId: "p" },
      thread = { ...ws, threadId: "t" };
    const current = { time: "2026-06-01T10:00:00Z" };
    s.getActivityStream = () => ({ mentions: [null, 1, { time: "2026-18-01" }, { time: -1 }, current] });
    assert.deepEqual((await call("fusebase_poll_mentions", { ...ws, since: 123 })).mentions, [current]);
    s.getActivityStream = () => ({ comments: {} });
    await reject("fusebase_poll_mentions", ws, /Invalid comments/);
    s.postComment = s.replyToThread = s.resolveThread = () => undefined;
    assert.equal((await call("fusebase_post_comment", { ...pg, text: "Test" })).result, null);
    assert.equal((await call("fusebase_reply_comment", { ...thread, text: "Test" })).result, null);
    assert.equal((await call("fusebase_resolve_thread", thread)).result, null);
    s.getCommentThreads = () => [{ threadId: "t" }, { threadId: "u" }];
    assert.equal((await call("get_comment_threads", { ...pg, limit: 1, includeComments: false })).nextOffset, 1);
    assert.equal(
      (await call("get_comment_threads", { ...pg, limit: 1, offset: 1, includeComments: false })).nextOffset,
      null,
    );
    await reject("get_portal_pages", { ...pg, noteId: "other" }, /disagree/);
    await reject("list_portal_blocks", { portalId: "portal", pageId: "p" }, /requires Gate/);
    s.createPortal = vi.fn(() => ({ globalId: "portal" }));
    const opts = { theme: "space_gray", accessMode: "invite-only" };
    assert.equal((await call("create_portal", { ...ws, name: "Sample", domain: "demo", ...opts })).portalId, "portal");
    assert.deepEqual(s.createPortal.mock.calls[0][3], opts);
    s.setPagePortalShare = () => ok;
    assert.equal((await call("publish_page_to_portal", { ...pg, publish: true })).isPortalShare, true);
    s.checkPortalAvailability = () => false;
    assert.equal((await call("check_portal_availability")).available, false);
    s.getActiveImportStatus = () => "";
    assert.equal((await call("get_active_import_status", ws)).importStatus, null);
    s.getPortalMagicLink = () => undefined;
    await reject("create_portal_magic_link", { portalId: "p", email: "qa@example.invalid" }, /active links/);
  }));

it("checks database responses before advertising changes as complete", () =>
  variants(async (s, call, reject) => {
    const args = { dashboardId: "dash" },
      view = { ...args, viewId: "view" },
      db = { databaseId: "db" };
    s.createDatabase = () => db;
    assert.equal((await call("create_database", { title: "Test" })).databaseId, "db");
    s.createDatabase = () => ({ ...db, ...view });
    assert.equal((await call("create_database", { title: "Test" })).dashboardId, "dash");
    s.duplicateDatabase = s.duplicateView = () => ({ success: true });
    await reject("duplicate_database", db, /not confirmed/);
    await reject("duplicate_view", view, /not confirmed/);
    s.duplicateDatabase = s.duplicateView = () => ({ id: "copied" });
    assert.equal((await call("duplicate_database", db)).databaseId, "copied");
    assert.equal((await call("duplicate_view", view)).viewId, "copied");
    s.getViewSchema = () => ({ columns: [column] });
    const edit = { ...view, rows: [{ root_index_value: "id", values: { fixture: "New" } }] };
    for (const result of [{ success: false }, { error: "failed" }, { success: false, message: "failed" }]) {
      s.batchPutDashboardData = () => result;
      await reject("batch_put_database_data", edit, /failed|rejected/i);
    }
    s.createView = () => ({ success: false, message: "failed" });
    await reject("create_view", args, /failed/);
    s.createView = () => ok;
    await reject("create_view", args, /no ID/);
    s.createView = () => ({ data: { global_id: "v1" } });
    s.setViewGrouping = () => ok;
    s.setViewRepresentation = () => ({ success: false, message: "configuration failed" });
    const partial = await reject("create_view", { ...args, representationType: "calendar" });
    assert.equal(partial.viewId, "v1");
    assert.equal(partial.configured, false);
    for (const repr of ["board", "kanban", undefined]) {
      const result = await call("create_view", { ...args, representationType: repr, groupByColumnKey: "key" });
      assert.equal(result.representationType, repr ?? "kanban");
    }
    assert.equal((await call("create_view", args)).representationType, "table");
    s.createDatabase = () => fixtures.createDatabase;
    s.addDatabaseColumn = () => ({});
    const board = await reject("fusebase_swarm_init", { title: "Sample" }, /returned no key/);
    assert.equal(board.created.databaseId, "db");
  }));
it("checks Gateway availability and exact command choices with synthetic results", () =>
  variants(async (s, call, reject) => {
    const w = { workspaceId: "w" },
      p = { ...w, pageId: "page" };
    const fav = { ...p, favorite: true },
      tag = { ...w, tag: "sample" };
    for (const [name, args] of [
      ["copy_page", p],
      ["trash_workspace_items", { ...w, itemIds: ["a"] }],
      ["list_folder_files", w],
      ["download_folder_file", { ...w, fileId: "file" }],
      ["attach_gate_file", { ...p, storedFileUUID: uuid }],
      ["set_page_favorite", fav],
      ["create_workspace_tag", tag],
      ["fusebase_discover_operations", {}],
      ["list_isolated_store_stages", { storeId: "store" }],
      ["create_isolated_store_checkpoint", { storeId: "store", stage: "dev", confirm: true, label: "Fixture" }],
    ])
      await reject(name, args, /Gate|token/i);
    s.gateBridge = {
      hasGate: true,
      toolCall: () => ({ success: false }),
      promptsSearch: () => ({ suggestions: ["see documentation"] }),
      toolsList: () => [{ name: "example", description: "z".repeat(350) }],
    };
    await reject("set_page_favorite", fav, /not confirm/);
    await reject("create_workspace_tag", tag, /not confirm/);
    const info = await call("fusebase_discover_operations", { promptGroups: ["authz"] });
    assert.equal(info.mode, "guidance");
    const listed = await call("fusebase_discover_operations");
    assert.equal(listed.operations[0].description.length, 320);
    assert(listed.operations[0].description.endsWith("\u2026"));
    s.gateBridge.toolCall = () => undefined;
    assert.equal((await call("fusebase_direct_tool_call", { opId: "fixture" })).result, null);
    s.createToken = () => undefined;
    await reject("fusebase_token_create", { ...argsByName.fusebase_token_create, name: "test" }, /fusebase_token_list/);
    s.gateBridge = undefined;
    s.gateWhoami = () => identity;
    assert.equal((await call("fusebase_gate_whoami")).target, "dashboards");
    const cli = vi.spyOn(FusebaseCliManager, "executeCommand").mockResolvedValue(command);
    await call("fusebase_cli_init", { name: "Test app", forceDirty: true, orgId: "org" });
    await call("fusebase_cli_list_apps", { environment: "test" });
    assert.deepEqual(cli.mock.calls[0][1], [
      "--name",
      "Test app",
      "--yes",
      "--skip-git",
      "--org",
      "org",
      "--force-dirty",
    ]);
    assert.deepEqual(cli.mock.calls[1][1], ["list", "--env", "test"]);
  }));
