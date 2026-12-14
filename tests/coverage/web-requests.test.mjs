/** Request contracts below the MCP handler layer. Every response is local. */
import { afterEach, beforeEach, it, vi } from "vitest";
import assert from "node:assert/strict";
import { deltaToPlainText, FusebaseClient } from "../../src/client.js";

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("No network in web contracts");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function web(overrides = {}) {
  const client = new FusebaseClient({
    host: "example.invalid",
    cookie: "fixture",
    orgId: "org",
    autoRefresh: false,
    ...overrides,
  });
  const request = vi.fn(async () => ({}));
  client.request = request;
  const calls = () =>
    request.mock.calls.map(([path, options = {}]) => [
      options.method ?? "GET",
      path,
      options.body ? JSON.parse(options.body) : undefined,
    ]);
  return { client, request, calls };
}

const ws = "w/a";
const api = "/v2/api";
const workspace = api + "/workspaces/w%2Fa";
const ai = "/v4/api/proxy/ai-service/v1/orgs/";
const tasks = "/gwapi2/ft%3Atasks/workspaces/w%2Fa";
const portal = "/v2/api/portal-service-proxy/v1";
const comments = "/gwapi2/ft:comments";

// Include separators in identifiers to distinguish encoded path segments from URL delimiters.
const reads = [
  ["getLabels", [ws], "/gwapi2/ft%3Aworkspaces/workspaces/w%2Fa/labels"],
  ["getWorkspaceMembersV1", [ws], "/v1/workspaces/w%2Fa/members"],
  ["getMemberRoles", [], "/gwapi2/ft:org/orgs/org/member-roles"],
  ["getMemberRoles", ["o/a"], "/gwapi2/ft:org/orgs/o%2Fa/member-roles"],
  ["getOrgUsage", [], api + "/orgs/org/usage"],
  ["getOrgLimits", [], api + "/orgs/org/limits"],
  ["getUsageSummary", [], api + "/orgs/org/usageSummary"],
  ["getOrgFeatures", [], "/v1/organizations/org/features"],
  ["getOrgTrials", [], api + "/orgs/trials"],
  ["getWorkspacePremiumStatus", [ws], "/v1/workspaces/w%2Fa/premium"],
  ["getWorkspacePremiumStatus", [], "/v1/workspaces/default/premium"],
  ["getActiveImportStatus", [ws], "/v1/workspaces/w%2Fa/import/activeImport"],
  ["getWorkspaceInfo", [ws], "/api/workspaces/w%2Fa/info"],
  ["getOrgPermissions", [], "/gwapi2/ft%3Apermissions/orgs/org/members"],
  ["getWorkspaceDetail", [ws], api + "/workspace-service-proxy/v1/workspaces/w%2Fa"],
  ["getWorkspaceEmails", [ws], "/v1/workspaces/w%2Fa/emails"],
  ["getMentionEntities", [ws], api + "/web-editor/mention-entities/w%2Fa"],
  ["getActivityStream", [ws], "/gwapi2/svc%3Anotification/workspaces/w%2Fa/activityStream"],
  ["getRecentlyUpdatedNotes", [], api + "/note-service-proxy/v1/orgs/org/recentlyUpdatedNotes"],
  ["getNavigationMenu", [ws], "/gwapi2/ft%3Anotes/menu?workspace=w%2Fa"],
  ["getTags", [ws], workspace + "/tags"],
  ["getPageTags", [ws, "p#q"], workspace + "/notes/p%23q/tags"],
  ["getAttachments", [ws, "p#q"], api + "/web-editor/space/w%2Fa/note/attachments/p%23q"],
  ["listFiles", [ws], workspace + "/files?showPortalFiles=true&limitSize=25&limitFrom=0&resetCache=true"],
  ["listFiles", [ws, 5, 7], workspace + "/files?showPortalFiles=true&limitSize=5&limitFrom=7&resetCache=true"],
  ["getFileCount", [], api + "/bucket-service-proxy/v1/files/count?orgId=org"],
  ["getFileCount", [{ orgId: "other" }], api + "/bucket-service-proxy/v1/files/count?orgId=other"],
  ["getFileCount", [{ workspaceId: ws, orgId: "org" }], api + "/bucket-service-proxy/v1/files/count?workspaceId=w%2Fa"],
  ["getCommentThreads", [ws, "p"], "/gwapi2/svc:comment/workspaces/w%2Fa/notes/p/threadsInfo"],
  ["getTaskCount", [ws], api + "/task-service-proxy/v1/workspaces/w%2Fa/tasks/count"],
  ["getTaskDescription", [ws, "t#"], tasks + "/taskDescriptions/t%23"],
  ["getTasksWorkspaceSummary", [], "/gwapi2/ft:tasks/workspace-infos"],
  ["getTaskTimeTracking", [ws, "t#"], "/gwapi2/ft:tasks/workspaces/w%2Fa/time/t%23"],
  ["getTaskUsage", [ws], tasks + "/usage"],
  [
    "listTaskLists",
    [ws, { taskListId: "l" }],
    tasks + "/taskLists?filter=" + encodeURIComponent('{"taskListId":["l"]}') + "&includeBoardColumns=true",
  ],
  ["listAgents", [], ai + "org/agent-categories/agents?globalId=all"],
  ["listAiAgentCategories", [], ai + "org/agent-categories"],
  ["listAiAgentCategories", ["alt"], ai + "alt/agent-categories"],
  ["getAiAssistantState", [ws], "/ai-assistant/rest/workspaces/w%2Fa/main-page"],
  ["getAiAgentFavorites", [], ai + "org/agentFavorites"],
  ["getAiAgentFavorites", ["alt"], ai + "alt/agentFavorites"],
  ["listAiAgentThreads", ["a/1"], "/ai-assistant/rest/orgs/org/agents/a%2F1/threads"],
  ["listAiAgentThreads", ["agent", "alt"], "/ai-assistant/rest/orgs/alt/agents/agent/threads"],
  ["getAiUsage", [], "/gwapi2/ft%3Aai/orgs/org/usage"],
  ["listPortals", [], portal + "/orgs/org/portals"],
  ["listPortals", [ws], "/v1/portals/orgs/org/portals?workspaceId=w%2Fa"],
  ["getPortalPages", [ws], "/v4/api/portal/pages?workspaceId=w%2Fa"],
  ["getPortalPages", [ws, "p"], "/v4/api/portal/pages?workspaceId=w%2Fa&noteId=p"],
  [
    "getPortalTheme",
    [{ workspaceId: ws, portalId: "p", portalDomain: "example.invalid" }],
    portal + "/contents?workspaceId=w%2Fa&portalId=p&portalDomain=example.invalid",
  ],
  ["getPortalTheme", [{}], portal + "/contents?"],
  ["getPortalNavigationMenu", [ws], workspace + "/portal"],
  ["getWorkspacePortal", [ws], portal + "/workspaces/w%2Fa/portals"],
  ["listPortalClients", ["p#1"], api + "/orgs/org/portalClients?portalId=p%231"],
];
it.each(reads)("%s uses the requested scope and a single read at %j", async (method, args, path) => {
  const { client, request, calls } = web();
  const sample = [{ id: "item" }];
  request.mockResolvedValueOnce(sample);
  assert.deepEqual(await client[method](...args), sample);
  assert.deepEqual(calls(), [["GET", path, undefined]]);
});

