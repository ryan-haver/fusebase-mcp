import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, it, vi } from "vitest";
import { parseAgentStream } from "../../src/agent-stream.js";
import { downloadWorkspaceFile, receiveAttachment } from "../../src/attachments.js";
import { bridgeFor, buildClient, clientProvider } from "../../src/client-factory.js";
import { FusebaseClient } from "../../src/client.js";
import { attr } from "../../src/content-html.js";
import { publicErrorMessage, redactDiagnosticUrl } from "../../src/error-redaction.js";
import { downloadArticle } from "../../src/guide-download.js";
import { guideLinks, guideArticle } from "../../src/guide-html.js";
import { parseGuideUrl } from "../../src/guide-url.js";
import { connectionInfo } from "../../src/mcp-features.js";
import { checkWorkspaces } from "../../src/page-listing.js";
import { appendApiLog, atomicWrite, cachePath } from "../../src/runtime-data.js";
import { publicEndpoint } from "../../src/server-card.js";
import { toolConnections } from "../../src/tool-connections.js";
import { webResponse } from "../../src/web-response.js";
import { withRequest } from "../../src/request-context.js";
import { createFusebaseServer } from "../../src/server.js";
import { sessionHealth } from "../../src/session-health.js";
import { diagnose, formatDiagnosis, serverSettings } from "../../src/settings.js";
import { starterConfig } from "../../src/starter.js";
import { ToolRuntime, toolRuntime } from "../../src/tool-runtime.js";
import { versionInfo } from "../../src/version.js";
import { isSafeToRetryElsewhere, wsWriteNeverSent } from "../../src/write-safety.js";
import { scratch } from "./scratch.mjs";

