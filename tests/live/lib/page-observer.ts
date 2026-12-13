import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { CreateTaskResultV2Schema, DetailedTaskV2Schema, TASKS_EXTENSION_ID_V2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { z } from "zod";
import { assert, assertEqual, ROOT_DIR } from "./harness.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const pollResult = z.object({
  cursor: z.string().min(1), nextPollMs: z.number().int().positive().max(60_000),
  truncated: z.literal(false), hasMore: z.literal(false),
  events: z.array(z.object({
    name: z.literal("fusebase.page.changed"),
    data: z.object({ workspaceId: z.string(), pageId: z.string(), contentHash: z.string(), uri: z.string() }),
  })),
});
const completedPage = z.object({
  isError: z.literal(false).optional(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1),
  structuredContent: z.object({ contentHash: z.string(), format: z.literal("html") }),
});

export function pageTaskClient() {
  return new Client({ name: "live-read-observer", version: "1" }, {
    versionNegotiation: { mode: "auto" },
    extensions: [{ id: TASKS_EXTENSION_ID_V2, setup(ctx) { ctx.acceptResultType("tools/call", "task"); } }],
  });
}

/** Exercise the same page as the normal lifecycle. Only this reader negotiates tasks. */
export async function startPageObserver() {
  if (process.env.FUSEBASE_MCP_URL || process.env.LIVE_TOKEN_COVERAGE === "1") {
    throw new Error("Extension checks require the local stdio sandbox and one authentication profile.");
  }
  const client = pageTaskClient();
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(ROOT_DIR, "dist", "index.js"), "--transport", "stdio"],
      env: {
        ...process.env as Record<string, string>,
        FUSEBASE_PROFILE: "default", FUSEBASE_TOOLS: "core", FUSEBASE_READ_ONLY: "true",
        FUSEBASE_TASK_AFTER_MS: "1", FUSEBASE_MCP_EVENTS: "true",
      },
      stderr: "ignore",
    }));
    assertEqual(client.getProtocolEra(), "modern", "observer negotiated modern MCP");
    const { tools } = await client.listTools();
    assert(tools.some(t => t.name === "get_page_content") && tools.every(t => t.annotations?.readOnlyHint), "read-only observer");
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function observePage(
  client: Client, workspaceId: string, pageId: string, before: string,
  pause: (ms: number) => Promise<void> = ms => wait(ms),
) {
  const page = { workspaceId, pageId };
  const poll = (cursor: string | null) => client.request({
    method: "events/poll", params: { name: "fusebase.page.changed", arguments: page, cursor },
  }, pollResult);
  const readTask = async () => {
    const progress: number[] = [];
    const task = await client.request({
      method: "tools/call", params: { name: "get_page_content", arguments: { ...page, format: "html" } },
    }, CreateTaskResultV2Schema, { onprogress: event => { progress.push(event.progress); } });
    const { taskId } = task;
    let done = false;
    try {
      assertEqual(task.status, "working", "slow read became a task");
      assert(progress.length > 0, "progress before task promotion");
      for (let i = 0; i < 60; i++) {
        await pause(task.pollIntervalMs ?? 1000);
        const detail = await client.request({ method: "tasks/get", params: { taskId } }, DetailedTaskV2Schema);
        assertEqual(detail.taskId, taskId, "polled the assigned task");
        if (detail.status === "working") continue;
        done = true;
        assert(detail.status === "completed", "read task completed");
        const result = completedPage.parse(detail.result);
        const text = result.content[0].text;
        assertEqual(result.structuredContent.contentHash, digest(text), "task hash matches its page");
        return text;
      }
      throw new Error("Background read did not finish within sixty polls");
    } finally {
      if (!done) await client.request({ method: "tasks/cancel", params: { taskId } }, z.object({}));
    }
  };
  const baseline = await poll(null);
  assertEqual(baseline.events.length, 0, "initial page snapshot");
  const next = Date.now() + baseline.nextPollMs;
  return async (after: string) => {
    assert(before !== after, "the lifecycle changed the page");
    // Respect the event interval. A second server may still see the exact pre-append
    // version. Repeat only that read, never the write or a different unexpected result.
    await pause(Math.max(0, next - Date.now()));
    const deadline = Date.now() + 15_000;
    let text = await readTask();
    for (let i = 0; text === before && i < 5 && Date.now() + 1000 < deadline; i++) {
      await pause(1000);
      text = await readTask();
    }
    assert(text === after, "task returned the appended page");
    const change = await poll(baseline.cursor);
    assertEqual(change.events.length, 1, "one page event after append");
    const { data } = change.events[0];
    assertEqual(data.workspaceId, workspaceId, "event workspace");
    assertEqual(data.pageId, pageId, "event page");
    assertEqual(data.uri, `fusebase://workspaces/${workspaceId}/pages/${pageId}`, "event URI");
    assertEqual(data.contentHash, digest(after), "event hash matches the resource and background task");
  };
}
