import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { open } from "./protocol.mjs";
import { registerUpdates, statusChanged, trackWrite, useHttpPublisher } from "../../src/resource-updates.js";
import { requestScope, requestInput, requestState } from "../../src/mcp-input.js";
import { FusebaseCliManager } from "../../src/cli-manager.js";

const cli = vi.hoisted(() =>
  vi.fn(async () => {
    throw Error("No external CLI processes allowed");
  }),
);
vi.mock("../../src/cli-manager.js", () => ({ FusebaseCliManager: { executeCommand: cli, updateApp: cli } }));

const target = { workspaceId: "w", pageId: "p" };
const reviews = [
  [
    "update_page_content",
    { ...target, contentVersion: "markdown_v3", revision: 4, markdown: "", allowEmpty: true, confirm: true },
    /clears the entire page/,
  ],
  ["update_page_content", { ...target, markdown: "private data", replace: true }, /replaces the current page/],
  [
    "trash_workspace_items",
    { workspaceId: "w", itemIds: ["1", "2", "3", "4", "5", "6"] },
    /6 items \(1, 2, 3, 4, 5, …\)/,
  ],
  ["trash_workspace_items", { workspaceId: "w", itemIds: ["1"] }, /1 item \(1\)/],
  [
    "batch_put_database_data",
    {
      dashboardId: "d",
      viewId: "v",
      rows: [
        { root_index_value: "r", values: { secret: "private data" } },
        { create_new_row: true, values: {} },
      ],
    },
    /Updating 1 of 2 rows/,
  ],
  [
    "create_portal",
    { workspaceId: "w", name: "Sample", domain: "portal.example.invalid", accessMode: "invite-only" },
    /creates a client portal/,
  ],
  ["fusebase_cli_init", { name: "Sample" }, /no product deletion command/],
  ["create_isolated_store", { alias: "qa" }, /persistent store/],
  [
    "create_isolated_store_checkpoint",
    { storeId: "s", stage: "dev", confirm: true, label: "QA" },
    /no matching delete tool/,
  ],
  ["fusebase_cli_deploy", {}, /Deploy ALL apps.*\nThe CLI can provision/],
  ["fusebase_cli_deploy", { app: "test", skipStoreProvision: true }, /Deploy app test.*\nStore provisioning disabled/],
  [
    "fusebase_cli_app_update",
    { appIdOrPath: "test", permissions: "private data", syncGatePermissions: true },
    /replaces resource permissions.*\nThis can add Gate permissions/,
  ],
  [
    "attach_gate_file",
    { ...target, upload: { confirmPublic: true, filename: "qa.txt", content: "VGVzdA==" } },
    /public file/,
  ],
  ["create_database", { title: "Demo", isPublic: true }, /public database/],
  ["publish_page_to_portal", { ...target, publish: true }, /shares a page/],
  ["publish_page_to_portal", { ...target, publish: false }, /removes/],
  [
    "invite_portal_client",
    { portalId: "p", email: "qa@example.invalid", isFullAccess: false },
    /invitation by email.*\nGrants access to shared and public/,
  ],
  [
    "invite_portal_client",
    { portalId: "p", email: "qa@example.invalid", isFullAccess: true },
    /invitation by email.*\nGrants access to all portal/,
  ],
  ["search_pages", { workspaceId: "w" }, /like to find/],
];
for (const mode of ["auto", "legacy"])
  it(mode + " shows the effects of sensitive requests and stops on declined input", async () => {
    const messages = [];
    const session = await open(
      mode,
      { review: "destructive" },
      {
        capabilities: { elicitation: { form: {} } },
        configure(client) {
          client.setRequestHandler("elicitation/create", (request) => {
            messages.push(request.params.message);
            return { action: "decline" };
          });
        },
      },
    );
    try {
      await session.client.listTools();
      for (const [name, args, expected] of reviews) {
        const result = await session.client.callTool({ name, arguments: args });
        assert.equal(result.isError, true, name);
        assert.equal(messages.length, 1, name + " " + result.content[0].text);
        const message = messages.shift();
        assert.match(message, expected, name + " " + message);
        assert.doesNotMatch(message, /private data|VGVzdA==/);
        assert.match(result.content[0].text, name === "search_pages" ? /Search cancelled/ : /not approved/);
      }
      assert.equal(session.upstream, 0);
      assert.equal(FusebaseCliManager.executeCommand.mock.calls.length, 0);
    } finally {
      await session.close();
    }
  });

