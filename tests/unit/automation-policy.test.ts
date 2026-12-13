import { afterEach, describe, expect, it, vi } from "vitest";
import { readOnlyAutomations, skipAutomationWrite, automationWriteTools } from "../live/lib/automation-policy.js";
import { toolReference } from "../../scripts/lib/tool-reference.js";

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
