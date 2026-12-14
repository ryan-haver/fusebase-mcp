/** Drive the SDK extension handlers, task queue, and both notification transports without a remote service. */
import assert from "node:assert/strict";
import { it, beforeEach, afterEach, vi } from "vitest";
import {
  ProtocolError,
  PROTOCOL_VERSION_META_KEY,
  CLIENT_CAPABILITIES_META_KEY,
  SUBSCRIPTION_ID_META_KEY,
} from "@modelcontextprotocol/server";
import { TASKS_EXTENSION_ID_V2 as id } from "@modelcontextprotocol/ext-tasks/core/v2";
import { ReadTasks, watchTasks, attachTasks, taskExtension } from "../../src/mcp-tasks.js";
import { taskTransport, withTaskNotifications } from "../../src/task-subscriptions.js";
import { eventExtension } from "../../src/mcp-events.js";
import { configureInput, requestInput, requestState } from "../../src/mcp-input.js";
import { toolRuntime } from "../../src/tool-runtime.js";

const version = "2026-07-28";
const envelope = { [PROTOCOL_VERSION_META_KEY]: version, [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [id]: {} } } };
const done = { content: [{ type: "text", text: "done" }] };
const name = "get_page_content";
const ctx = () => ({ mcpReq: { envelope, signal: new AbortController().signal, requestState: () => undefined } });
const handlers = (extension) => {
  const calls = {};
  extension.setup({
    capability: vi.fn(),
    use(method, fn) {
      calls[method] = fn;
    },
    setRequestHandler(method, _, fn) {
      calls[method] = fn;
    },
  });
  return calls;
};
const owner = JSON.stringify(["qa", undefined]);
const pools = [];
function fixture() {
  const pool = new ReadTasks(),
    server = {};
  const scope = { pool, profile: () => "qa", enabled: () => true };
  attachTasks(server, scope);
  pools.push(pool);
  const run = (job, signal = new AbortController().signal) => pool.run(name, owner, 1, signal, job);
  async function launch() {
    const deferred = Promise.withResolvers();
    const task = run(() => deferred.promise);
    await vi.advanceTimersByTimeAsync(2);
    const { taskId } = await task;
    assert(taskId);
    return { taskId, entry: pool.get(taskId, owner, scope.enabled), ...deferred };
  }
  return { run, launch, server, pool, scope };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const pool of pools.splice(0)) pool.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("only exposes a sanitized failure to the owner and clears listeners on failure and cancellation", async () => {
  const { server, pool, launch, scope } = fixture();
  const api = handlers(taskExtension(scope, 1));
  for (const error of [new Error("private message"), new ProtocolError(-32602, "private message")]) {
    const { taskId, entry, reject } = await launch();
    const notify = vi.fn(),
      finished = vi.fn();
    watchTasks(server, [taskId, taskId]).start(notify, finished);
    assert.deepEqual(watchTasks(server, [taskId], "other").ids, []);
    assert.throws(() => api["tasks/update"]({ taskId }, ctx()), /Expected task inputResponses/);
    reject(error);
    await vi.advanceTimersByTimeAsync(0);
    const result = api["tasks/get"]({ taskId }, ctx());
    assert.equal(result.status, "failed");
    assert.equal(result.error.code, error.code ?? -32603);
    assert.doesNotMatch(JSON.stringify(result), /private message/);
    assert.deepEqual(notify.mock.calls, [[result]]);
    assert.equal(finished.mock.calls.length, 1);
    pool.cancel(entry);
    assert.equal(entry.info.status, "failed");
  }
  const { taskId, entry, reject } = await launch();
  pool.cancel(entry);
  reject(Error("late"));
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(api["tasks/get"]({ taskId }, ctx()).status, "cancelled");
  assert.equal(entry.error, undefined);
});

it("stays attached when the queue closes or a caller cancels during the initial wait", async () => {
  const { run, pool } = fixture();
  const controller = new AbortController();
  const future = Promise.withResolvers();
  const pending = run((signal, attached) => {
    signal.addEventListener("abort", () => {
      assert.equal(attached(), true);
    });
    return future.promise;
  }, controller.signal);
  controller.abort();
  await vi.advanceTimersByTimeAsync(5);
  future.resolve(done);
  assert.deepEqual(await pending, done);
  pool.close();
  const inline = vi.fn(async (signal, attached) => ({ signal, attached: attached() }));
  assert.deepEqual(await run(inline, controller.signal), { signal: controller.signal, attached: true });
  assert.equal((await run(inline)).attached, true);
});

it("rechecks the active profile and listener limit between the request and acknowledgment", async () => {
  const { launch, scope, server } = fixture();
  const { taskId, entry, resolve } = await launch();
  const handshake = watchTasks(server, [taskId]);
  const notify = vi.fn(),
    finished = vi.fn();
  scope.profile = () => "other";
  handshake.start(notify, finished);
  assert.equal(notify.mock.calls.length, 0);
  assert.equal(finished.mock.calls.length, 1);
  scope.profile = () => "qa";
  const stops = Array.from({ length: 16 }, () => watchTasks(server, [taskId]).start(notify, finished));
  assert.deepEqual(watchTasks(server, [taskId]).ids, []);
  handshake.start(notify, finished);
  assert.equal(finished.mock.calls.length, 2);
  stops.forEach((stop) => stop());
  assert.equal(entry.listeners.size, 0);
  handshake.start(notify, finished);
  scope.enabled = () => false;
  resolve(done);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(notify.mock.calls.length, 0);
  assert.equal(finished.mock.calls.length, 3);
});

