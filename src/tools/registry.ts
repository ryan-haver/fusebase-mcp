import { requireScopes, type CallToolResult, type McpServer, type RegisteredTool, type ServerContext, type ToolCallback } from "@modelcontextprotocol/server";
import { z } from "zod";
import { outputSchema } from "./output-schemas.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { appMetadata } from "../catalog-app.js";
import { requestInput } from "../mcp-input.js";
import { observeResults } from "../navigation.js";
import { trackWrite } from "../resource-updates.js";
import { toolRuntime } from "../tool-runtime.js";

const registrations = new WeakMap<McpServer, Map<string, RegisteredTool>>();

export { toolAnnotations } from "../tool-effects.js";
import { readScope, writeScope } from "../oauth.js";
import { toolAnnotations } from "../tool-effects.js";

/** Keep public SDK handles so tier changes can disable tools as well as hide their schemas. */
export function registeredTools(server: McpServer): ReadonlyMap<string, RegisteredTool> {
  return registrations.get(server) ?? new Map();
}

const abbreviations: Record<string, string> = {
  ai: "AI", api: "API", cli: "CLI", crm: "CRM", csv: "CSV", ids: "IDs", sql: "SQL", fusebase: "FuseBase",
};
function toolTitle(name: string): string {
  const title = name.split("_").map(word => abbreviations[word] ?? word).join(" ");
  return title.charAt(0).toUpperCase() + title.slice(1);
}

export function registerAnnotatedTool<Args extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: Args,
  handler: (args: z.output<z.ZodObject<Args, z.core.$strict>>, ctx: ServerContext) => CallToolResult | Promise<CallToolResult>,
): RegisteredTool {
  // A typo in an optional guard (such as replace or expectedContentHash) must not
  // silently invoke the default action. Keep dynamic payloads explicit in each schema.
  const input = z.strictObject(inputSchema);
  const annotations = toolAnnotations(name);
  const guarded: ToolCallback<typeof input> = async (args, extra) => {
    // Start the handler in the same turn as approval, before another call can switch profiles.
    const inputResult = requestInput(server, name, args, extra);
    if (inputResult) return inputResult;
    return toolRuntime(server).invoke(server, name, async () => {
      const notify = annotations.readOnlyHint ? observeResults(server, name, args) : trackWrite(server, name, args);
      const result = await handler(args, extra);
      notify?.(result);
      return result;
    }, extra);
  };
  const output = outputSchema(name);
  // Scope challenges are resolved by both SDK HTTP transports before starting the handler.
  // requireScopes is a no-op on stdio and shared-token servers without an OAuth AuthInfo.
  const write = !annotations.readOnlyHint;
  const config = {
    title: toolTitle(name), description, inputSchema: input, outputSchema: output, annotations,
    ...(write && { scopeChallenge: requireScopes(readScope, writeScope) }),
  };
  const ui = appMetadata(server, name);
  const tool = ui
    ? registerAppTool<NonNullable<typeof output>, typeof input>(server, name, {
      ...config, _meta: { ui },
    }, guarded)
    : server.registerTool<NonNullable<typeof output>, typeof input>(name, config, guarded);
  let tools = registrations.get(server);
  if (!tools) { tools = new Map(); registrations.set(server, tools); }
  tools.set(name, tool);
  return tool;
}
