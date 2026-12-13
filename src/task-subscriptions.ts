/**
 * SDK 2.5 handles subscriptions/listen at the transport boundary, before extension
 * middleware. Let it validate and serve the core filters, and add only taskIds here.
 */
import {
  isJSONRPCRequest, isJSONRPCNotification, MissingRequiredClientCapabilityError, PROTOCOL_VERSION_META_KEY,
  SUBSCRIPTION_ID_META_KEY, type JSONRPCMessage, type JSONRPCNotification, type McpHttpHandler,
  type McpServer, type RequestId, type Transport,
} from "@modelcontextprotocol/server";
import {
  TASKS_EXTENSION_ID_V2, TaskSubscriptionNotificationsV2Schema, hasTaskClientCapabilityV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { watchTasks } from "./mcp-tasks.js";
import { principal } from "./oauth.js";
import { mcp } from "./mcp-version.js";
import { object } from "./upstream-reply.js";

function taskFilter(message: unknown) {
  if (!object(message) || !isJSONRPCRequest(message) || message.method !== "subscriptions/listen") return;
  const { id, params } = message;
  const filter = params?.notifications;
  if (!object(filter) || !("taskIds" in filter) || params?._meta?.[PROTOCOL_VERSION_META_KEY] !== mcp.modernProtocol) return;
  const reject = (code: number, text: string, data?: unknown) =>
    ({ jsonrpc: "2.0" as const, id, error: { code, message: text, data } });
  if (!hasTaskClientCapabilityV2(params)) {
    const missing = new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID_V2]: {} } } });
    return { error: reject(missing.code, missing.message, missing.data) };
  }
  if (!Array.isArray(filter.taskIds) || filter.taskIds.length > 64 ||
      !TaskSubscriptionNotificationsV2Schema.safeParse(filter).success) {
    return { error: reject(-32602, "Expected at most 64 task IDs.") };
  }
  return { id, taskIds: filter.taskIds as string[] };
}

function acknowledgement(message: JSONRPCNotification, ids: string[]) {
  const params = message.params;
  const core = object(params?.notifications) ? params.notifications : {};
  return { ...message, params: { ...params, notifications: { ...core, taskIds: ids } } };
}

function notification(id: RequestId, task: object): JSONRPCNotification {
  return {
    jsonrpc: "2.0", method: "notifications/tasks",
    params: { ...task, _meta: { [SUBSCRIPTION_ID_META_KEY]: id } },
  };
}

/** Keep one request ID space for mixed task, resource and list filters on the same wire. */
export function taskTransport(wire: Transport, server: McpServer): Transport {
  const opening = new Map<RequestId, string[]>();
  const listening = new Map<RequestId, () => void>();
  function remove(id: RequestId) {
    opening.delete(id);
    listening.get(id)?.();
    listening.delete(id);
  }
  function clear() {
    opening.clear();
    for (const stop of listening.values()) stop();
    listening.clear();
  }
  const transport: Transport = {
    start() {
      wire.onerror = error => transport.onerror?.(error);
      wire.onclose = () => { clear(); transport.onclose?.(); };
      wire.onmessage = (message, extra) => {
        const filter = taskFilter(message);
        if (filter?.error) {
          void wire.send(filter.error).catch(error => transport.onerror?.(error));
          return;
        }
        if (isJSONRPCRequest(message) && message.method === "subscriptions/listen") {
          remove(message.id);
          if (filter?.taskIds.length) opening.set(message.id, filter.taskIds);
        } else if (isJSONRPCNotification(message) && message.method === "notifications/cancelled") {
          const id = message.params?.requestId;
          if (typeof id === "string" || typeof id === "number") remove(id);
        }
        transport.onmessage?.(message, extra);
      };
      return wire.start();
    },
    async send(message, options) {
      if (isJSONRPCNotification(message) && message.method === "notifications/subscriptions/acknowledged") {
        const id = message.params?._meta?.[SUBSCRIPTION_ID_META_KEY];
        if (typeof id === "number" || typeof id === "string") {
          const requested = opening.get(id);
          if (requested) {
            opening.delete(id);
            const tasks = watchTasks(server, requested);
            const sent = wire.send(acknowledgement(message, tasks.ids), options);
            // send() queues messages in order, including a result that finished during setup.
            let finished = false;
            const stop = tasks.start(task => {
              void wire.send(notification(id, task)).catch(error => transport.onerror?.(error));
            }, () => { listening.delete(id); finished = true; });
            if (!finished) listening.set(id, stop);
            return sent;
          }
        }
      } else if ("id" in message && message.id != null) remove(message.id);
      return wire.send(message, options);
    },
    close() { clear(); return wire.close(); },
  };
  return transport;
}

/** Extend a validated SDK stream. An empty core filter completes immediately, so hold its
 * closing response until every accepted task is terminal, expired or cancelled. */
export function withTaskNotifications(handler: McpHttpHandler, servers: WeakMap<Request, McpServer>): Pick<McpHttpHandler, "fetch"> {
  return {
    async fetch(request, options) {
      const filter = taskFilter(options?.parsedBody);
      const response = await handler.fetch(request, options);
      if (!filter || !response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
        return response;
      }
      if (filter.error) {
        await response.body.cancel();
        return Response.json(filter.error, { status: 400 });
      }
      const tasks = watchTasks(servers.get(request), filter.taskIds, principal(options?.authInfo));
      if (!tasks.ids.length) return response;
      const events = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
      const encoder = new TextEncoder();
      let stop: (() => void) | undefined;
      let closed = false;
      let heartbeat: NodeJS.Timeout | undefined;
      let output: ReadableStreamDefaultController<Uint8Array>;
      const abort = () => {
        if (closed) return;
        cleanup();
        output.close();
      };
      const cleanup = () => {
        if (closed) return;
        closed = true;
        stop?.();
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", abort);
        void events.cancel().catch(() => {});
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          output = controller;
          if (request.signal.aborted) { abort(); return; }
          request.signal.addEventListener("abort", abort, { once: true });
          let completed = false;
          let closing: JSONRPCMessage | undefined;
          const emit = (message: JSONRPCMessage) => {
            if (closed) return;
            if ((controller.desiredSize ?? 0) < -8) {
              cleanup();
              controller.error(new Error("Subscription consumer fell behind. Poll tasks/get for the current result."));
              return;
            }
            controller.enqueue(encoder.encode("event: message\ndata: " + JSON.stringify(message) + "\n\n"));
          };
          const finish = () => {
            if (closed || !closing || !completed) return;
            emit(closing);
            if (closed) return;
            cleanup();
            controller.close();
          };
          heartbeat = setInterval(() => {
            if (!closed && (controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(": keepalive\n\n"));
          }, 15_000).unref();
          const forward = async () => {
            while (!closed) {
              const event = await events.read();
              if (closed || event.done) break;
              const message: JSONRPCMessage = JSON.parse(event.value.data);
              if (isJSONRPCNotification(message) && message.method === "notifications/subscriptions/acknowledged") {
                emit(acknowledgement(message, tasks.ids));
                stop = tasks.start(task => emit(notification(filter.id, task)), () => { completed = true; finish(); });
                if (closed) stop();
              } else if ("result" in message) {
                closing = message;
                finish();
                return;
              } else emit(message);
            }
            if (!closed) { cleanup(); controller.close(); }
          };
          void forward().catch(error => { if (!closed) { cleanup(); controller.error(error); } });
        },
        cancel: cleanup,
      });
      return new Response(stream, { headers: response.headers });
    },
  };
}
