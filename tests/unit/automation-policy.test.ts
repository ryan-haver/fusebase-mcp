import { afterEach, describe, expect, it, vi } from "vitest";
import { readOnlyAutomations, skipAutomationWrite, automationWriteTools } from "../live/lib/automation-policy.js";
import { toolReference } from "../../scripts/lib/tool-reference.js";
import { fakeClient, startServer } from "./helpers/server.js";

describe("organization-wide automation fixture policy", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves the default lifecycle and rejects ambiguous configuration", () => {
    vi.stubEnv("FUSEBASE_TEST_AUTOMATIONS", "");
    expect(skipAutomationWrite("create_automation_flow")).toBe(false);
    expect(() => readOnlyAutomations("readonly")).toThrow(/read-only/);
  });

  it("excludes all flow, trigger and folder writes without losing discovery", async () => {
    vi.stubEnv("FUSEBASE_TEST_AUTOMATIONS", "read-only");
    const { tools } = await toolReference();
    const domain = tools.filter(tool => tool.category === "Automations" || tool.name === "fusebase_work_trigger_n8n");
    const blocked = domain.filter(tool => !tool.readOnly).map(tool => tool.name);
    expect(new Set(blocked)).toEqual(new Set(automationWriteTools));
    for (const tool of domain) expect(skipAutomationWrite(tool.name), tool.name).toBe(!tool.readOnly);
    expect(skipAutomationWrite("create_page")).toBe(false);
  });
});

// Exercise the wire contract without creating a flow or invoking a webhook.
const operations = [
  {
    name: "create_automation_flow", method: "createAutomationFlow",
    args: { displayName: "Example", folderId: "folder", projectId: "project" },
    call: ["Example", "folder", "project"], result: { id: "f" }, receipt: { flow: { id: "f" } },
  },
  {
    name: "update_automation_flow", method: "updateAutomationFlow",
    args: { type: "CHANGE_NAME", flowId: "f", displayName: "Renamed" },
    call: ["f", { type: "CHANGE_NAME", displayName: "Renamed" }], result: { id: "f" }, receipt: { flow: { id: "f" } },
  },
  {
    name: "trigger_automation_flow", method: "triggerAutomationFlow", args: { flowId: "f", payload: { test: true } },
    call: ["f", { test: true }], result: { accepted: true }, receipt: { trigger: { accepted: true } },
  },
  {
    name: "fusebase_work_trigger_n8n", method: "triggerN8nFlow", args: { flowId: "f" },
    call: ["f", {}], result: { accepted: true }, receipt: { trigger: { accepted: true } },
  },
  {
    name: "delete_automation_flow", method: "deleteAutomationFlow", args: { flowId: "f" },
    call: ["f"], result: undefined, receipt: { success: true, flowId: "f" },
  },
];

describe("in-memory flow adapters", () => {
  it.each(operations)("checks arguments, result and upstream failure for $name", async op => {
    const method = vi.fn().mockResolvedValueOnce(op.result).mockRejectedValueOnce(new Error("operation unavailable"));
    const server = await startServer(fakeClient({ [op.method]: method }), { tier: "all" });
    try {
      const reply = await server.mcp.callTool({ name: op.name, arguments: op.args });
      expect(reply.isError).not.toBe(true);
      expect(reply.structuredContent).toEqual(op.receipt);
      expect(method).toHaveBeenCalledWith(...op.call);
      const failure = await server.callText(op.name, op.args);
      expect(failure.isError).toBe(true);
      expect(failure.text).toContain("operation unavailable");
      expect(method).toHaveBeenCalledTimes(2);
    } finally { await server.close(); }
  });

  it("requires review for all flow operations before reaching the client", async () => {
    const method = vi.fn();
    const client = fakeClient(Object.fromEntries(operations.map(op => [op.method, method])));
    const server = await startServer(client, { tier: "all", review: "writes" });
    try {
      for (const op of operations) {
        const reply = await server.callText(op.name, op.args);
        expect(reply.isError, op.name).toBe(true);
        expect(reply.text, op.name).toMatch(/requires review/);
      }
      expect(method).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });
});