it("projects only the workspace or organization fields expected for the directory", async () => {
  const { client, request, calls } = web();
  const user = {
    globalId: "id",
    userId: 32,
    role: "reader",
    privileges: ["read"],
    user: { displayName: "User", email: "user@example.invalid" },
    extra: "omitted",
  };
  request.mockResolvedValueOnce([user]).mockResolvedValueOnce([user, { userId: 33, role: "guest" }]);
  assert.deepEqual(await client.memberDirectory(ws), [{ id: "id", userId: 32, role: "reader", privileges: ["read"] }]);
  assert.deepEqual(await client.memberDirectory(), [
    { userId: 32, role: "reader", name: "User", email: "user@example.invalid" },
    { userId: 33, role: "guest", name: undefined, email: undefined },
  ]);
  assert.deepEqual(
    calls().map((row) => row[1]),
    [workspace + "/members", api + "/orgs/org/membersWithOwner"],
  );
  assert.equal(client.activeProfile, "default");
  assert.equal(web({ profile: "qa" }).client.activeProfile, "qa");
});

it("preserves comment deltas, thread identity, and resolution requests", async () => {
  const { client, request, calls } = web();
  const message = "A & B";
  const text = JSON.stringify([{ insert: message + "\n" }]);
  const thread = comments + "/comments?workspace=w%2Fa&thread=t%23";
  request.mockResolvedValueOnce([
    { id: 0, text },
    { globalId: "c", threadId: "t#", text, replyTo: "first" },
    { text: "plain" },
  ]);
  const rows = await client.getThreadComments(ws, "t#");
  assert.deepEqual(
    rows.map((c) => [c.id, c.threadId, c.text, c.replyTo]),
    [
      ["0", "t#", message, null],
      ["c", "t#", message, "first"],
      ["", "t#", "plain", null],
    ],
  );
  request.mockResolvedValueOnce({ comments: [] });
  await assert.rejects(client.getThreadComments(ws, "t#"), /invalid response/);
  for (const targetId of [undefined, "block"]) await client.postComment(ws, "p", message, targetId);
  await client.replyToThread(ws, "t#", message);
  await client.resolveThread(ws, "t#");
  const post = (targetId) => [
    "POST",
    comments + "/threads?workspace=w%2Fa",
    { target: "blot", targetId, comment: { text }, attributes: { workspaceId: ws, noteId: "p" } },
  ];
  assert.deepEqual(calls(), [
    ["GET", thread, undefined],
    ["GET", thread, undefined],
    post("page"),
    post("block"),
    ["POST", thread, { text }],
    ["PATCH", comments + "/threads/t%23", { workspaceId: ws, resolved: true }],
  ]);
});

