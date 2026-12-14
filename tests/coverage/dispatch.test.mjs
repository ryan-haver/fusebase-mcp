/** Verify every tool's successful dispatch, output, and handling of a failed service. */
import { it, vi, afterAll } from "vitest";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { example, open } from "./protocol.mjs";
import { article, body, digest, command, identity, argsByName, fixtures, gateway } from "./fixtures.mjs";
import { routes } from "./routes.mjs";
import { scratch } from "./scratch.mjs";
import { FusebaseCliManager } from "../../src/cli-manager.js";

const editor = vi.hoisted(() => vi.fn());
vi.mock("../../src/yjs-ws-writer.js", () => ({ writeContentViaWebSocket: editor }));
const guides = scratch("guides");
mkdirSync(join(guides, article.section));
writeFileSync(join(guides, article.section, article.slug + ".md"), "# " + article.title + "\n\nExample content");
vi.stubEnv("FUSEBASE_GUIDES_DIR", guides);
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
let activeName;
editor.mockImplementation(async (...args) => {
  methods.push(["editor", args]);
  assert.equal(args[0], "example.invalid");
  assert.equal(args[4][0].type, "remote-frame");
  return { success: true };
});
vi.stubGlobal("fetch", async (url, opts) => {
  assert.equal(String(url), "https://download.example.invalid/offline");
  assert.equal(opts?.headers, undefined);
  methods.push(["file", []]);
  return new Response(body);
});
let methods = [];
let testFailure = false;
function dispatch(name, args) {
  methods.push([name, args]);
  if (testFailure) throw Error("Simulated QA service failure");
}
for (const key of [
  "getStatus",
  "executeCommand",
  "update",
  "addSidecar",
  "removeSidecar",
  "listSidecars",
  "createSecret",
  "listSecrets",
  "getLogs",
  "updateApp",
]) {
  assert.equal(typeof FusebaseCliManager[key], "function");
  vi.spyOn(FusebaseCliManager, key).mockImplementation(async (...args) => {
    dispatch("cli." + key, args);
    return key === "getStatus" ? { installed: true, authenticated: true, version: "offline" } : command;
  });
}

function verifySample(name, result, methods, args) {
  switch (name) {
    case "check_session_health":
      assert.equal(result.status, "HEALTHY");
      break;
    case "search_pages":
      assert.equal(result.pages[0].title, "Sample");
      break;
    case "search_guides":
      assert(result.count > 0);
      break;
    case "get_guide":
      assert.equal(result.slug, article.slug);
      break;
    case "list_guide_sections":
      assert(result.total_guides > 0);
      break;
    case "switch_active_profile":
      assert.equal(result.activeProfile, args.profile);
      break;
    case "set_tool_tier":
      assert.equal(result.activeTools, 200);
      break;
    case "stage_portal_page":
      assert.equal(result.published, false);
      assert.equal(result.staged, true);
      break;
    case "download_folder_file":
    case "download_attachment":
      assert.equal(result.sha256, digest);
      assert.equal(result.size, body.length);
      break;
    case "create_automation_flow":
      assert.deepEqual(methods[0][1], [args.displayName, undefined, undefined]);
      assert.deepEqual(result.flow, fixtures.createAutomationFlow);
      break;
    case "update_automation_flow":
      assert.equal(methods[0][1][0], args.flowId);
      assert.deepEqual(methods[0][1][1], {
        type: "CHANGE_NAME",
        displayName: "Sample",
        status: undefined,
        request: undefined,
      });
      assert.equal(result.flow.displayName, args.displayName);
      break;
    case "delete_automation_flow":
      assert.deepEqual(methods[0][1], [args.flowId]);
      assert.deepEqual(result, { success: true, flowId: args.flowId });
      break;
    case "trigger_automation_flow":
    case "fusebase_work_trigger_n8n":
      assert.deepEqual(methods[0][1], [args.flowId, args.payload]);
      assert.deepEqual(
        result.trigger,
        name === "trigger_automation_flow" ? fixtures.triggerAutomationFlow : fixtures.triggerN8nFlow,
      );
      break;
    case "fusebase_cli_deploy":
      assert.equal(methods[0][1][0], "deploy");
      break;
    case "fusebase_cli_init":
      assert.equal(methods[0][1][0], "init");
      break;
    case "fusebase_cli_list_apps":
      assert.equal(methods[0][1][0], "app");
      break;
    case "fusebase_discover_operations":
      assert.equal(result.operations[0].name, "getWorkspaceNote");
      break;
    case "fusebase_direct_tool_call":
      assert.equal(result.result.note.globalId, "fixture");
      break;
    case "create_isolated_store_checkpoint":
      assert.equal(result.revision.hasSnapshot, true);
      break;
    case "create_interactive_app_page":
      assert.equal(result.contentWritten, true);
      assert.equal(result.appUrl, args.appUrl);
      break;
    case "trash_workspace_items":
      assert.equal(result.permanent, false);
      break;
  }
}