function subscription(taskIds, meta = envelope) {
  return { jsonrpc: "2.0", id: 7, method: "subscriptions/listen", params: { _meta: meta, notifications: { taskIds } } };
}
const ack = {
  jsonrpc: "2.0",
  method: "notifications/subscriptions/acknowledged",
  params: { _meta: { [SUBSCRIPTION_ID_META_KEY]: 7 } },
};
const end = { jsonrpc: "2.0", id: 7, result: {} };

it("forwards an acknowledgement once when all reads finish before the handshake", async () => {
  const { server, launch } = fixture();
  const wire = { start: vi.fn(), close: vi.fn(), send: vi.fn(async () => {}) };
  const transport = taskTransport(wire, server);
  await transport.start();
  const job = await launch();
  wire.onmessage(subscription([job.taskId]));
  job.resolve(done);
  await vi.advanceTimersByTimeAsync(0);
  await transport.send(ack);
  const [first, terminal] = wire.send.mock.calls.map(([msg]) => msg);
  assert.deepEqual(first.params.notifications.taskIds, [job.taskId]);
  assert.equal(terminal.params.status, "completed");
  assert.equal(job.entry.listeners.size, 0);
  const unrelated = { ...ack, params: {} };
  await transport.send(unrelated);
  wire.onmessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} });
  assert.equal(wire.send.mock.calls.length, 3);
  assert.equal(wire.send.mock.calls[2][0], unrelated);
  await transport.close();
});

it("unhooks stdio listeners on shutdown and forwards failed delivery to the transport error handler", async () => {
  const { server, launch } = fixture();
  const wire = { start: vi.fn(), close: vi.fn(), send: vi.fn(async () => {}) };
  const t = taskTransport(wire, server);
  t.onmessage = vi.fn();
  t.onerror = vi.fn();
  await t.start();
  const err = Error("closed");
  wire.onerror(err);
  wire.send.mockRejectedValueOnce(err);
  wire.onmessage(subscription(Array(65).fill("too many")));
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(t.onerror.mock.calls.length, 2);
  assert.equal(t.onmessage.mock.calls.length, 0);
  const first = await launch();
  wire.onmessage(subscription([first.taskId]));
  await t.send(ack);
  wire.send.mockRejectedValueOnce(err);
  first.resolve(done);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(t.onerror.mock.calls.length, 3);
  const second = await launch();
  wire.onmessage(subscription([second.taskId]));
  await t.send(ack);
  assert.equal(second.entry.listeners.size, 1);
  await t.close();
  assert.equal(wire.close.mock.calls.length, 1);
  assert.equal(second.entry.listeners.size, 0);
  second.resolve(done);
});

function events(server, taskIds, { aborted = false } = {}) {
  let upstream;
  const cancel = vi.fn();
  const input = new globalThis.ReadableStream({
    start(c) {
      upstream = c;
    },
    cancel,
  });
  const raw = new Response(input, { headers: { "Content-Type": "text/event-stream" } });
  const controller = new AbortController();
  if (aborted) controller.abort();
  const req = new globalThis.Request("https://example.invalid/mcp", { signal: controller.signal });
  const servers = new WeakMap([[req, server]]);
  const handler = withTaskNotifications({ fetch: async () => raw }, servers);
  return {
    raw,
    response: handler.fetch(req, { parsedBody: subscription(taskIds) }),
    cancel,
    send: (msg) =>
      upstream.enqueue(
        new TextEncoder().encode("data: " + (typeof msg === "string" ? msg : JSON.stringify(msg)) + "\n\n"),
      ),
    abort: () => controller.abort(),
    fail: (reason) => upstream.error(reason),
    finish: () => upstream.close(),
  };
}

it("leaves unmatched task filters with the SDK and shuts down already-aborted listeners", async () => {
  const { server, launch } = fixture();
  const unmatched = events(server, ["missing"]);
  assert.equal(await unmatched.response, unmatched.raw);
  unmatched.finish();
  const active = await launch();
  const listener = events(server, [active.taskId], { aborted: true });
  assert.equal(await (await listener.response).text(), "");
  assert.equal(active.entry.listeners.size, 0);
  active.resolve(done);
});

