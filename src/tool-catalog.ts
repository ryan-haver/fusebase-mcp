import { starterTools } from "./starter.js";
import { toolConnections, type Connection } from "./tool-connections.js";
import type { RegisteredTool } from "@modelcontextprotocol/server";

export type ToolTier = "core" | "focused" | "all";
export interface ToolPolicy {
  starter?: boolean;
  /** Stateless HTTP uses a fixed profile and catalog on each request. */
  stateless?: boolean;
  readOnly?: boolean;
  /** HTTP deployments default to one identity and exclude privileged workstation and proxy features. */
  remote?: boolean;
  lockProfile?: boolean;
  allowTools?: string[];
  denyTools?: string[];
}
/** Discovery, background reads and catalog filtering must agree before the first request. */
export function canChangeTier(policy: ToolPolicy) {
  return !(policy.stateless || policy.starter || policy.readOnly || policy.allowTools || policy.denyTools?.includes("set_tool_tier"));
}

export interface CatalogQuery {
  query?: string;
  name?: string;
  readOnly?: boolean;
  connection?: Connection;
  limit: number;
  offset: number;
}

function inputDetails(tool: RegisteredTool) {
  if (!tool.inputSchema) throw new Error("Tool input schema is unavailable.");
  // Use the same Standard JSON Schema interface and dialect as the SDK's tools/list.
  return tool.inputSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
}

function outputDetails(tool: RegisteredTool) {
  return tool.outputSchema?.["~standard"].jsonSchema.output({ target: "draft-2020-12" });
}