it("searches across mixed task pages and rejects tasks with no usable identifier", async () => {
  const { client, request } = web();
  const a = { globalId: "a", title: "First match" };
  const b = { id: 8, title: "Second MATCH" };
  request
    .mockResolvedValueOnce({ offset: 0, limit: 5, total: 7, tasks: [a, { id: 3 }] })
    .mockResolvedValueOnce({ offset: 5, limit: 7, total: 7, tasks: [b] })
    .mockResolvedValueOnce({ offset: 0, limit: 1, total: 1, tasks: [{ title: "No ID" }] });
  const result = await client.searchTasks(ws, { query: " match ", offset: 1 });
  assert.deepEqual(result, { offset: 1, limit: 2, total: 2, tasks: [b] });
  await assert.rejects(client.searchTasks(ws, { query: "ID" }), /omitted an identifier/);
  assert.equal(request.mock.calls.length, 3);
});

it("treats absent comment deltas as empty without rendering unsupported inserts", () => {
  for (const delta of [null, undefined, 0, {}, { ops: {} }, [{ insert: { image: "photo" } }]]) {
    assert.equal(deltaToPlainText(delta), "");
  }
});

it("uses scoped task filters and generates independent default IDs", async () => {
  const { client, calls } = web();
  await client.searchTasks(ws, { noteId: "p", offset: 2, limit: 5 });
  await client.createTask(ws, { globalId: "known", title: "Assigned" });
  await client.createTask(ws, { title: "Automatic", globalId: "" });
  await client.createTask(ws, { title: "Automatic" });
  await client.updateTask(ws, "t#", { title: "Changed" });
  await client.deleteTask(ws, "t#");
  const [filter, known, auto1, auto2, edit, del] = calls();
  assert.deepEqual(filter, [
    "POST",
    "/gwapi2/ft%3Atasks/tasks/search",
    { filters: { workspaceIds: [ws], noteKeys: [ws + "#p"] }, offset: 2, limit: 5 },
  ]);
  assert.deepEqual(known, [
    "POST",
    tasks + "/tasks?addToOrder=false",
    { task: { globalId: "known", title: "Assigned" } },
  ]);
  assert.match(auto1[2].task.globalId, /^[a-z0-9]{26}$/);
  assert.notEqual(auto1[2].task.globalId, auto2[2].task.globalId);
  assert.deepEqual(edit, ["POST", tasks + "/tasks/t%23", { task: { title: "Changed" } }]);
  assert.deepEqual(del, ["DELETE", tasks + "/tasks/t%23", undefined]);
});