const mock = new Proxy(
  {
    host: "example.invalid",
    organizationId: "org",
    getCookie() {
      return activeName === "create_interactive_app_page" ? "offline" : "";
    },
    gateBridge: {
      isConfigured: true,
      protocolVersion: () => "2025-11-25",
      hasGate: true,
      hasDashboards: true,
      async whoami(...args) {
        dispatch("gate.whoami", args);
        return identity;
      },
      async toolsList(...args) {
        dispatch("gate.toolsList", args);
        return [{ name: "getWorkspaceNote" }];
      },
      async toolCall(op, ...args) {
        dispatch("gate." + op, args);
        if (Object.hasOwn(gateway, op)) return globalThis.structuredClone(gateway[op]);
        throw Error("Need fixture for " + op);
      },
    },
  },
  {
    get(target, key) {
      if (typeof key !== "string" || key === "then") return;
      if (key in target) return target[key];
      return (...args) => {
        dispatch(key, args);
        if (!Object.hasOwn(fixtures, key)) throw Error("Need fixture for " + key);
        return globalThis.structuredClone(fixtures[key]);
      };
    },
  },
);
async function exerciseHandlers(mode, fail) {
  const { client, registry, close } = await open(mode, { review: "auto", buildClient: () => mock });
  const errors = [],
    passed = [];
  try {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), Object.keys(routes).sort());
    for (const t of tools) {
      activeName = t.name;
      testFailure = fail;
      if (fail && !routes[t.name].length) continue;
      methods = [];
      const args = { ...example(t.inputSchema), ...argsByName[t.name] };
      try {
        const output = await client.callTool({ name: t.name, arguments: args });
        if (fail) {
          const health = t.name === "check_session_health";
          if (!methods.length) throw Error("missing failure injection");
          assert.equal(methods[0][0], routes[t.name][0]);
          if (health) {
            assert.equal(output.structuredContent.status, "UNREACHABLE");
            assert.equal(output.structuredContent.authenticated, false);
          } else assert.equal(output.isError, true, t.name + " failure");
          if (!output.content[0]?.text || /Output validation error|Input validation error/.test(output.content[0].text))
            throw Error("invalid error shape");
          passed.push([t.name, methods.map(([name]) => name)]);
          continue;
        }
        if (output.isError) throw Error(output.content[0].text);
        const s = registry.get(t.name).outputSchema.parse(output.structuredContent);
        if (s.success === false || s.error || s.confirmationRequired || s.contentWritten === false)
          throw Error("partial " + JSON.stringify(s));
        assert.deepEqual(
          methods.map(([name]) => name),
          routes[t.name],
        );
        verifySample(t.name, s, methods, args);
        passed.push([t.name, methods.map(([name]) => name)]);
      } catch (e) {
        errors.push(t.name + " (" + methods.map(([name]) => name).join(",") + ") " + String(e.message).slice(0, 132));
      }
    }
  } finally {
    await close();
  }
  assert.deepEqual(errors, []);
  assert.equal(new Set(passed.map(([n]) => n)).size, fail ? 192 : 200);
}
for (const mode of ["auto", "legacy"])
  for (const fail of [false, true]) {
    it(mode + (fail ? " service failure" : " valid results"), () => exerciseHandlers(mode, fail));
  }
