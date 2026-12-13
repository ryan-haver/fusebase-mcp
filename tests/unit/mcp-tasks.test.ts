import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { taskTransport } from "../../src/task-subscriptions.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  TASKS_EXTENSION_ID_V2 as id, CreateTaskResultV2Schema, GetTaskResultV2Schema, DetailedTaskV2Schema,
  UpdateTaskResultV2Schema, hasTaskServerCapabilityV2, TaskStatusNotificationV2Schema, readAcceptedTaskIdsV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { z } from "zod";
import { it, expect, vi } from "vitest";
import { startHttpServer } from "../../src/http-server.js";
import { createFusebaseServer } from "../../src/server.js";
import { closeTasks, ReadTasks, taskDelay } from "../../src/mcp-tasks.js";
import { requestSignal, waitForRequest } from "../../src/request-context.js";
import { ToolRuntime } from "../../src/tool-runtime.js";
import { fakeClient } from "./helpers/server.js";
import { modernHttp } from "./helpers/modern-http.js";

const capabilities = { extensions: { [id]: {} } };
const page = { name: "get_page_content", arguments: { pageId: "page", workspaceId: "workspace" } };
const document = { format: "html", text: "<p>Review this</p>" };

function controlledRead() {
  let finish!: (value: typeof document) => void;
  const pending = new Promise<typeof document>(resolve => { finish = resolve; });
  return { pending, finish };
}

it.each([
  { denyTools: ["get_page_content", "search_pages"], expected: false },
  { denyTools: ["get_page_content", "search_pages"], allTools: true, expected: true },
  { allowTools: ["get_database_rows"], expected: true },
  { allowTools: ["check_version"], expected: false },
])("advertises tasks only for a policy with eligible reads, %o", async ({ expected, ...policy }) => {
  const server = () => createFusebaseServer({ stateless: true, taskAfterMs: 100, buildClient: () => fakeClient(), ...policy }).server;
  const handle = await startHttpServer({
    host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1"], allowedOrigins: [], maxSessions: 4,
  }, server, { version: "test" });
  const call = modernHttp(`http://127.0.0.1:${handle.port}`, capabilities);
  try {
    expect(hasTaskServerCapabilityV2((await call("server/discover", {})).result.capabilities)).toBe(expected);
  } finally { await handle.close(); }
});

