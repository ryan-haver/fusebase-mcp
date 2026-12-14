import { Client, InMemoryTransport, type ElicitResult } from "@modelcontextprotocol/client";
import { taskTransport } from "../../src/task-subscriptions.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { describe, it, expect, vi } from "vitest";
import { startHttpServer } from "../../src/http-server.js";
import { createFusebaseServer } from "../../src/server.js";
import { policyFromEnvironment } from "../../src/settings.js";
import { FusebaseCliManager } from "../../src/cli-manager.js";
import { ToolRuntime } from "../../src/tool-runtime.js";
import { pageContentHash } from "../../src/content-hash.js";
import { fakeClient, startServer } from "./helpers/server.js";
import { modernHttp } from "./helpers/modern-http.js";

const target = { workspaceId: "ws", pageId: "p" };
const deletion = { name: "delete_page", arguments: target };
const capabilities = { elicitation: { form: {} } };
const accepted = { action: "accept", content: { confirmed: true } } as const;

describe.each(["auto", "legacy"] as const)("input on %s clients", mode => {
  it("reviews only confirmed native replacements and keeps draft text out of forms", async () => {
    const markdownNote = vi.fn().mockResolvedValue({ globalId: "p", revision: 3 });
    const provider = vi.fn(() => fakeClient({ markdownNote }));
    const { server } = createFusebaseServer({ buildClient: provider, review: "destructive" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
    const client = new Client({ name: "forms", version: "1" }, { versionNegotiation: { mode }, capabilities });
    const messages: string[] = [];
    const name = "update_page_content";
    const args = { ...target, contentVersion: "markdown_v3", revision: 2, markdown: "private draft 📄" };
    client.setRequestHandler("elicitation/create", (request): ElicitResult => {
      messages.push(request.params.message);
      return messages.length === 1 ? { action: "decline" } : accepted;
    });
    try {
      await client.connect(local);
      await client.listTools();
      expect((await client.callTool({ name, arguments: args })).structuredContent).toMatchObject({ contentWritten: false });
      expect(messages).toHaveLength(0);
      const request = { name, arguments: { ...args, confirm: true } };
      expect((await client.callTool(request)).isError).toBe(true);
      expect(provider).not.toHaveBeenCalled();
      expect((await client.callTool(request)).structuredContent).toMatchObject({ contentWritten: true, revision: 3 });
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain(pageContentHash(args.markdown));
      expect(messages[0]).toContain("revision = 2");
      expect(messages[0]).not.toContain(args.markdown);
      expect(markdownNote).toHaveBeenCalledExactlyOnceWith("ws", {
        action: "replace", pageId: "p", revision: 2, markdown: args.markdown, confirm: true,
      });
    } finally { await client.close(); await connection.close(); }
  });

  it("waits outside the work budget, validates acceptance, and calls a write only once", async () => {
    const audit = vi.fn();
    const runtime = new ToolRuntime(1, audit);
    const deletePage = vi.fn().mockResolvedValue(undefined);
    const searchPages = vi.fn().mockResolvedValue({ match: "title", pages: [] });
    const provider = vi.fn(() => fakeClient({ deletePage, searchPages }));
    const { server } = createFusebaseServer({ buildClient: provider, runtime });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
    const client = new Client({ name: "forms", version: "1" }, { versionNegotiation: { mode }, capabilities });
    const messages: string[] = [];
    let response: "decline" | "cancel" | "accept" | "unchecked" | "search" = "decline";
    client.setRequestHandler("elicitation/create", (request): ElicitResult => {
      expect(runtime.snapshot().active).toBe(0);
      messages.push(request.params.message);
      if (response === "search") return { action: "accept", content: { query: "  Project  " } };
      if (response === "unchecked") return { action: "accept", content: { confirmed: false } };
      return response === "accept" ? accepted : { action: response };
    });
    try {
      await client.connect(local);
      await client.listTools();
      for (const answer of ["decline", "cancel", "unchecked"] as const) {
        response = answer;
        expect(await client.callTool(deletion)).toMatchObject({ isError: true, _meta: { started: false } });
      }
      expect(provider).not.toHaveBeenCalled();
      expect(messages).toHaveLength(3);
      expect(messages[0]).toContain("pageId = p");
      response = "accept";
      expect((await client.callTool(deletion)).isError).toBeFalsy();
      expect(deletePage).toHaveBeenCalledExactlyOnceWith("ws", "p");
      response = "search";
      expect((await client.callTool({ name: "search_pages", arguments: { workspaceId: "ws" } })).structuredContent)
        .toMatchObject({ match: "title", pages: [] });
      expect(searchPages).toHaveBeenCalledExactlyOnceWith("ws", { query: "Project", limit: 20, offset: 0 });
      expect(messages).toHaveLength(5);
      expect(runtime.inputSnapshot()).toEqual({ requested: 5, declined: 3, accepted: 2, blocked: 0, invalid: 0, skipped: 0 });
      expect(runtime.snapshot()).toMatchObject({ active: 0, success: 2, error: 0 });
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: "tool_input", tool: "delete_page", outcome: "declined" }));
      expect(JSON.stringify(audit.mock.calls)).not.toMatch(/Project|pageId|workspaceId|confirmed|requestState/);
    } finally { await client.close(); await connection.close(); }
  });
});

