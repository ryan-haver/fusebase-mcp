import { describe, it, expect } from "vitest";
import { createFusebaseServer } from "../../src/server.js";
import { registeredTools } from "../../src/tools/registry.js";
import { toolAnnotations } from "../../src/tool-effects.js";
import type { FusebaseClient } from "../../src/client.js";

describe("Server-side read-only mode (FUSEBASE_READ_ONLY)", () => {
  const stubClient = {} as unknown as FusebaseClient;

  it("disables all mutating, destructive, tier-change, and profile-switch tools in core mode", () => {
    const { server, setToolTier } = createFusebaseServer({
      buildClient: () => stubClient,
      allTools: false,
      readOnly: true,
    });

    const tools = registeredTools(server);
    const enabled = [...tools.entries()]
      .filter(([, t]) => t.enabled)
      .map(([name]) => name);

    // Core read tools stay enabled
    for (const allowed of ["list_workspaces", "list_folders", "list_pages", "get_page", "get_page_content"]) {
      expect(enabled).toContain(allowed);
    }

    // Mutating, destructive, and session-mutating tools are disabled
    for (const forbidden of [
      "create_page",
      "delete_page",
      "update_page_content",
      "append_page_content",
      "set_tool_tier",
      "switch_active_profile",
      "download_attachment",
      "fusebase_direct_tool_call",
    ]) {
      expect(enabled).not.toContain(forbidden);
    }

    // Every enabled tool must strictly have readOnlyHint === true
    for (const name of enabled) {
      expect(toolAnnotations(name).readOnlyHint).toBe(true);
    }

    // Attempting to escalate tier throws
    expect(() => setToolTier("all")).toThrow(/read-only/i);
  });

  it("never enables non-read-only tools even when allTools=true", () => {
    const { server } = createFusebaseServer({
      buildClient: () => stubClient,
      allTools: true,
      readOnly: true,
    });

    const enabled = [...registeredTools(server).entries()]
      .filter(([, t]) => t.enabled)
      .map(([name]) => name);

    expect(enabled.length).toBeGreaterThan(20);
    for (const name of enabled) {
      expect(toolAnnotations(name).readOnlyHint).toBe(true);
    }
    expect(enabled).not.toContain("delete_page");
    expect(enabled).not.toContain("set_tool_tier");
    expect(enabled).not.toContain("fusebase_direct_tool_call");
  });
});