it("enforces a per-session subscription bound, accepts duplicate subscriptions and releases capacity", async () => {
  const seen = [];
  const session = await open(
    "legacy",
    {},
    {
      configure(client) {
        client.setNotificationHandler("notifications/resources/updated", (n) => seen.push(n.params.uri));
      },
    },
  );
  const { client, server } = session;
  const page = (i) => "fusebase://workspaces/w/pages/" + i;
  const subscribe = (uri) => client.subscribeResource({ uri });
  try {
    await assert.rejects(subscribe(page("x".repeat(4096))), /No local change/);
    for (let i = 0; i < 256; i++) await subscribe(page(i));
    await subscribe(page(0));
    await assert.rejects(subscribe(page(256)), /Unsubscribe/);
    await client.unsubscribeResource({ uri: page(0) });
    await subscribe(page(256));
    for (const pageId of ["0", "256"]) trackWrite(server, "update_page", { workspaceId: "w", pageId })({ content: [] });
    await vi.waitFor(() => assert.deepEqual(seen, [page(256)]));
    const send = vi.spyOn(server.server, "sendResourceUpdated").mockRejectedValueOnce(new Error("reader closed"));
    try {
      trackWrite(server, "update_page", { workspaceId: "w", pageId: "256" })({ content: [] });
      assert.equal(send.mock.calls.length, 1);
    } finally {
      send.mockRestore();
    }
  } finally {
    await session.close();
  }
  statusChanged(server);
});

it("invalidates only identifiable resources from confirmed writes on a stable profile", () => {
  const server = { server: { setRequestHandler: vi.fn() } };
  const sent = [];
  let profile = "qa";
  assert.equal(trackWrite(server, "delete_page", target), undefined);
  registerUpdates(server, () => profile, false);
  useHttpPublisher(server, (uri) => sent.push(uri));
  const done = { structuredContent: { success: true } };
  const notify = (name, args) => trackWrite(server, name, args)(done);
  for (const id of [".", "..", null, "", "\ud800", "z".repeat(513)]) {
    notify("delete_page", { ...target, pageId: id });
    notify("update_database_cell", { dashboardId: id, viewId: "v", rowId: "r" });
    notify("add_database_column", { dashboardId: "d", viewId: id });
    notify("delete_task", { workspaceId: "w", taskId: id });
    notify("invite_portal_client", { portalId: id });
    notify("delete_database", { databaseId: id });
  }
  assert.equal(trackWrite(server, "delete_page", { ...target, profile: "other" }), undefined);
  const complete = trackWrite(server, "delete_page", target);
  complete({ isError: true });
  complete({ structuredContent: { success: false } });
  complete({ structuredContent: { confirmationRequired: true } });
  profile = "other";
  complete(done);
  assert.deepEqual(sent, []);
  notify("batch_put_database_data", {
    dashboardId: "a/b",
    viewId: "v",
    rows: [null, { root_index_value: "a?b" }, { root_index_value: "a?b" }],
  });
  assert.deepEqual(sent, ["fusebase://dashboards/a%2Fb/views/v/rows/a%3Fb"]);
  useHttpPublisher(server, () => {
    throw Error("closed");
  });
  assert.doesNotThrow(() => notify("delete_page", target));
});

it("releases an unanswered form if the SDK cannot sign the state and rejects missing scopes", async () => {
  assert.throws(() => requestScope({}), /Missing MCP request scope/);
  const ctx = { mcpReq: { requestState: () => undefined } };
  assert.equal(requestInput({}, "search_pages", {}, ctx), undefined);
  const session = await open("legacy", {}, { capabilities: { elicitation: { form: {} } } });
  const mint = vi.spyOn(requestState, "mint").mockRejectedValueOnce(Error("signing failed"));
  try {
    await assert.rejects(requestInput(session.server, "search_pages", {}, ctx), /signing failed/);
  } finally {
    mint.mockRestore();
    await session.close();
  }
});