it("supports strict operator policy and retains direct input for non-interactive clients", async () => {
  expect(() => policyFromEnvironment({ FUSEBASE_REVIEW: "sometimes" })).toThrow("FUSEBASE_REVIEW");
  for (const review of ["auto", "off", "destructive", "writes"] as const) {
    const deletePage = vi.fn();
    const appendPageContent = vi.fn().mockResolvedValue({ success: true });
    const runtime = new ToolRuntime();
    const session = await startServer(fakeClient({ deletePage, appendPageContent }), { review, runtime });
    try {
      const blocked = review === "destructive" || review === "writes";
      expect((await session.callText("delete_page", target)).isError).toBe(blocked);
      expect(deletePage).toHaveBeenCalledTimes(blocked ? 0 : 1);
      await session.callText("append_page_content", { ...target, markdown: "text" });
      expect(appendPageContent).toHaveBeenCalledTimes(review === "writes" ? 0 : 1);
      expect((await session.callText("search_pages", { workspaceId: "ws" })).text).toContain("Provide query");
      expect(runtime.inputSnapshot()).toMatchObject({
        blocked: 1 + Number(blocked) + Number(review === "writes"), skipped: Number(review === "auto"),
      });
    } finally { await session.close(); }
  }
});

it("permits known direct reads only on their matching gateway and reviews unrecognized names", async () => {
  const toolCall = vi.fn(async () => ({ ok: true }));
  const session = await startServer(fakeClient({ gateBridge: { toolCall } }), { tier: "all", review: "writes" });
  try {
    const read = (opId: string, target: string) => session.callText("fusebase_direct_tool_call", { opId, target });
    for (const opId of ["getHealth", "listIsolatedStores", "listIsolatedStoreStages", "listIsolatedStoreRevisions", "getIsolatedStoreSqlMigrationStatus"]) {
      expect((await read(opId, "gate")).isError, opId).toBe(false);
      expect((await read(opId, "dashboards")).text, opId).toContain("requires review");
    }
    expect((await read("getDashboardView", "dashboards")).isError).toBe(false);
    expect((await read("getDashboardView", "gate")).text).toContain("requires review");
    expect((await read("listIsolatedStoreMigrations", "gate")).text).toContain("requires review");
    expect((await read("newOperation", "gate")).text).toContain("requires review");
    expect(toolCall).toHaveBeenCalledTimes(6);
  } finally { await session.close(); }
});

it("previews access removal and visitor access in the hosted app review", async () => {
  const { server } = createFusebaseServer({ buildClient: () => fakeClient(), allTools: true });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
  const client = new Client({ name: "app-review", version: "1" }, { versionNegotiation: { mode: "auto" }, capabilities });
  const messages: string[] = [];
  client.setRequestHandler("elicitation/create", request => {
    messages.push(request.params.message);
    return { action: "decline" as const };
  });
  const update = vi.spyOn(FusebaseCliManager, "updateApp").mockRejectedValue(new Error("Unexpected update"));
  try {
    await client.connect(local);
    for (const access of ["", "orgRole:owner, visitor", "orgRole:owner"]) {
      const result = await client.callTool({ name: "fusebase_cli_app_update", arguments: { appIdOrPath: "test-app", access } });
      expect(result.isError).toBe(true);
    }
    expect(messages[0]).toContain("removes ALL app access grants");
    expect(messages[1]).toContain("visitor access");
    expect(messages[2]).toContain("replaces the entire app access list");
    expect(messages[2]).not.toContain("visitor access");
    expect(update).not.toHaveBeenCalled();
  } finally { update.mockRestore(); await client.close(); await connection.close(); }
});

