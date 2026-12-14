/**
 * Entrypoint smoke tests. All guide content is synthetic. Vitest replaces network
 * and NotebookLM calls and local output is confined to the suite's temporary directory.
 */
import { it, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { scratch as testDirectory } from "./scratch.mjs";
const { exec } = vi.hoisted(() => ({ exec: vi.fn() }));
const localEnv = vi.hoisted(() => vi.fn(() => new Set()));
const blocked = vi.hoisted(() => ({ path: undefined }));
vi.mock("node:fs/promises", async (load) => {
  const fs = await load();
  return {
    ...fs,
    lstat: async (file, ...args) =>
      file === blocked.path ? { isFile: () => false, isDirectory: () => false } : fs.lstat(file, ...args),
  };
});
vi.mock("../../src/config.js", async (load) => ({ ...(await load()), loadDotEnvFiles: localEnv }));
vi.mock("node:child_process", async (orig) => ({ ...(await orig()), execFileSync: exec }));
// Inventory and diagnostics must never yield a usable client, even if a future
// registration helper asks the factory to initialize a route.
vi.mock("../../src/server.js", async (load) => {
  const original = await load();
  return {
    ...original,
    createFusebaseServer(options) {
      assert.throws(() => options.buildClient(), /No client available offline/);
      return original.createFusebaseServer(options);
    },
  };
});
const dir = testDirectory("entry");
const out = path.join(dir, "guides");
const data = path.join(dir, "data");
const base = "https://thefusebase.com/guides/";
const first = base + "basics/offline-demo/";
const second = base + "basics/sample/";
const index = path.join(out, "index.md");
const demo = path.join(out, "basics", "offline-demo.md");
const categories = Array.from({ length: 6 }, (_, i) =>
  i === 0 ? first : i === 1 ? second : base + "qa/test-" + i + "/",
);
function response(s) {
  return new Response(s, { headers: { "Content-Type": "text/html" } });
}
async function invoke(file, args, options = {}) {
  assert.equal((await import("node:child_process")).execFileSync, exec);
  const messages = [],
    errors = [],
    exits = [];
  const argv = process.argv,
    exitCode = process.exitCode;
  const proc = vi.spyOn(process, "exit").mockImplementation((code) => exits.push(code));
  const log = vi.spyOn(console, "log").mockImplementation((...a) => messages.push(a.join(" ")));
  const err = vi.spyOn(console, "error").mockImplementation((...a) => errors.push(a.join(" ")));
  const warn = vi.spyOn(console, "warn").mockImplementation((...a) => errors.push(a.join(" ")));
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const native = setTimeout;
  try {
    process.argv = ["node", file, ...args];
    process.exitCode = 0;
    for (const k of Object.keys(process.env)) {
      if (/^(FUSEBASE_|MCP_|DASHBOARDS_MCP_|GATE_MCP_|OP_)/.test(k) && k !== "FUSEBASE_TEST_ARTIFACT_DIR")
        vi.stubEnv(k, undefined);
    }
    vi.stubEnv("FUSEBASE_NO_DOTENV", "1");
    vi.stubEnv("FUSEBASE_DATA_DIR", data);
    vi.stubEnv("FUSEBASE_GUIDES_DIR", out);
    for (const [k, v] of Object.entries(options.env || {})) vi.stubEnv(k, v);
    vi.stubGlobal(
      "fetch",
      options.fetch ||
        (() => {
          throw Error("unexpected network");
        }),
    );
    if (file === "guides") {
      // Skip the rate limit waits because the network is a local in-process stub.
      vi.stubGlobal("setTimeout", (fn, delay, ...args) =>
        native(fn, [200, 300, 1000, 2000, 3000, 4000, 5000].includes(delay) ? 0 : delay, ...args),
      );
    }
    vi.resetModules();
    const done = () =>
      messages.some((m) => file === "cli" || m.includes("Output at:") || m.includes("fusebase-guides [")) ||
      exits.length > 0;
    if (file === "guides") await import("../../src/scrape-guides.js");
    else await import("../../src/index.js");
    await vi.waitFor(() => assert(done(), "No completion message"), { interval: 10, timeout: 6500 });
    return { messages, errors, exitCode: exits.at(-1) ?? process.exitCode };
  } finally {
    process.exitCode = exitCode;
    process.argv = argv;
    write.mockRestore();
    warn.mockRestore();
    err.mockRestore();
    log.mockRestore();
    proc.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}
it("checks the minimum runtime and uses only the synthetic environment when inspecting a configuration", async () => {
  const previous = Object.getOwnPropertyDescriptor(process.versions, "node");
  try {
    for (const runtime of ["21.9.0", "22.18.0", "22.19.0"]) {
      Object.defineProperty(process.versions, "node", { ...previous, value: runtime });
      const report = await invoke("cli", ["--doctor", "--json"], {
        env: { FUSEBASE_NO_DOTENV: "0", FUSEBASE_GATE_TOKEN: "synthetic-doctor-qa" },
      });
      const document = JSON.parse(report.messages[0]);
      assert.equal(document.node, runtime);
      assert.equal(document.ok, runtime === "22.19.0");
      if (!document.ok) assert.match(document.errors.join(" "), /22\.19 or newer/);
    }
    assert.equal(localEnv.mock.calls.length, 3);
  } finally {
    Object.defineProperty(process.versions, "node", previous);
  }
}, 45000);

it("runs the CLI inventory, formats, doctor and invalid input paths without loading an account", async () => {
  for (const flag of ["--help", "--version"]) {
    const r = await invoke("cli", [flag]);
    assert.equal(r.exitCode, 0);
    assert.match(r.messages[0], flag === "--help" ? /--doctor/ : /^\d+\./);
  }
  for (const fmt of ["json", "vscode", "opencode", "codex"]) {
    const r = await invoke("cli", ["--client-config", fmt]);
    assert.equal(r.exitCode, 0);
    assert.match(r.messages[0], /fusebase/i);
  }
  const tools = await invoke("cli", ["--list-tools"]);
  assert.equal(tools.messages.length, 201);
  for (const [flags, env, n] of [
    [[], {}, 36],
    [["--starter"], {}, 20],
    [[], { FUSEBASE_TOOLS: "all" }, 200],
    [[], { FUSEBASE_READ_ONLY: "true", FUSEBASE_TOOLS: "all" }, 107],
    [["--transport", "http"], { FUSEBASE_TOOLS: "all" }, 175],
  ]) {
    const r = await invoke("cli", ["--list-tools", "--json", ...flags], { env });
    assert.equal(r.exitCode, 0);
    assert.equal(JSON.parse(r.messages[0]).activeTools, n);
  }
  const web = await invoke("cli", ["--doctor", "--json"], { env: { FUSEBASE_COOKIE: "synthetic-web-placeholder" } });
  assert.equal(web.exitCode, 2);
  assert.match(JSON.parse(web.messages[0]).errors.join(" "), /FUSEBASE_HOST/);
  const references = await invoke("cli", ["--doctor", "--json"], {
    env: { FUSEBASE_GATE_TOKEN: "op://offline-example/test-only/unused" },
  });
  assert.match(JSON.parse(references.messages[0]).hints.join(" "), /1Password/);
  const fixed = await invoke("cli", ["--doctor", "--json"], {
    env: { FUSEBASE_DASHBOARDS_TOKEN: "synthetic-fixture-qa-doctor", FUSEBASE_READ_ONLY: "true" },
  });
  assert.match(JSON.parse(fixed.messages[0]).hints.join(" "), /no database reads/);
  const missing = await invoke("cli", ["--doctor"]);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.messages[0], /setup incomplete/);
  const filtered = await invoke("cli", ["--doctor", "--starter"], {
    env: { FUSEBASE_MCP_EVENTS: "true", FUSEBASE_TOKEN: "synthetic-doctor-qa" },
  });
  assert.match(filtered.messages[0], /Events are disabled by the selected tool filter/);
  assert.match(filtered.messages[0], /starter, read-only/);
  for (const [args, env] of [
    [[], { FUSEBASE_GATE_TOKEN: "synthetic-fixture-qa-doctor", FUSEBASE_REVIEW: "writes" }],
    [["--transport", "http"], { FUSEBASE_GATE_TOKEN: "synthetic-fixture-qa-doctor", FUSEBASE_MCP_EVENTS: "true" }],
    [["--transport", "http"], { FUSEBASE_GATE_TOKEN: "synthetic-fixture-qa-doctor", MCP_STATELESS: "true" }],
    [[], { FUSEBASE_DASHBOARDS_TOKEN: "synthetic-fixture-qa-doctor" }],
  ]) {
    const r = await invoke("cli", ["--doctor", "--json", ...args], { env });
    const report = JSON.parse(r.messages[0]);
    assert.equal(r.exitCode, 0, report.errors?.join(" "));
    assert.equal(report.ok, true);
    assert(!r.messages[0].includes("synthetic-fixture-qa-doctor"));
  }
  const bad = await invoke("cli", ["--list-tools", "--json"], { env: { FUSEBASE_TOOLS: "bad" } });
  assert.equal(bad.exitCode, 1);
  assert.equal(JSON.parse(bad.messages[0]).ok, false);
  const invalid = await invoke("cli", ["--invalid"]);
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.errors.join(" "), /Unknown option/);
}, 45000);
it("checks incremental guide updates, deduplication, retries, failure retention and offline source sync", async () => {
  let cycle = 0,
    links = categories,
    bad = "",
    attempts = 0;
  const fetch = vi.fn(async (url) => {
    const s = String(url);
    assert(s.startsWith(base));
    if (s === first && bad === "empty-article") return response("<main></main>");
    if (s === bad) throw Error("fixture interrupted");
    if (s === first && cycle === 0 && attempts++ === 0) return new Response("retry", { status: 503 });
    if (categories.includes(s))
      return response(
        "<main><h1>Sample " + s.split("/").at(-2) + "</h1><p>Revision " + (s === first ? cycle : 0) + "</p></main>",
      );
    return response("<main>" + links.map((x) => '<a href="' + x + '">Demo</a>').join("") + "</main>");
  });
  const run = (...args) => invoke("guides", args, { fetch });
  assert.equal((await run("--help")).exitCode, 0);
  assert.equal(fetch.mock.calls.length, 0);
  const a = await run();
  assert.equal(a.exitCode, 0, a.errors.join(" "));
  assert.match(a.messages.join(" "), /New:\s+6/);
  assert.equal(attempts, 2);
  assert.match(fs.readFileSync(index, "utf8"), /basics\/offline-demo\.md/);
  const prev = fs.readFileSync(demo, "utf8");
  const unchanged = await run();
  assert.match(unchanged.messages.join(" "), /Unchanged:\s+6/);
  assert.equal(fs.readFileSync(demo, "utf8"), prev);
  cycle = 1;
  links = categories.slice(0, 5);
  const update = await run();
  assert.match(update.messages.join(" "), /Updated:\s+1/);
  assert.match(update.messages.join(" "), /Removed \(flagged\):\s*1/);
  assert(fs.existsSync(path.join(out, "qa", "test-5.md")));
  assert.match(fs.readFileSync(demo, "utf8"), /Revision 1/);
  bad = base;
  const partial = await run();
  assert.match(partial.errors.join(" "), /Failed to fetch/);
  bad = "empty-article";
  const blank = await run();
  assert.equal(blank.exitCode, 1);
  assert.match(blank.errors.join(" "), /Guide content was empty/);
  assert.match(fs.readFileSync(demo, "utf8"), /Revision 1/);
  bad = first;
  cycle = 2;
  const failure = await run();
  assert.equal(failure.exitCode, 1);
  assert.match(fs.readFileSync(demo, "utf8"), /Revision 1/);
  bad = "";
  const forced = await run("--force");
  assert.match(forced.messages.join(" "), /Updated:\s+5/);
  assert.match(fs.readFileSync(demo, "utf8"), /Revision 2/);
  assert.equal(exec.mock.calls.length, 0);
  const list = Buffer.from("one: " + first + "\ntwo: " + second + "\n");
  exec.mockImplementation((tool, args) => {
    assert.equal(tool, "nlm");
    assert.equal(args[0], "source");
    return args[1] === "list" ? list : Buffer.from("added");
  });
  const sync = await run("--sync-nlm", "offline-1");
  assert.equal(sync.exitCode, 0, sync.errors.join(" "));
  assert.equal(exec.mock.calls.filter(([, args]) => args[1] === "add").length, 4);
  const again = await run("--sync-nlm", "offline-1");
  assert.equal(again.exitCode, 0);
  assert.equal(exec.mock.calls.filter(([, args]) => args[1] === "add").length, 4);
  exec.mockImplementation((tool, args) => {
    if (args[1] === "list") return list;
    throw Object.assign(Error("not authorized"), { stderr: Buffer.from("login expired") });
  });
  const expired = await run("--sync-nlm", "offline-2");
  assert.equal(expired.exitCode, 1);
  assert.match(expired.errors.join(" "), /auth expired/);
  exec.mockImplementation((tool, args) => {
    if (args[1] === "list") return list;
    throw Error("not added");
  });
  const invalid = await run("--sync-nlm", "offline-4");
  assert.equal(invalid.exitCode, 1);
  assert.match(invalid.errors.join(" "), /not added/);
  exec.mockImplementation(() => {
    throw Error("unavailable");
  });
  const unavailable = await run("--sync-nlm", "offline-3");
  assert.equal(unavailable.exitCode, 1);
  assert.match(unavailable.errors.join(" "), /No URLs were added/);
  links = [first];
  for (const [file, expected] of [
    [demo, /regular file/],
    [path.dirname(demo), /real directory/],
  ]) {
    blocked.path = file;
    const denied = await run("--force");
    assert.equal(denied.exitCode, 1);
    assert.match(denied.errors.join(" "), expected);
    assert.match(fs.readFileSync(demo, "utf8"), /Revision 2/);
  }
  blocked.path = undefined;
  links = [];
  const empty = await run();
  assert.equal(empty.exitCode, 1);
  assert.match(empty.errors.join(" "), /No guide links found/);
  assert.match(fs.readFileSync(demo, "utf8"), /Revision 2/);
}, 45000);
