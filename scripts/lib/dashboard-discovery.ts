import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createFusebaseServer, SERVER_VERSION, type ServerDeps } from "../../src/server.js";
import { taskTransport } from "../../src/task-subscriptions.js";
import { supportsBackgroundRead } from "../../src/mcp-tasks.js";
import { mcp } from "../../src/mcp-version.js";
import { toolReference } from "./tool-reference.js";

function buildClient(): never { throw new Error("Dashboard discovery cannot access a FuseBase account."); }

/** Exercise real SDK discovery. No workspace resource, prompt or tool is invoked. */
async function discover() {
  const { server } = createFusebaseServer({ buildClient, allTools: true });
  const client = new Client({ name: "dashboard", version: SERVER_VERSION }, { versionNegotiation: { mode: "auto" } });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
  try {
    await client.connect(local);
    if (client.getNegotiatedProtocolVersion() !== mcp.modernProtocol) throw new Error("Unexpected dashboard protocol negotiation");
    const { tools } = await client.listTools();
    const { resources } = await client.listResources();
    const { resourceTemplates } = await client.listResourceTemplates();
    const { prompts } = await client.listPrompts();
    return {
      wire: new Map(tools.map(tool => [tool.name, tool])),
      prompts: prompts.map(p => ({
        name: p.name, description: p.description ?? "", args: (p.arguments ?? []).map(a => ({ name: a.name, required: Boolean(a.required) })),
      })),
      resources: resources.map(r => ({ name: r.name, uri: r.uri, description: r.description ?? "" })),
      templates: resourceTemplates.map(r => ({ name: r.name, uri: r.uriTemplate, description: r.description ?? "" })),
    };
  } finally {
    await client.close();
    await connection.close();
  }
}

/** Build each policy using the server's actual filters. Active and permitted tools differ. */
async function profile(options: Omit<ServerDeps, "buildClient">) {
  const { server, catalog } = createFusebaseServer({ buildClient, ...options });
  try {
    return catalog.inventory().filter(t => t.active).map(t => t.name);
  } finally { await server.close(); }
}

export async function dashboardDiscovery() {
  const { wire, ...discovery } = await discover();
  const { tools } = await toolReference();
  if (wire.size !== tools.length) throw new Error("Discovery count and reference disagree");
  const profiles = {
    starter: await profile({ starter: true }),
    local: tools.filter(t => t.active).map(t => t.name),
    http: await profile({ stateless: true }),
    httpAll: await profile({ stateless: true, allTools: true }),
    legacy: await profile({ remote: true }),
    legacyAll: await profile({ remote: true, allTools: true }),
    readOnly: await profile({ readOnly: true, allTools: true }),
  };
  return {
    version: SERVER_VERSION, protocol: mcp, profiles, ...discovery,
    tools: tools.map(tool => {
      const item = wire.get(tool.name);
      if (!item?.outputSchema || !tool.outputSchema) throw new Error("Missing schema for " + tool.name);
      const app = item._meta?.["ui/resourceUri"];
      const inputs = Object.entries(item.inputSchema.properties ?? {}).map(([name, value]) => {
        const spec = typeof value === "object" && value !== null ? value : {};
        return {
          name,
          description: "description" in spec && typeof spec.description === "string" ? spec.description : "",
          type: "type" in spec && typeof spec.type === "string" ? spec.type : "value",
        };
      });
      const { name, tier, description, readOnly, destructive, category, connections, required, outputs } = tool;
      return {
        name, title: item.title ?? name, tier, description, category, readOnly, destructive,
        connections, inputs, required, outputs, app: typeof app === "string" ? app : null, background: supportsBackgroundRead(name),
      };
    }),
  };
}