it("promotes slow reads only after negotiation and serves SDK-validated results on separate HTTP requests", async () => {
  const { pending, finish } = controlledRead();
  const runtime = new ToolRuntime(2);
  const readPageDocument = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(document);
  const appendPageContent = vi.fn(async () => { await waitForRequest(25); return { success: true }; });
  const handle = await startHttpServer({
    host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1"], allowedOrigins: [], maxSessions: 4,
  }, () => createFusebaseServer({
    stateless: true, taskAfterMs: 10, runtime, buildClient: () => fakeClient({ readPageDocument, appendPageContent }),
  }).server, { version: "test", runtime });
  const base = `http://127.0.0.1:${handle.port}`;
  const call = modernHttp(base, capabilities);
  const plain = modernHttp(base);
  try {
    expect(hasTaskServerCapabilityV2((await call("server/discover", {})).result.capabilities)).toBe(true);
    const version = { name: "check_version", arguments: {} };
    const ui = modernHttp(base, {
      extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } }, elicitation: { form: {} },
    });
    for (const [client, backgroundReads, forms] of [[call, true, false], [ui, false, true], [plain, false, false]] as const) {
      const reply = await client("tools/call", version);
      expect(reply.result.structuredContent).toMatchObject({ mcp: { features: {
        backgroundReads, taskAfterMs: 10, sessionCompletions: false, clientSupportsExplorer: forms, interactiveForms: forms,
      } } });
    }
    const { result } = await call("tools/call", page);
    const { taskId } = CreateTaskResultV2Schema.parse(result);
    expect(result).toMatchObject({ status: "working", ttlMs: 300_000, pollIntervalMs: 1000 });
    expect(result).not.toHaveProperty("content");
    expect(runtime.snapshot().active).toBe(1);
    expect(GetTaskResultV2Schema.parse((await call("tasks/get", { taskId })).result).status).toBe("working");
    for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) {
      expect((await plain(method, { taskId })).error).toMatchObject({ code: -32021 });
      expect((await call(method, { taskId: "missing" })).error).toMatchObject({ code: -32602 });
    }
    expect((await call("tasks/get", { taskId }, { "Mcp-Name": "different" })).error?.code).toBe(-32020);
    const update = await call("tasks/update", { taskId, inputResponses: { stale: { action: "decline" } } });
    expect(UpdateTaskResultV2Schema.parse(update.result).resultType).toBe("complete");
    const listen = { notifications: { taskIds: [taskId, "missing", taskId] } };
    expect((await plain("subscriptions/listen", listen)).error).toMatchObject({
      code: -32021, data: { requiredCapabilities: capabilities },
    });
    expect((await call("subscriptions/listen", { notifications: { taskIds: [false] } })).error?.code).toBe(-32602);
    const mixed = { notifications: { ...listen.notifications, resourceSubscriptions: ["fusebase://workspaces/workspace/pages/page/markdown"] } };
    const cancelledSubscription = await call.raw("subscriptions/listen", mixed);
    await cancelledSubscription.body!.cancel();
    const metrics = async () => (await (await fetch(base + "/metrics")).text());
    await vi.waitFor(async () => expect(await metrics()).toContain('fusebase_mcp_sessions{transport="subscription"} 0'));
    const reader = (await call.raw("subscriptions/listen", listen)).body!
      .pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
    const next = async () => JSON.parse((await reader.read()).value!.data);
    const ack = await next();
    expect(readAcceptedTaskIdsV2(ack.params)).toEqual([taskId]);
    finish(document);
    const notification = await next();
    expect(notification.params._meta).toEqual(ack.params._meta);
    expect(TaskStatusNotificationV2Schema.parse(notification).params).toMatchObject({
      taskId, status: "completed", result: { content: [{ text: document.text }] },
    });
    expect((await next()).result.resultType).toBe("complete");
    expect((await reader.read()).done).toBe(true);
    await vi.waitFor(() => expect(runtime.snapshot().active).toBe(0));
    const completed = GetTaskResultV2Schema.parse((await call("tasks/get", { taskId })).result);
    expect(completed).toMatchObject({
      status: "completed", taskId, result: { content: [{ text: document.text }], structuredContent: { format: "html" } },
    });
    expect((await call("tools/call", page)).result.resultType).toBe("complete");
    expect((await plain("tools/call", page)).result.resultType).toBe("complete");
    const write = await call("tools/call", { name: "append_page_content", arguments: { ...page.arguments, markdown: "ok" } });
    expect(write.result).toMatchObject({ resultType: "complete", structuredContent: { contentWritten: true } });
    expect(appendPageContent).toHaveBeenCalledOnce();
    const stream = (await call.raw("subscriptions/listen", mixed)).body!
      .pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
    const read = async () => JSON.parse((await stream.read()).value!.data);
    expect((await read()).params.notifications).toMatchObject({ taskIds: [taskId], resourceSubscriptions: mixed.notifications.resourceSubscriptions });
    expect((await read()).method).toBe("notifications/tasks");
    await call("tools/call", { name: "append_page_content", arguments: { ...page.arguments, markdown: "again" } });
    expect((await read()).params.uri).toBe(mixed.notifications.resourceSubscriptions[0]);
    await stream.cancel();
    await vi.waitFor(async () => expect(await metrics()).toContain('fusebase_mcp_sessions{transport="subscription"} 0'));
  } finally { finish(document); await handle.close(); }
});