it("does not send a second attachment request after a missing temporary ID", async () => {
  const { client, request } = web();
  const args = [ws, "p", Buffer.from("offline"), "QA #1.txt", "text/plain"];
  await assert.rejects(client.uploadFile(...args), /temporary file/);
  assert.equal(request.mock.calls.length, 1);
  request.mockResolvedValueOnce({ name: "temporary" });
  const saved = await client.uploadFile(...args, "inline");
  assert.equal(request.mock.calls.length, 3);
  const [, [path, options], [link, body]] = request.mock.calls;
  assert.equal(path, "/v3/api/web-editor/file/v2-upload");
  assert.equal(options.method, "POST");
  const f = options.body.get("file");
  assert.equal(f.name, args[3]);
  assert.equal(await f.text(), "offline");
  assert.equal(link, "/v2/api/web-editor/file/attachment");
  assert.equal(body.method, "POST");
  assert.deepEqual(JSON.parse(body.body), {
    workspaceId: ws,
    attachmentId: saved.attachmentId,
    noteGlobalId: "p",
    source: { tempStoredFileName: "temporary" },
    displayName: args[3],
    mime: args[4],
    role: "inline",
  });
  assert.equal(saved.src, "/box/attachment/w%2Fa/" + saved.attachmentId + "/QA%20%231.txt");
});

it("adds tags first, retains shared tags and skips all removals if an addition failed", async () => {
  const { client } = web();
  client.getNoteTags = vi
    .fn()
    .mockResolvedValueOnce(["old", "keep"])
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(["old"]);
  client.changePageTags = vi.fn().mockResolvedValue({});
  const replaced = await client.updatePageTags(ws, "p", [" keep ", "new", "new"]);
  assert.deepEqual(replaced, { added: ["new"], removed: ["old"] });
  assert.deepEqual(client.changePageTags.mock.calls, [
    [ws, "p", ["new"], "add"],
    [ws, "p", ["old"], "remove"],
  ]);
  assert.deepEqual(await client.updatePageTags(ws, "p", []), { added: [], removed: [] });
  client.changePageTags.mockRejectedValueOnce(Error("rejected"));
  await assert.rejects(client.updatePageTags(ws, "p", ["new"]), /rejected/);
  assert.deepEqual(client.changePageTags.mock.calls.slice(2), [[ws, "p", ["new"], "add"]]);
});

it("handles duplicate tags, partial changes and legacy page token writes", async () => {
  const { client, request, calls } = web();
  for (const bad of [[], [" "], ["t".repeat(129)]])
    await assert.rejects(client.changePageTags(ws, "p", bad, "add"), /nonblank/);
  assert.equal(request.mock.calls.length, 0);
  await client.changePageTags(ws, "p", [" one ", "one"], "add");
  await client.changePageTags(ws, "p", ["two#"], "remove");
  await client.updatePageContent(ws, "p", [{ text: "Test" }]);
  assert.deepEqual(calls(), [
    ["PUT", workspace + "/notes/p/tags", { tag: "one" }],
    ["DELETE", workspace + "/notes/p/tags/two%23", undefined],
    ["POST", "/v4/api/workspaces/w%2Fa/texts/p/tokens", { tokens: [{ text: "Test" }] }],
  ]);
  request.mockResolvedValueOnce({}).mockRejectedValueOnce(Error("Unavailable"));
  await assert.rejects(client.changePageTags(ws, "p", ["first", "second", "third"], "add"), /1 of 3/);
  assert.equal(request.mock.calls.length, 5);
});