function terms(value: string) {
  return value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Immutable policy ceiling and a mutable, session-local selection of tools under it. */
export class ToolCatalog {
  private readonly permitted = new Map<string, RegisteredTool>();
  private readonly core = new Set<string>();
  private tier: ToolTier;
  readonly filtered: boolean;
  readonly profileLocked: boolean;
  readonly readOnly: boolean;
  readonly starter: boolean;
  readonly stateless: boolean;
  readonly remote: boolean;

  constructor(
    tools: ReadonlyMap<string, RegisteredTool>, core: Set<string>, policy: ToolPolicy,
    allTools: boolean, private readonly batch: (change: () => void) => void,
  ) {
    const allow = policy.allowTools && new Set(policy.allowTools);
    const deny = new Set(policy.denyTools);
    this.starter = Boolean(policy.starter);
    this.filtered = Boolean(this.starter || allow || deny.size);
    this.readOnly = Boolean(this.starter || policy.readOnly);
    this.stateless = Boolean(policy.stateless);
    this.remote = Boolean(policy.remote || this.stateless);
    this.profileLocked = Boolean(policy.lockProfile || this.readOnly || this.remote);
    this.tier = this.starter || allow || allTools ? "all" : "core";
    for (const name of [...(allow ?? []), ...deny]) {
      if (!tools.has(name)) throw new Error(`Unknown configured tool "${name}". Run fusebase-mcp --list-tools to see valid names.`);
      if (allow?.has(name) && deny.has(name)) throw new Error(`Tool "${name}" is both allowed and denied.`);
    }
    const restricted = (name: string) => {
      if (this.profileLocked && (name.startsWith("fusebase_cli_") || name === "switch_active_profile" || name === "list_agent_profiles")) return true;
      if (this.remote && (name === "refresh_auth" || name.startsWith("fusebase_token_") ||
          name === "invite_portal_client" || name === "create_portal_magic_link" || name === "attach_gate_file")) return true;
      // Arbitrary upstream operations cannot be screened by a local tool-name denylist.
      return name === "fusebase_direct_tool_call" && (this.remote || deny.size > 0);
    };
    const fixed = !canChangeTier(policy);
    for (const [name, tool] of tools) {
      if ((this.starter && !starterTools.has(name)) || (allow && !allow.has(name)) || deny.has(name) ||
        (this.readOnly && tool.annotations?.readOnlyHint !== true) ||
        restricted(name) ||
        (fixed && (name === "set_tool_tier" || (!core.has(name) && this.tier === "core")))) {
        tool.disable();
        continue;
      }
      if (this.remote && name === "download_attachment") {
        tool.update({ description: "Download inline as an MCP image or base64, up to 10 MiB. Disk output is unavailable on this server." });
      }
      this.permitted.set(name, tool);
      if (core.has(name)) this.core.add(name);
      else if (this.tier === "core") tool.disable();
    }
    if (!this.permitted.size) throw new Error("Tool policy leaves no tools available. Check FUSEBASE_TOOL_ALLOWLIST, FUSEBASE_TOOL_DENYLIST and FUSEBASE_READ_ONLY.");
    this.permitted.get("set_tool_tier")?.update({
      description: `Choose core (${this.core.size} tools), focused (core plus the named extended tools), or all (${this.permitted.size} tools). A new selection replaces the previous one for this session.${this.permitted.has("search_tools") ? " Use search_tools to find names." : ""}`,
    });
  }

  /** Includes tools available through a tier change, never a disabled policy path. */
  permits(name: string) {
    return this.permitted.has(name);
  }

  status() {
    return {
      tier: this.tier,
      starter: this.starter,
      stateless: this.stateless,
      readOnly: this.readOnly,
      profileLocked: this.profileLocked,
      remote: this.remote,
      filtered: this.filtered,
      canChangeTier: this.permitted.has("set_tool_tier"),
      activeTools: [...this.permitted.values()].filter(tool => tool.enabled).length,
      totalTools: this.permitted.size,
      coreTools: this.core.size,
      extendedTools: this.permitted.size - this.core.size,
    };
  }

  /** Stable, schema-free inventory for the CLI and generated reference. */
  inventory() {
    return Array.from(this.permitted, ([name, tool]) => ({
      name, tier: this.core.has(name) ? "core" as const : "extended" as const,
      active: tool.enabled, readOnly: tool.annotations?.readOnlyHint === true, connections: toolConnections(name),
      destructive: tool.annotations?.destructiveHint === true, description: tool.description ?? "",
    })).sort((a, b) => a.tier.localeCompare(b.tier, "en") || a.name.localeCompare(b.name, "en"));
  }

  setTier(tier: ToolTier, tools?: string[]) {
    if (!this.permitted.has("set_tool_tier")) throw new Error(this.readOnly
      ? "Tool tier changes are disabled in read-only mode." : "Tool policy disables tier changes.");
    if (tier === "focused" && !tools?.length) throw new Error("Focused mode needs one or more extended tool names in tools.");
    if (tier !== "focused" && tools !== undefined) throw new Error("Provide tools only with tier='focused'.");
    const selected = new Set(tools);
    for (const name of selected) {
      if (!this.permitted.has(name)) throw new Error(`Tool "${name}" is unavailable. Check search_tools.`);
      if (this.core.has(name)) selected.delete(name);
    }
    if (tier === "focused" && !selected.size) throw new Error("All specified tools are already in core. Choose tier='core' or include an extended tool.");
    let changed = false;
    this.batch(() => {
      for (const [name, tool] of this.permitted) {
        const enable = tier === "all" || this.core.has(name) || selected.has(name);
        if (enable === tool.enabled) continue;
        if (enable) tool.enable();
        else tool.disable();
        changed = true;
      }
      this.tier = tier;
    });
    return { ...this.status(), changed };
  }

  search({ query = "", name, readOnly, connection, offset, limit }: CatalogQuery) {
    if (name && query) throw new Error("Choose an exact tool name or a search query.");
    const words = terms(query);
    const candidates = [];
    for (const [toolName, tool] of this.permitted) {
      if (name && name !== toolName) continue;
      if (connection && !toolConnections(toolName).includes(connection)) continue;
      if (readOnly !== undefined && tool.annotations?.readOnlyHint !== readOnly) continue;
      const description = tool.description ?? "";
      const body = description.toLowerCase();
      if (words.some(word => !toolName.includes(word) && !body.includes(word))) continue;
      const score = (toolName === words.join("_") ? 100 : 0) +
        words.filter(word => toolName.includes(word)).length * 5 + (tool.enabled ? 1 : 0);
      candidates.push({ name: toolName, tool, description, score });
    }
    if (name && candidates.length === 0) throw new Error("Requested tool is unavailable under the current filters and server policy. Omit name to search the catalog.");
    candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "en"));
    const results = candidates.slice(offset, offset + limit).map(({ tool, name: toolName, description }) => {
      const schema = inputDetails(tool);
      return {
        name: toolName, tier: this.core.has(toolName) ? "core" : "extended", active: tool.enabled,
        readOnly: tool.annotations?.readOnlyHint, destructive: tool.annotations?.destructiveHint,
        connections: toolConnections(toolName),
        description: !name && description.length > 180 ? description.slice(0, 179) + "…" : description,
        required: Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : [],
        ...(name ? { inputSchema: schema, outputSchema: outputDetails(tool) } : {}),
      };
    });
    return { tier: this.tier, total: candidates.length, nextOffset: offset + limit < candidates.length ? offset + limit : null, results };
  }
}