it.each([9, 13])("releases pending listeners if %i tasks fill the stream before the first read", async (count) => {
  const { server, launch } = fixture();
  const jobs = [];
  for (let i = 0; i < count; i++) jobs.push(await launch());
  const pending = count === 13 ? await launch() : undefined;
  const all = pending ? [...jobs, pending] : jobs;
  const stream = events(
    server,
    all.map((job) => job.taskId),
  );
  const response = await stream.response;
  for (const job of jobs) job.resolve(done);
  await vi.advanceTimersByTimeAsync(0);
  // Acknowledge only after the task results are ready. The last frame may itself exceed capacity.
  stream.send(ack);
  stream.send(end);
  await vi.advanceTimersByTimeAsync(1);
  await assert.rejects(response.body.getReader().read(), /fell behind/);
  for (const job of all) assert.equal(job.entry.listeners.size, 0);
  pending?.resolve(done);
  stream.abort();
});

it("holds one combined response until the last of two asynchronous reads finishes", async () => {
  const { server, launch } = fixture();
  const a = await launch();
  const b = await launch();
  const stream = events(server, [a.taskId, b.taskId]);
  const reader = (await stream.response).body.getReader();
  const next = async () => new TextDecoder().decode((await reader.read()).value);
  stream.send(ack);
  stream.send(end);
  assert.match(await next(), /acknowledged/);
  b.resolve(done);
  assert.match(await next(), new RegExp(b.taskId));
  assert.equal(a.entry.listeners.size, 1);
  a.resolve(done);
  assert.match(await next(), new RegExp(a.taskId));
  assert.match(await next(), /"id":7,"result"/);
  assert.equal((await reader.read()).done, true);
});

it("emits keepalives, then the terminal task, then the SDK response and no more heartbeats", async () => {
  const { server, launch } = fixture();
  const active = await launch();
  const stream = events(server, [active.taskId]);
  const reader = (await stream.response).body.getReader();
  const decode = async () => new TextDecoder().decode((await reader.read()).value);
  stream.send(ack);
  assert.match(await decode(), new RegExp(active.taskId));
  stream.send(end);
  await vi.advanceTimersByTimeAsync(15000);
  assert.equal(await decode(), ": keepalive\n\n");
  active.resolve(done);
  assert.match(await decode(), /notifications\/tasks/);
  assert.match(await decode(), /"result"/);
  assert.equal((await reader.read()).done, true);
  assert.equal(active.entry.listeners.size, 0);
});

it.each(["abort", "cancel", "close", "malformed", "slow", "upstream failure"])(
  "releases all stream listeners after %s",
  async (mode) => {
    const { server, launch } = fixture();
    const active = await launch();
    const stream = events(server, [active.taskId]);
    const reader = (await stream.response).body.getReader();
    stream.send(ack);
    await reader.read();
    assert.equal(active.entry.listeners.size, 1);
    if (mode === "upstream failure") {
      stream.fail(new Error("lost connection"));
      await assert.rejects(reader.read(), /lost connection/);
    } else if (mode === "malformed") {
      stream.send("{");
      await assert.rejects(reader.read(), SyntaxError);
    } else if (mode === "slow") {
      const next = { jsonrpc: "2.0", method: "notifications/resources/list_changed" };
      for (let i = 0; i < 12; i++) stream.send(next);
      await vi.advanceTimersByTimeAsync(5);
      await assert.rejects(reader.read(), /fell behind/);
    } else {
      if (mode === "abort") stream.abort();
      if (mode === "close") stream.finish();
      if (mode === "cancel") await reader.cancel();
      assert.equal((await reader.read()).done, true);
    }
    assert.equal(active.entry.listeners.size, 0);
    active.resolve(done);
  },
);

it("rejects event polls if the profile changes during a read and checks the revision and arguments", async () => {
  const server = {};
  let profile = "before";
  const active = () => profile;
  configureInput(server, active, "writes");
  const provider = async () => ({
    async getViewSchema() {
      profile = "after";
      return { schemaHash: "a".repeat(64) };
    },
  });
  const api = handlers(eventExtension(() => server, active, provider));
  assert.throws(() => api["events/list"]({}, { mcpReq: {} }), /Events require/);
  assert.throws(() => api["events/list"]({ cursor: "unsupported" }, ctx()), /event arguments/);
  const poll = (args) => api["events/poll"]({ name: "fusebase.schema.changed", arguments: args }, ctx());
  await assert.rejects(poll({ viewId: "v" }), { code: -32602 });
  await assert.rejects(poll({ dashboardId: "d", viewId: "v" }), { code: -32024 });
  assert.equal(toolRuntime(server).snapshot("event_poll").active, 0);
});

it("bounds pending review forms and frees expired slots without starting upstream work", async () => {
  const server = { server: { getClientCapabilities: () => ({ elicitation: { form: {} } }) } };
  configureInput(server, () => undefined, "writes");
  const mint = vi.spyOn(requestState, "mint").mockResolvedValue("synthetic");
  const form = ctx();
  form.mcpReq.envelope = { ...envelope, [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } } };
  const ask = () => requestInput(server, "search_pages", { workspaceId: "w" }, form);
  for (let n = 0; n < 2048; n++) await ask();
  const blocked = await ask();
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /Too many requests/);
  assert.equal(mint.mock.calls.length, 2048);
  vi.setSystemTime(Date.now() + 300001);
  assert.equal((await ask()).resultType, "input_required");
  assert.equal(mint.mock.calls.length, 2049);
});