const root = scratch("runtime");
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Error("offline only")));
  vi.stubEnv("FUSEBASE_HOST", undefined);
  vi.stubEnv("FUSEBASE_ORG_ID", undefined);
  vi.stubEnv("FUSEBASE_DATA_DIR", join(root, "data"));
  vi.stubEnv("FUSEBASE_GUIDES_DIR", join(root, "guides"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("preserves cached folders on title refresh and separates profiles and workspaces", async () => {
  const host = "cache.example.invalid";
  const orgId = "qa";
  const read = (profile) => JSON.parse(readFileSync(cachePath(host, orgId, profile), "utf8"));
  const config = { host, orgId, profile: "alpha", cookie: "fixture", autoRefresh: false };
  const client = new FusebaseClient(config);
  const other = new FusebaseClient({ ...config, profile: "beta" });
  let title = "Original";
  vi.spyOn(client, "listWebWorkspaces").mockImplementation(async () => [
    { workspaceId: "a", title, color: "blue", orgId },
  ]);
  const response = (name) => Response.json([{ id: "notesFolder#docs", parentId: "root", name }]);
  fetch
    .mockResolvedValueOnce(response("Saved"))
    .mockResolvedValueOnce(response("Second"))
    .mockResolvedValueOnce(response("Private"));
  await client.listWorkspaces();
  await client.listFolders("a");
  await client.listFolders("b");
  await other.listFolders("a");
  title = "New title";
  await client.listWorkspaces();
  const { workspaces } = read("alpha");
  assert.equal(workspaces.a.title, title);
  assert.deepEqual(workspaces.a.folders, [{ id: "docs", name: "Saved", parentId: "root" }]);
  assert.equal(workspaces.b.folders[0].name, "Second");
  assert.equal(read("beta").workspaces.a.folders[0].name, "Private");
});

it("keeps workspace IDs as data and returns the live listing if the cache is unreadable", async () => {
  const host = "cache.example.invalid";
  const orgId = "qa";
  const profile = "names";
  const client = new FusebaseClient({ host, orgId, profile, cookie: "fixture", autoRefresh: false });
  const file = cachePath(host, orgId, profile);
  const expected = [{ id: "notesFolder#docs", parentId: "root", name: "Folder" }];
  fetch.mockResolvedValueOnce(Response.json(expected)).mockResolvedValueOnce(Response.json(expected));
  await client.listFolders("toString");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(stored.host, host);
  assert.equal(stored.orgId, orgId);
  assert.equal(stored.workspaces.toString.folders[0].name, "Folder");
  atomicWrite(file, "incomplete");
  assert.deepEqual(await client.listFolders("other"), expected);
  assert.equal(readFileSync(file, "utf8"), "incomplete");
});

it("keeps the 64 most recently used bridges and separates token sets", () => {
  const get = (i) => bridgeFor({ gateToken: "fixture" + i });
  const current = get(0),
    stale = get(1);
  for (let i = 2; i < 64; i++) get(i);
  assert.equal(get(0), current);
  get(64);
  assert.notEqual(get(1), stale);
  assert.equal(get(0), current);
  assert.equal(fetch.mock.calls.length, 0);
});

it("a missing configuration prevents normal use but leaves the offline health probe actionable", async () => {
  assert.throws(() => buildClient(), /not configured/);
  const result = await sessionHealth(await clientProvider()(undefined, { probe: true }));
  assert.equal(result.isError, true);
  const { status, authenticated, recommendation } = JSON.parse(result.content[0].text);
  assert.equal(status, "MISSING");
  assert.equal(authenticated, false);
  assert.match(recommendation, /--doctor/);
  assert.equal(fetch.mock.calls.length, 0);
});

it("exposes the programmatic extended tier and describes available routes without reaching them", async () => {
  const env = { FUSEBASE_TOKEN: "dummy-credential" };
  const settings = serverSettings({}, env);
  const build = vi.fn();
  const { server, catalog, enableExtendedTools, getActiveProfile } = createFusebaseServer({
    ...settings.policy,
    buildClient: build,
  });
  try {
    enableExtendedTools();
    assert.equal(getActiveProfile(), undefined);
    assert.throws(() => catalog.setTier("focused", []), /one or more/);
    const report = diagnose(settings, catalog, env);
    const text = formatDiagnosis(report);
    assert.equal(report.tools.activeTools, report.tools.totalTools);
    assert.match(text, /gate, dashboards/);
    assert.doesNotMatch(text, /dummy-credential/);
    assert.equal(build.mock.calls.length, 0);
    assert.equal(fetch.mock.calls.length, 0);
  } finally {
    await server.close();
  }
});

it("rejects invalid concurrency and starter formats before opening a transport", () => {
  for (const n of [0, 1.5, -1, NaN]) assert.throws(() => new ToolRuntime(n), /positive integer/);
  const server = {};
  assert.equal(toolRuntime(server), toolRuntime(server));
  assert.throws(() => starterConfig("text"), /--client-config/);
});

it("validates configuration limits, public endpoints and missing feature metadata", () => {
  for (const name of ["MCP_SHUTDOWN_TIMEOUT_MS", "GATE_MCP_TIMEOUT_MS", "GATE_MCP_MAX_RESPONSE_BYTES"]) {
    assert.throws(() => serverSettings({}, { [name]: "2147483648" }), /must not exceed/);
  }
  assert.throws(() => publicEndpoint("https://qa.example:70000/mcp"), /MCP_PUBLIC_URL/);
  assert.throws(
    () => connectionInfo({ server: { getNegotiatedProtocolVersion: () => undefined } }, { mcpReq: {} }),
    /not configured/,
  );
  assert.throws(() => toolConnections("unregistered"), /Missing connection metadata/);
});

it("diagnoses named profiles, filtered Dashboards, OAuth and legacy policy offline", async () => {
  const cases = [
    [{ FUSEBASE_PROFILE: "qa" }, /Named profiles/],
    [{ FUSEBASE_TOOL_ALLOWLIST: "list_pages", FUSEBASE_DASHBOARDS_TOKEN: "fixture" }, /policy excludes Dashboards/],
    [
      {
        MCP_TRANSPORT: "http",
        MCP_PUBLIC_URL: "https://qa.example/mcp",
        MCP_OAUTH_ISSUER: "https://issuer.example",
        MCP_OAUTH_JWKS_URL: "https://issuer.example/jwks",
      },
      /OAuth is configured[\s\S]+Server Card/,
    ],
    [{ MCP_TRANSPORT: "http", MCP_TRUSTED_LOCAL_CLIENT: "true" }, /Older HTTP sessions/],
  ];
  for (const [env, pattern] of cases) {
    const settings = serverSettings({}, env);
    const { server, catalog } = createFusebaseServer({ ...settings.policy, buildClient: vi.fn() });
    try {
      const report = diagnose(settings, catalog, env, env.MCP_TRUSTED_LOCAL_CLIENT ? catalog : undefined);
      assert.match(report.hints.join("\n"), pattern);
    } finally {
      await server.close();
    }
  }
  assert.equal(fetch.mock.calls.length, 0);
});

it("discards only its own temporary file when atomic publication fails", () => {
  const folder = join(root, "publish");
  const destination = join(folder, "existing-directory");
  mkdirSync(destination, { recursive: true });
  assert.throws(() => atomicWrite(destination, "fixture"));
  assert.deepEqual(readdirSync(folder), ["existing-directory"]);
  assert.throws(() => appendApiLog("line", 1), /at least two bytes/);
});

it("distinguishes mislabeled plain text from malformed JSON and missing workspace records", async () => {
  assert.equal(
    await webResponse(new Response("plain text", { headers: { "Content-Type": "text/html" } }), false),
    "plain text",
  );
  await assert.rejects(
    webResponse(new Response("plain text", { headers: { "Content-Type": "application/json" } }), false),
    /malformed/,
  );
  assert.throws(() => checkWorkspaces({}, "org"), /workspace list/);
});

it("ignores non-guide links, absent guide bodies and non-image contact links", () => {
  assert.equal(parseGuideUrl("http://["), null);
  assert.deepEqual(guideLinks('<a href="/about">About</a><a>More</a>', []), []);
  assert.throws(() => guideArticle("<html><frameset></frameset></html>"), /no article or body/);
  for (const value of ["mailto:help@example.invalid", "tel:123"]) {
    assert.notEqual(attr("href", value), "");
    assert.equal(attr("src", value), "");
  }
});

it("limits nested diagnostics and redacts unparseable URLs", () => {
  assert.equal(redactDiagnosticUrl("http://["), "[invalid URL]");
  let detail = "sensitive fixture";
  for (let i = 0; i < 5; i++) detail = JSON.stringify({ message: detail, status: 503 });
  const message = publicErrorMessage(Error(detail));
  assert.match(message, /nested details omitted/);
  assert.doesNotMatch(message, /sensitive fixture/);
});

it("permits an alternate route only after an unambiguous pre-write rejection", () => {
  assert.equal(wsWriteNeverSent(undefined), false);
  for (const n of [200, 401, 403, 408, 409, 425, 429, 503]) {
    assert.equal(isSafeToRetryElsewhere(Error("HTTP " + n + " from Gate")), n === 401);
  }
});

it("accepts blank stream separators while requiring the final marker", () => {
  const event = '\n{"t":"text","c":"Ok"}\n\n';
  assert.equal(parseAgentStream(event + "[FULL]{}[!FULLEND]\n", "t").text, "Ok");
  assert.throws(() => parseAgentStream(event, "t"), /before completion/);
});

it("delivers a completed result if the progress transport disappears", async () => {
  const notify = vi
    .fn()
    .mockRejectedValueOnce(Error("closed"))
    .mockImplementation(() => {
      throw Error("closed");
    });
  const mcpReq = { signal: new AbortController().signal, _meta: { progressToken: 0 }, notify };
  assert.equal(await withRequest({ mcpReq }, async () => 42), 42);
  assert.deepEqual(
    notify.mock.calls.map(([message]) => message.params.progress),
    [0, 1],
  );
  assert.equal(await withRequest(undefined, async () => 7), 7);
});

function failedBody() {
  return { cancel: vi.fn().mockRejectedValue(Error("stream already closed")) };
}

it("keeps release availability unknown when an upstream error body cannot be canceled", async () => {
  const body = failedBody();
  fetch.mockResolvedValueOnce({ ok: false, body });
  const info = await versionInfo(true);
  assert.equal(info.checked, false);
  assert.equal(info.update_available, null);
  assert.equal(body.cancel.mock.calls.length, 1);
});

it("reports the guide server error even if the response stream already closed", async () => {
  const body = failedBody();
  fetch.mockResolvedValueOnce({ ok: false, status: 503, body, headers: new Headers() });
  await assert.rejects(downloadArticle("https://thefusebase.com/guides/basics/qa/"), /HTTP 503/);
  assert.equal(body.cancel.mock.calls.length, 1);
});

it("strips the signed file URL from transport and HTTP failures", async () => {
  const url = "https://example.invalid/qa?private-marker";
  const bridge = { toolCall: async () => ({ fileName: "qa.txt", size: 1, expiresAt: Date.now() / 1000 + 900, url }) };
  const receive = () => downloadWorkspaceFile(bridge, "org", "ws", "file");
  const body = failedBody();
  fetch.mockRejectedValueOnce(Error(url)).mockResolvedValueOnce({ ok: false, status: 503, body });
  for (const reason of [/network access/, /HTTP 503/]) {
    await assert.rejects(receive(), (err) => {
      assert.match(err.message, reason);
      assert.doesNotMatch(err.message, /example.invalid|private-marker/);
      return true;
    });
  }
  assert.equal(body.cancel.mock.calls.length, 1);
});

it("rejects a missing file body and cancels a refused download without changing the destination", async () => {
  await assert.rejects(receiveAttachment(new Response(null)), /no file body/);
  const out = join(root, "downloads");
  vi.stubEnv("FUSEBASE_DOWNLOAD_DIR", out);
  mkdirSync(join(out, "folder", "occupied"), { recursive: true });
  const body = failedBody();
  const response = { headers: new Headers(), bodyUsed: false, body };
  await assert.rejects(receiveAttachment(response, { toFile: "folder/occupied", overwrite: true }), /regular file/);
  assert.deepEqual(readdirSync(join(out, "folder")), ["occupied"]);
  assert.equal(body.cancel.mock.calls.length, 1);
});