it("distinguishes invalid agent profiles, failed lookups and explicit agents", async () => {
  const { client, request } = web();
  request.mockResolvedValueOnce('{"title":"A \\"label\\", B","partial":');
  const partial = await client.getAgentPublicProfile("a");
  assert.equal(partial.title, 'A "label", B');
  assert.equal(partial._truncated, true);
  request.mockResolvedValueOnce("invalid").mockResolvedValueOnce('{"success":false,"error":"denied"}');
  await assert.rejects(client.getAgentPublicProfile("a"), /not valid JSON/);
  await assert.rejects(client.getAgentPublicProfile("a"), /denied|rejected/);
  await assert.rejects(client.runAiAgentTask("a", "hello", {}), /workspaceId/);
  const scrape = (url) => client.scrapeUrlViaFirecrawl(url, { workspaceId: "w" });
  const url = "https://example.invalid/demo";
  request.mockResolvedValueOnce([{}]).mockResolvedValueOnce([{ globalId: "a", description: "web parser" }]);
  await assert.rejects(scrape(url), /No web-scraping agent/);
  client.runAiAgentTask = vi.fn();
  await scrape(url);
  await client.scrapeUrlViaFirecrawl(url, { workspaceId: "w", agentId: "b", prompt: "Read" });
  const [[first, prompt], [second, custom]] = client.runAiAgentTask.mock.calls;
  assert.equal(first, "a");
  assert(prompt.includes(url) && prompt.includes("markdown"));
  assert.equal(second, "b");
  assert.equal(custom, "Read\nTarget URL: " + url);
});

it("preserves web page metadata for the requested workspace", async () => {
  const { client, request, calls } = web();
  const page = { globalId: "p", workspaceId: "w", title: "Sample" };
  request.mockResolvedValue(page);
  assert.deepEqual(await client.createPage("w", page.title), page);
  assert.deepEqual(await client.getPage("w", page.globalId), page);
  assert.deepEqual(
    calls().map(([verb, url]) => [verb, url]),
    [
      ["POST", "/v2/api/web-editor/notes/create"],
      ["GET", "/v2/api/web-editor/space/w/note/p"],
    ],
  );
});

it("prevents an unscoped lookup after portal-specific failures and handles uncertain availability", async () => {
  const { client, request } = web();
  for (const [value, expected] of [
    [true, true],
    ["false", false],
    ["true", true],
    [{ available: false }, false],
  ]) {
    request.mockResolvedValueOnce(value);
    assert.equal(await client.checkPortalAvailability(), expected);
  }
  request.mockResolvedValueOnce({ available: "yes" });
  await assert.rejects(client.checkPortalAvailability(), /could not be determined/);
  const portal = { id: 9, globalId: "portal", workspaceId: "w" };
  request.mockResolvedValueOnce([portal]).mockResolvedValueOnce([]);
  assert.deepEqual(await client.getPortal("portal"), portal);
  await assert.rejects(client.getPortal("absent"), /not found/);
  request
    .mockRejectedValueOnce(Error("target denied"))
    .mockRejectedValueOnce(Error("missing"))
    .mockResolvedValueOnce([{ role: "owner" }, { role: "client" }, { userRole: "client" }]);
  await assert.rejects(client.listPortalClients("p"), /target denied/);
  assert.deepEqual(await client.listPortalClients(), [{ role: "client" }, { userRole: "client" }]);
  await assert.rejects(client.getPortalPages("w", "p", "portal"), /Gate token/);
  await assert.rejects(
    client.invitePortalClient("p", "user@example.invalid", "QA", { isFullAccess: false }),
    /Gate token/,
  );
  await assert.rejects(client.getPortalMagicLink("p", "user@example.invalid"), /Gate token/);
  client.gateBridge = { hasGate: true, toolCall: vi.fn(async () => ({ users: [{}] })) };
  client.getPortal = async () => ({});
  await assert.rejects(client.listPortalClients("p"), /no workspace ID/);
  await assert.rejects(client.getPortalMagicLink("p", "user@example.invalid"), /no usable/);
  await assert.rejects(
    client.invitePortalClient("p", "user@example.invalid", "QA", { isFullAccess: false }),
    /verify the organization role/,
  );
  assert.equal(client.gateBridge.toolCall.mock.calls.length, 1);
});

it("serializes both sidebar settings as FuseBase strings", async () => {
  const { client, calls } = web();
  await client.setUserSidebarCollapsed(true);
  await client.setUserSidebarCollapsed(false);
  assert.deepEqual(
    calls(),
    ["1", "0"].map((value) => ["POST", api + "/users/vars/sidebarCollapsed", { value }]),
  );
});
