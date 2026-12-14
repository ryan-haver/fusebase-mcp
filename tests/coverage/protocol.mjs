/** Run the actual SDK over linked transports. No client can be created implicitly. */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { taskTransport } from "../../src/task-subscriptions.js";
import { createFusebaseServer } from "../../src/server.js";
import { registeredTools } from "../../src/tools/registry.js";
import assert from "node:assert/strict";

export async function open(mode, settings = {}, { capabilities, configure } = {}) {
  let upstream = 0;
  const { server, catalog } = createFusebaseServer({
    allTools: true,
    buildClient() {
      upstream++;
      throw new Error("Offline only");
    },
    review: "writes",
    ...settings,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const conn = serveStdio(() => server, { transport: taskTransport(b, server) });
  const client = new Client(
    { name: "contract-probe", version: "1.0.0" },
    { versionNegotiation: { mode }, capabilities },
  );
  configure?.(client);
  await client.connect(a);
  assert.equal(client.getNegotiatedProtocolVersion(), mode === "auto" ? "2026-07-28" : "2025-11-25");
  return {
    get upstream() {
      return upstream;
    },
    client,
    server,
    registry: registeredTools(server),
    catalog,
    async close() {
      await client.close();
      await conn.close();
    },
  };
}

// Minimal examples for the schema vocabulary emitted by this server. Do not use
// them as test oracles. Zod and the SDK must independently accept each example.
export function example(p = {}, key = "", root = p) {
  if (key === "email") return "qa@example.invalid";
  if (key === "filters" && p.properties?.conditions)
    return { conditions: [{ key: "fixture", operator: "is", value: "sample" }] };
  if (Array.isArray(p.type)) return example({ ...p, type: p.type[0] }, key, root);
  if (Object.hasOwn(p, "const")) return p.const;
  if (p.enum) return p.enum[0];
  if (p.$ref)
    return example(
      p.$ref
        .slice(2)
        .split("/")
        .reduce((v, k) => v[k], root),
      key,
      root,
    );
  const choices = p.anyOf ?? p.oneOf;
  if (choices) return example(choices[0], key, root);
  if (p.type === "object")
    return Object.fromEntries((p.required ?? []).map((k) => [k, example(p.properties[k], k, root)]));
  if (p.type === "array") return Array.from({ length: p.minItems ?? 1 }, () => example(p.items, key, root));
  if (p.type === "number" || p.type === "integer")
    return Math.min(p.maximum ?? Infinity, Math.max(1, p.minimum ?? 0, (p.exclusiveMinimum ?? 0) + 1));
  if (p.type === "null") return null;
  if (p.type === "boolean") return false;
  if (p.format === "uri") return "https://example.invalid/page";
  if (p.format === "email") return "qa@example.invalid";
  if (p.pattern?.includes("{64}")) return "a".repeat(64);
  if (p.pattern?.includes("00000000-")) return "00000000-0000-4000-8000-000000000001";
  if (p.pattern?.includes("T(") || p.format === "date-time") return "2026-12-14T00:00:00Z";
  return "fixture".padEnd(p.minLength ?? 0, "a").slice(0, p.maxLength ?? 10000);
}