it("supports native SDK task cancellation, profile isolation, and tool-level errors over stdio", async () => {
  const runtime = new ToolRuntime(2);
  let signal: AbortSignal | undefined;
  const thirdRead = controlledRead();
  const readPageDocument = vi.fn()
    .mockImplementationOnce(async () => { signal = requestSignal(); await waitForRequest(5000); return document; })
    .mockImplementationOnce(async () => { await waitForRequest(70); throw new Error("No page found"); })
    .mockReturnValueOnce(thirdRead.pending);
  const { server } = createFusebaseServer({ taskAfterMs: 5, runtime, buildClient: () => fakeClient({ readPageDocument }) });
  const client = new Client({ name: "tasks", version: "1" }, {
    versionNegotiation: { mode: "auto" },
    extensions: [{ id, setup(ctx) { ctx.acceptResultType("tools/call", "task"); } }],
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const sent = vi.spyOn(remote, "send");
  const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
  const launch = async () => client.request({ method: "tools/call", params: page }, CreateTaskResultV2Schema);
  // The SDK strips the "complete" wire discriminant before custom schema validation.
  const poll = (taskId: string) => client.request({ method: "tasks/get", params: { taskId } }, DetailedTaskV2Schema);
  try {
    await client.connect(local);
    const { taskId } = await launch();
    expect((await poll(taskId)).status).toBe("working");
    const filter = { taskIds: [taskId], toolsListChanged: true };
    const subscription = await client.listen(filter);
    expect(subscription.honoredFilter.toolsListChanged).toBe(true);
    await client.request({ method: "tasks/cancel", params: { taskId } }, z.object({}));
    expect(signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(runtime.snapshot().cancelled).toBe(1));
    expect((await poll(taskId)).status).toBe("cancelled");
    const messages = () => sent.mock.calls.map(([msg]) => msg).filter(msg => "method" in msg && msg.method === "notifications/tasks");
    expect(messages()).toHaveLength(1);
    expect(TaskStatusNotificationV2Schema.parse(messages()[0]).params).toMatchObject({ status: "cancelled", taskId });
    await subscription.close();
    const second = await launch();
    await vi.waitFor(() => expect(runtime.snapshot().active).toBe(0));
    expect(await poll(second.taskId)).toMatchObject({ status: "completed", result: { isError: true } });
    const third = await launch();
    const nextFilter = { ...filter, taskIds: [third.taskId] };
    await client.listen(nextFilter);
    const switched = await client.callTool({ name: "switch_active_profile", arguments: { profile: "alternate" } });
    expect(switched.structuredContent).toEqual({ activeProfile: "alternate" });
    thirdRead.finish(document);
    await vi.waitFor(() => expect(runtime.snapshot().active).toBe(0));
    expect(messages()).toHaveLength(1);
    await expect(poll(second.taskId)).rejects.toMatchObject({ code: -32602 });
  } finally { thirdRead.finish(document); closeTasks(server); await client.close(); await connection.close(); }
});

it("keeps requested progress until promotion and stops sending on the original stream afterward", async () => {
  const slow = controlledRead();
  const readPageDocument = vi.fn().mockResolvedValueOnce(document).mockReturnValueOnce(slow.pending);
  const { server } = createFusebaseServer({ taskAfterMs: 50, buildClient: () => fakeClient({ readPageDocument }) });
  const client = new Client({ name: "tasks", version: "1" }, {
    versionNegotiation: { mode: "auto" },
    extensions: [{ id, setup(ctx) { ctx.acceptResultType("tools/call", "task"); } }],
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const sent = vi.spyOn(remote, "send");
  const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
  try {
    await client.connect(local);
    const messages: number[] = [];
    const onprogress = (event: { progress: number }) => { messages.push(event.progress); };
    const fast = await client.callTool(page, { onprogress });
    expect(fast.isError).toBeFalsy();
    expect(messages).toEqual([0, 1]);
    const { taskId } = await client.request({ method: "tools/call", params: page }, CreateTaskResultV2Schema, { onprogress });
    expect(messages).toEqual([0, 1, 0]);
    slow.finish(document);
    await vi.waitFor(async () => {
      const result = await client.request({ method: "tasks/get", params: { taskId } }, DetailedTaskV2Schema);
      expect(result.status).toBe("completed");
    });
    expect(sent.mock.calls.filter(([msg]) => "method" in msg && msg.method === "notifications/progress")).toHaveLength(3);
  } finally { slow.finish(document); closeTasks(server); await client.close(); await connection.close(); }
});

it("expires and aborts unfinished reads, bounds retained content, and validates operator controls", async () => {
  expect(taskDelay(undefined, false)).toBe(2000);
  expect(taskDelay(undefined, true)).toBe(0);
  expect(taskDelay("0", false)).toBe(0);
  expect(() => taskDelay("1.2", false)).toThrow("FUSEBASE_TASK_AFTER_MS");
  vi.useFakeTimers();
  const pool = new ReadTasks();
  try {
    let signal: AbortSignal | undefined;
    const started = pool.run("search_pages", "owner", 10, new AbortController().signal, async inner => {
      signal = inner;
      await new Promise<void>(resolve => inner.addEventListener("abort", () => resolve()));
      return {};
    });
    await vi.advanceTimersByTimeAsync(11);
    const key = String((await started).taskId);
    const get = () => pool.get(key, "owner", () => true);
    expect(get().info.status).toBe("working");
    expect(() => pool.get(key, "other", () => true)).toThrow("Unknown");
    expect(() => pool.get(key, "owner", () => false)).toThrow("Unknown");
    await vi.advanceTimersByTimeAsync(300_001);
    expect(signal?.aborted).toBe(true);
    expect(get).toThrow("expired");
    const large = pool.run("export_csv", "owner", 1, new AbortController().signal, async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return { content: [{ type: "text", text: "a".repeat(5 * 1024 * 1024) }] };
    });
    await vi.advanceTimersByTimeAsync(6);
    const entry = pool.get(String((await large).taskId), "owner", () => true);
    expect(entry.result).toContain("too large");
    expect(entry.bytes).toBeLessThan(512);
  } finally { pool.close(); vi.useRealTimers(); }
});
