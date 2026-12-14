import { it } from "vitest";
import assert from "node:assert/strict";
import { example, open } from "./protocol.mjs";
import { ToolCatalog } from "../../src/tool-catalog.js";

it("fails discovery explicitly when an SDK registration has no input schema", () => {
  const name = "list_workspaces";
  const tools = new Map([[name, { enabled: true }]]);
  const catalog = new ToolCatalog(tools, new Set([name]), {}, true, (change) => change());
  assert.throws(() => catalog.search({ name, offset: 0, limit: 1 }), /input schema is unavailable/);
});
function removeKey(obj, field) {
  const { [field]: _dropped, ...rest } = obj;
  return rest;
}
function wrong(p) {
  if (p.anyOf) return {};
  if (p.type === "object" || p.type === "array") return true;
  if (p.type === "string") return 42;
  if (p.type) return "invalid";
  return undefined;
}

const sorted = (values) => [...values].sort();
async function exercise(mode) {
  const primary = await open(mode);
  const { client, registry, catalog, close } = primary;

  const names = (c) => c.listTools().then((r) => sorted(r.tools.map((t) => t.name)));
  const core = sorted(catalog.core);
  assert.equal(core.length, 36);
  let full, reads;
  try {
    const tools = (await client.listTools()).tools;
    full = sorted(tools.map((t) => t.name));
    assert.equal(new Set(full).size, 200);
    assert.deepEqual(full, sorted(catalog.permitted.keys()));
    reads = new Set(tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name));
    for (const { name, inputSchema: input, outputSchema: output } of tools) {
      const tool = registry.get(name);
      assert.equal(input.additionalProperties, false, name);
      const args = example(input);
      const result = example(output);
      assert(tool.inputSchema.safeParse(args).success, name + " input");

      assert(tool.outputSchema.safeParse(result).success, name + " output");

      const hit = await client.callTool({ name: "search_tools", arguments: { name } });
      assert(!hit.isError, name + " discovery");
      const match = hit.structuredContent.results;
      assert.equal(match.length, 1);
      assert.equal(match[0].name, name);
      assert.equal(match[0].active, true);
      assert.equal(match[0].tier, core.includes(name) ? "core" : "extended");
      assert.deepEqual(match[0].inputSchema, input, name + " input schema");
      assert.deepEqual(match[0].outputSchema, output, name + " output schema");

      // Only send invalid calls when the installed input parser rejects them first.
      async function invalid(probe, label) {
        assert.equal(tool.inputSchema.safeParse(probe).success, false, name + " " + label);
        const r = await client.callTool({ name, arguments: probe });
        assert.equal(r.isError, true, name + " " + label);
        assert.match(r.content[0].text, /Input validation error: Invalid arguments for tool/, name + " " + label);
      }
      await invalid({ ...args, __contract_probe: true }, "extra field");

      for (const k of input.required ?? []) {
        await invalid(removeKey(args, k), "missing " + k);
      }
      for (const [k, p] of Object.entries(input.properties)) {
        if (!Object.hasOwn(args, k)) {
          const sample = { ...args, [k]: example(p, k, input) };
          assert(tool.inputSchema.safeParse(sample).success, name + " optional " + k);
        }
        const bad = wrong(p);
        if (bad !== undefined) {
          await invalid({ ...args, [k]: bad }, "wrong type " + k);
        }
      }
      for (const k of output.required ?? []) {
        assert.equal(tool.outputSchema.safeParse(removeKey(result, k)).success, false, name + " missing output " + k);
      }
    }
    async function switchTo(args, expected) {
      const switched = await client.callTool({ name: "set_tool_tier", arguments: args });
      assert(!switched.isError);
      assert.equal(switched.structuredContent.activeTools, expected.length);
      assert.deepEqual(await names(client), expected);
    }
    await switchTo({ tier: "core" }, core);
    for (const name of full.filter((t) => !core.includes(t))) {
      await switchTo({ tier: "focused", tools: [name] }, sorted([...core, name]));
    }
    await switchTo({ tier: "all" }, full);
  } finally {
    await close();
  }
  for (const [label, settings, count] of [
    ["core", { allTools: false }, 36],
    ["starter", { starter: true }, 20],
    ["readOnly", { readOnly: true }, 107],
    ["stateless", { stateless: true }, 175],
    ["allowed", { allowTools: ["search_tools", "list_pages"] }, 2],
    ["denied", { denyTools: ["delete_page"] }, 198],
  ]) {
    const use = await open(mode, settings);
    try {
      const active = await names(use.client);
      assert.equal(active.length, count, label);
      assert(active.every((n) => full.includes(n)));
      if (label === "core") assert.deepEqual(active, core);
      if (label === "readOnly" || label === "starter") assert(active.every((n) => reads.has(n)));
      if (label === "allowed") assert.deepEqual(active, sorted(settings.allowTools));
      if (label === "denied")
        assert.deepEqual(
          active,
          full.filter((n) => !["delete_page", "fusebase_direct_tool_call"].includes(n)),
        );
      assert.equal(use.upstream, 0);
    } finally {
      await use.close();
    }
  }
  assert.equal(primary.upstream, 0);
  return full.length;
}
for (const mode of ["auto", "legacy"])
  it(mode + " schema and tier tests", async () => assert.equal(await exercise(mode), 200));
