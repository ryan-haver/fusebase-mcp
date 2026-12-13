import type { Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import { isReadOperation } from "../../../src/tool-effects.js";
import { assert, assertEqual, callTool } from "./harness.js";

const summary = z.strictObject({
  name: z.string().min(1),
  schemaVersion: z.string().optional(),
  dangerous: z.boolean().optional(),
});
const listing = z.object({
  total: z.int().positive(), offset: z.int().nonnegative(), nextOffset: z.int().positive().nullable(),
  operations: z.array(summary).min(1).max(100), catalogHash: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Read exactly one coherent catalog. No calls to described operations are needed. */
export async function verifyOperationCatalog(client: Client, target: "gate" | "dashboards", required: readonly string[] = []) {
  let offset = 0;
  let total: number | undefined;
  let expectedCatalogHash: string | undefined;
  const seen = new Set<string>();
  for (;;) {
    const entry = await callTool(client, "fusebase_discover_operations", {
      target, limit: 100, offset, compact: true, ...(expectedCatalogHash ? { expectedCatalogHash } : {}),
    });
    const page = listing.parse(entry);
    total ??= page.total;
    expectedCatalogHash ??= page.catalogHash;
    assertEqual(page.catalogHash, expectedCatalogHash, target + " catalog hash across pages");
    assertEqual(page.total, total, target + " catalog total across pages");
    assertEqual(page.offset, offset, target + " catalog offset");
    assertEqual(page.operations.length, Math.min(total - offset, 100), target + " catalog page length");
    for (const { name, dangerous } of page.operations) {
      if (dangerous && isReadOperation("fusebase_direct_tool_call", { opId: name, target })) {
        throw new Error("Review the direct read policy for " + target + "." + name);
      }
      seen.add(name);
    }
    offset += page.operations.length;
    assertEqual(page.nextOffset, offset < total ? offset : null, target + " next catalog offset");
    if (page.nextOffset === null) break;
  }
  assertEqual(seen.size, total, target + " unique operations");
  const missing = required.filter(name => !seen.has(name));
  if (missing.length) throw new Error(target + " catalog missing required operations " + missing.join(", "));
  const first = seen.values().next().value;
  assert(first !== undefined, target + " nonempty operation catalog");
  return first;
}