it("shows implicit organization scope and expiry in the token review without starting token creation", async () => {
  const buildClient = vi.fn(() => fakeClient());
  const { server } = createFusebaseServer({ buildClient, allTools: true });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
  const client = new Client({ name: "token-review", version: "1" }, { versionNegotiation: { mode: "auto" }, capabilities });
  const messages: string[] = [];
  client.setRequestHandler("elicitation/create", request => {
    messages.push(request.params.message);
    return { action: "decline" as const };
  });
  try {
    await client.connect(local);
    const invoke = (extra: Record<string, unknown>) => client.callTool({ name: "fusebase_token_create", arguments: {
      name: "synthetic", scopes: [], permissions: ["notes.read"], ...extra,
    } });
    const expiresAt = "2030-06-01T12:00:00+02:00";
    expect((await invoke({})).isError).toBe(true);
    expect((await invoke({ scopes: [{ scope_type: "client", scope_id: "app" }], expiresAt })).isError).toBe(true);
    for (const extra of [{ name: " " }, { permissions: [" "] }, { expiresAt: "" }, { expiresAt: "2030-06-01" },
      { scopes: [{ scope_type: "org", scope_id: " " }] }]) {
      expect((await invoke(extra)).isError).toBe(true);
    }
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("across the verified organization");
    expect(messages[0]).toContain("No expiry requested");
    expect(messages[1]).toContain("Requested scopes (1)");
    expect(messages[1]).toContain(expiresAt);
    expect(buildClient).not.toHaveBeenCalled();
  } finally { await client.close(); await connection.close(); }
});

it("requires strict approval for sharing, bulk edits, publication and hosted changes without starting the operation", async () => {
  const runtime = new ToolRuntime(1);
  const session = await startServer(fakeClient(), { review: "destructive", tier: "all", runtime });
  const deploy = vi.spyOn(FusebaseCliManager, "executeCommand").mockRejectedValue(new Error("Unexpected CLI call"));
  const update = vi.spyOn(FusebaseCliManager, "updateApp").mockRejectedValue(new Error("Unexpected CLI call"));
  try {
    const cases: [string, Record<string, unknown>][] = [
      ["publish_page_to_portal", { ...target, publish: true }],
      ["update_automation_flow", { flowId: "flow", type: "LOCK_AND_PUBLISH" }],
      ["update_automation_flow", { flowId: "flow", type: "CHANGE_STATUS", status: "ENABLED" }],
      ["fusebase_token_create", { name: "example", scopes: [], permissions: [] }],
      ["batch_put_database_data", { dashboardId: "d", viewId: "v", rows: [{ root_index_value: "id", values: { key: 1 } }] }],
      ["fusebase_cli_init", { name: "sample" }],
      ["create_portal", { workspaceId: "ws", name: "Demo", domain: "demo.example.org", accessMode: "invite-only" }],
      ["create_isolated_store", { alias: "qa-store" }],
      ["create_isolated_store_checkpoint", { storeId: "qa", stage: "dev", label: "qa", confirm: true }],
      ["fusebase_cli_deploy", {}],
      ["fusebase_cli_app_update", { appIdOrPath: "sample" }],
    ];
    for (const [name, args] of cases) {
      const result = await session.callText(name, args);
      expect(result.text, name).toContain("Server policy requires review");
      expect(result.isError).toBe(true);
    }
    expect(runtime.inputSnapshot().blocked).toBe(cases.length);
    expect(runtime.snapshot()).toMatchObject({ active: 0, success: 0, error: 0 });
    expect(deploy).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally { deploy.mockRestore(); update.mockRestore(); await session.close(); }
});

it("uses single-use signed state across independent HTTP requests and rejects changed or stale reviews", async () => {
  const deletePage = vi.fn();
  const handle = await startHttpServer({
    host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1"], allowedOrigins: [], maxSessions: 4,
  }, () => createFusebaseServer({ stateless: true, buildClient: () => fakeClient({ deletePage }) }).server, { version: "test" });
  const call = modernHttp(`http://127.0.0.1:${handle.port}`, capabilities);
  const review = async () => {
    const { result } = await call("tools/call", deletion);
    expect(result).toMatchObject({ resultType: "input_required", inputRequests: { review: { method: "elicitation/create" } } });
    expect(result.requestState).toEqual(expect.any(String));
    return { ...deletion, requestState: result.requestState, inputResponses: { review: accepted } };
  };
  try {
    const first = await review();
    expect(deletePage).not.toHaveBeenCalled();
    expect((await call("tools/call", { ...first, requestState: "invalid" })).error?.code).toBe(-32602);
    expect((await call("tools/call", { ...first, arguments: { ...target, pageId: "p2" } })).result.isError).toBe(true);
    expect((await call("tools/call", first)).result.isError).toBe(true);
    const expired = await review();
    const future = Date.now() + 360_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(future);
    try { expect((await call("tools/call", expired)).error?.code).toBe(-32602); }
    finally { clock.mockRestore(); }
    const last = await review();
    const responses = await Promise.all([call("tools/call", last), call("tools/call", last)]);
    expect(responses.filter(r => r.result.isError)).toHaveLength(1);
    expect(deletePage).toHaveBeenCalledExactlyOnceWith("ws", "p");
  } finally { await handle.close(); }
});
