import assert from "node:assert/strict";
import { it, afterEach, vi } from "vitest";
import { enableNavigation, clearNavigation, completeId, observeResults } from "../../src/navigation.js";

afterEach(() => vi.useRealTimers());

function observe(server, tool, args, data) {
  const result = { content: [], structuredContent: data };
  observeResults(server, tool, { includeLinks: true, ...args })?.(result);
  return result.content.map((r) => r.uri);
}

it("omits malformed resource identifiers and supplies readable names for incomplete metadata", () => {
  const server = {};
  enableNavigation(server, () => undefined, true);
  const bad = "bad/id";
  for (const [tool, args, data, expected] of [
    [
      "list_dashboards",
      {},
      { dashboards: [{ dashboardId: "d", views: [{ viewId: bad }, { viewId: "v" }] }] },
      ["fusebase://dashboards/d/views/v/schema"],
    ],
    [
      "list_databases",
      {},
      {
        databases: [
          { dashboardId: "d", viewId: bad },
          { dashboardId: bad, viewId: "v" },
        ],
      },
      [],
    ],
    ["list_all_databases", {}, { data: [{ global_id: bad }] }, []],
    ["get_database_rows", { dashboardId: "d", viewId: "v" }, { rows: [{ rowUuid: bad }] }, []],
    ["list_portals", {}, { portals: [{ globalId: bad }, { id: "p" }] }, ["fusebase://portals/p/clients"]],
    [
      "search_guides",
      {},
      {
        results: [
          { section: bad, slug: "ok" },
          { section: "ok", slug: bad },
        ],
      },
      [],
    ],
  ]) {
    assert.deepEqual(observe(server, tool, args, data), expected);
  }
  const result = {
    content: [],
    structuredContent: {
      portals: [
        { id: "a", name: " " },
        { id: "b", name: "m".repeat(127) + "📄" },
      ],
    },
  };
  observeResults(server, "list_portals", { includeLinks: true })(result);
  assert.deepEqual(
    result.content.map((link) => link.name),
    ["FuseBase resource", "m".repeat(127)],
  );
  const dashboards = [
    { dashboardId: "d", views: [{ viewId: "v", name: " " }] },
    { dashboardId: "b", name: " Sales ", views: [{ viewId: "qa", name: " Queue " }] },
  ];
  const listed = { content: [], structuredContent: { dashboards } };
  observeResults(server, "list_dashboards", { includeLinks: true })(listed);
  assert.deepEqual(
    listed.content.map((link) => link.name),
    ["d / v", "Sales / Queue"],
  );
});

it("expires suggestions at five minutes and retains at most 500 recent IDs per session", () => {
  vi.useFakeTimers();
  const server = {};
  enableNavigation(server, () => undefined, true);
  const ids = completeId(server, "workspaceId");
  const remember = (...values) =>
    observe(
      server,
      "list_workspaces",
      {},
      {
        workspaces: values.map((workspaceId) => ({ workspaceId })),
      },
    );
  remember(...Array.from({ length: 500 }, (_, i) => "w" + i));
  vi.advanceTimersByTime(200);
  remember("w0", "new");
  assert.equal(ids("").length, 500);
  assert(!ids("").includes("w1"));
  assert.deepEqual(ids("w0"), ["w0"]);
  assert.deepEqual(completeId({}, "workspaceId")(""), []);
  vi.advanceTimersByTime(299800);
  assert.deepEqual(ids(""), ["new", "w0"]);
  vi.advanceTimersByTime(200);
  assert.deepEqual(ids(""), []);
});

it("keeps task and page links within their original workspace and drops stale profile results", () => {
  const server = {};
  let profile = "qa";
  enableNavigation(server, () => profile, true);
  for (const [tool, field, list] of [
    ["search_pages", "pageId", "pages"],
    ["list_task_lists", "taskId", "tasks"],
  ]) {
    const values = [
      { id: "other", workspaceId: "another" },
      { id: "local", workspaceId: "work" },
      { id: "local" },
      { id: "" },
    ];
    const data = { [list]: values };
    for (const args of [{}, { workspaceId: "bad/id" }, { workspaceId: "work", profile: "wrong" }]) {
      assert.deepEqual(observe(server, tool, args, data), []);
    }
    const links = observe(server, tool, { workspaceId: "work" }, data);
    assert.equal(links.length, 1);
    assert.match(links[0], /workspaces\/work\/(pages|tasks)\/local\//);
    const ids = completeId(server, field);
    assert.deepEqual(ids(""), []);
    assert.deepEqual(ids("", { arguments: { workspaceId: "another" } }), []);
    assert.deepEqual(ids("", { arguments: { workspaceId: "work" } }), ["local"]);
  }
  const callback = observeResults(server, "list_workspaces", {});
  profile = "new";
  clearNavigation(server);
  callback({ structuredContent: { workspaces: [{ workspaceId: "stale" }] } });
  assert.deepEqual(completeId(server, "workspaceId")(""), []);
});

it("requires both dashboard and view identity for row suggestions and links", () => {
  const server = {};
  enableNavigation(server, () => undefined, true);
  const rows = { rows: [{ rowUuid: "a" }, { rowUuid: "b" }] };
  const get = completeId(server, "rowUuid");
  const dashboardId = "dash",
    viewId = "view";
  const args = { dashboardId, viewId };
  assert.deepEqual(
    observe(server, "list_dashboards", {}, { dashboards: [{ dashboardId: "bad/", views: [{ viewId }] }] }),
    [],
  );
  for (const incomplete of [{ dashboardId }, { viewId }, {}]) {
    assert.deepEqual(observe(server, "get_database_rows", incomplete, rows), []);
    assert.deepEqual(get("", { arguments: incomplete }), []);
  }
  const links = observe(server, "get_database_rows", args, rows);
  assert.deepEqual(
    links,
    ["a", "b"].map((id) => "fusebase://dashboards/dash/views/view/rows/" + id),
  );
  assert.deepEqual(get("", { arguments: args }), ["a", "b"]);
  assert.deepEqual(get("", { arguments: { ...args, viewId: "other" } }), []);
});

it("keeps stateless links bounded and does not store IDs or split Unicode labels", () => {
  const server = {};
  enableNavigation(server, () => undefined, false);
  assert.equal(observeResults(server, "list_portals", {}), undefined);
  const portals = Array.from({ length: 15 }, (_, i) => ({ id: "id" + i, title: "a".repeat(127) + "📄" }));
  const result = { structuredContent: { portals } };
  observeResults(server, "list_portals", { includeLinks: true })(result);
  assert.equal(result.content.length, 10);
  assert.equal(result.content[0].name, "a".repeat(127));
  assert.deepEqual(completeId(server, "portalId")(""), []);
});
