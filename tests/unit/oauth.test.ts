import { randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT, exportJWK } from "jose";
import { afterEach, expect, it, vi } from "vitest";
import { serverSettings } from "../../src/settings.js";
import { startHttpServer, type HttpServerHandle } from "../../src/http-server.js";
import { createFusebaseServer } from "../../src/server.js";
import { fakeClient } from "./helpers/server.js";
import { modernHttp } from "./helpers/modern-http.js";

const issuer = "https://issuer.example.org/";
const audience = "https://connector.example.org/mcp";
const metadata = "/.well-known/oauth-protected-resource/mcp";
const jwks = issuer + "keys";
const env = {
  MCP_OAUTH_RESOURCE_URL: audience, MCP_OAUTH_ISSUER: issuer, MCP_OAUTH_JWKS_URL: jwks,
  MCP_OAUTH_CLIENT_CREDENTIALS: "true", MCP_OAUTH_ENTERPRISE_MANAGED: "true",
  FUSEBASE_MCP_EVENTS: "true", FUSEBASE_TASK_AFTER_MS: "5",
};
const page = { workspaceId: "ws", pageId: "page" };
const write = { name: "append_page_content", arguments: { ...page, markdown: "test text" } };
const handles: HttpServerHandle[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(handles.splice(0).map(handle => handle.close()));
});

async function setup() {
  // Only ephemeral fixtures. No key is read from local storage or written to disk.
  const pair = await generateKeyPair("ES256");
  const key = { ...await exportJWK(pair.publicKey), kid: "test", use: "sig", alg: "ES256" };
  const fetchLocal = globalThis.fetch;
  const keys = vi.fn(() => Response.json({ keys: [key] }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (path, options) => {
    const url = String(path instanceof Request ? path.url : path);
    if (url === jwks) return keys();
    if (!url.startsWith("http://127.0.0.1:")) throw new Error("Unexpected network access");
    return fetchLocal(path, options);
  });
  const now = Math.floor(Date.now() / 1000);
  const token = async (changes: Record<string, unknown> = {}, typ = "at+jwt") => ({
    Authorization: "Bearer " + await new SignJWT({
      iss: issuer, sub: "reader", client_id: "client", aud: audience, iat: now, exp: now + 300,
      jti: randomUUID(), scope: "fusebase:read", ...changes,
    }).setProtectedHeader({ typ, alg: "ES256", kid: "test" }).sign(pair.privateKey),
  });
  const appendPageContent = vi.fn().mockResolvedValue({ success: true });
  const deletePage = vi.fn();
  const readPageDocument = vi.fn().mockResolvedValue({ format: "html", text: "sample" });
  const buildClient = vi.fn(() => fakeClient({ appendPageContent, deletePage, readPageDocument }));
  const { http, policy } = serverSettings({ transport: "http", port: "0" }, env);
  const handle = await startHttpServer(http!, () => createFusebaseServer({ ...policy, buildClient }).server, { version: "test" });
  handles.push(handle);
  const base = "http://127.0.0.1:" + handle.port;
  const post = modernHttp(base, { elicitation: { form: {} }, extensions: { "io.modelcontextprotocol/tasks": {} } });
  return { token, keys, base, post, buildClient, appendPageContent, deletePage, readPageDocument };
}

it("keeps OAuth opt-in, separate from Server Cards, and requires an explicit, consistent issuer configuration", () => {
  const config = (extra: NodeJS.ProcessEnv) => serverSettings({ transport: "http" }, { ...env, ...extra });
  expect(config({ MCP_HOST: "0.0.0.0" })).toMatchObject({
    http: { stateless: true, oauth: { resource: audience } }, policy: { oauth: true, remote: true, stateless: true, publicCard: false },
  });
  expect(config({ MCP_PUBLIC_URL: audience, MCP_OAUTH_RESOURCE_URL: undefined }).http?.oauth?.resource).toBe(audience);
  for (const extra of [
    { MCP_AUTH_TOKEN: "example-test-token" }, { MCP_OAUTH_JWKS_URL: "" }, { MCP_OAUTH_RESOURCE_URL: undefined },
    { MCP_OAUTH_ISSUER: "http://issuer.example.org" }, { MCP_OAUTH_ISSUER: issuer + "?v=1" },
    { MCP_OAUTH_JWKS_URL: "https://user@example.org/keys" }, { MCP_PUBLIC_URL: "https://other.example.org/mcp" },
    { MCP_TRUSTED_LOCAL_CLIENT: "true" }, { MCP_STATELESS: "false" },
  ]) expect(() => config(extra)).toThrow(/MCP_/);
  expect(serverSettings({}, env).policy.oauth).toBe(false);
});

it("reports an unavailable issuer without calling a tool and recovers on the next request", async () => {
  const { keys, token, post, buildClient } = await setup();
  keys.mockImplementationOnce(() => { throw new TypeError("fixture service unreachable"); });
  const headers = await token();
  const failed = await post.raw("server/discover", {}, headers);
  expect(failed.status).toBe(500);
  expect(await failed.text()).not.toContain(headers.Authorization);
  expect(buildClient).not.toHaveBeenCalled();
  expect((await post.raw("server/discover", {}, headers)).status).toBe(200);
  expect(keys).toHaveBeenCalledTimes(2);
});

it("publishes RFC 9728 metadata, challenges missing access and checks issuer, audience, lifetime and token type", async () => {
  const { base, keys, token, post, buildClient } = await setup();
  const response = await fetch(base + metadata);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    resource: audience, resource_name: "FuseBase", authorization_servers: [issuer],
    scopes_supported: ["fusebase:read", "fusebase:write"], bearer_methods_supported: ["header"],
    resource_documentation: expect.stringContaining("OPERATIONS"),
  });
  const absent = await post.raw("server/discover", {});
  expect(absent.status).toBe(401);
  expect(absent.headers.get("www-authenticate")).toContain('resource_metadata="https://connector.example.org' + metadata + '"');
  expect(absent.headers.get("www-authenticate")).toContain('scope="fusebase:read"');
  expect((await fetch(base + "/mcp/server-card")).status).toBe(401);
  expect((await fetch(base + "/metrics")).status).toBe(401);
  const malformed = await post.raw("server/discover", {}, { Authorization: "Unsupported method" });
  expect(malformed.status).toBe(401);
  expect(keys).not.toHaveBeenCalled();
  for (const headers of [
    await token({ aud: "https://another.example.org" }), await token({ iss: issuer + "other" }),
    await token({ exp: 1 }), await token({ client_id: undefined }), await token({}, "JWT"),
    await token({ cnf: {} }), await token({ sub: "" }),
  ]) {
    const rejected = await post.raw("tools/call", write, headers);
    expect(rejected.status).toBe(401);
    expect(await rejected.text()).not.toContain(headers.Authorization);
  }
  expect(keys).toHaveBeenCalledOnce();
  expect(buildClient).not.toHaveBeenCalled();
});

it("uses SDK step-up challenges for write tools on both HTTP revisions before handlers run", async () => {
  const { post, base, token, buildClient, appendPageContent } = await setup();
  const read = await token();
  const writeOnly = await token({ scope: "fusebase:write" });
  const writer = await token({ scope: "fusebase:read fusebase:write" });
  expect((await post.raw("server/discover", {}, writeOnly)).status).toBe(403);
  const { result } = await post("server/discover", {}, read);
  expect(result.capabilities).toMatchObject({ extensions: {
    "io.modelcontextprotocol/oauth-client-credentials": {}, "io.modelcontextprotocol/enterprise-managed-authorization": {},
    "io.modelcontextprotocol/events": { listChanged: false }, "io.modelcontextprotocol/tasks": {},
  } });
  expect((await post("tools/call", { name: "check_version", arguments: {} }, read)).result.structuredContent)
    .toMatchObject({ mcp: { features: { oauth: true, oauthWriteScope: false, events: true } } });
  const legacy = (headers: Record<string, string>) => fetch(base + "/mcp", {
    method: "POST",
    headers: { ...headers, "Mcp-Protocol-Version": "2025-11-25", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ id: 4, jsonrpc: "2.0", method: "tools/call", params: write }),
  });
  for (const denied of [await post.raw("tools/call", write, read), await legacy(read)]) {
    expect(denied.status).toBe(403);
    const challenge = denied.headers.get("www-authenticate");
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="fusebase:read fusebase:write"');
    expect(challenge).toContain(metadata);
  }
  expect(buildClient).not.toHaveBeenCalled();
  expect((await post("tools/call", write, writer)).result.isError).toBeFalsy();
  expect((await legacy(writer)).status).toBe(200);
  expect(appendPageContent).toHaveBeenCalledTimes(2);
  expect((await fetch(base + "/sse", { headers: read })).status).toBe(404);
});

it("binds approvals, polls and tasks to the subject and client across access-token renewal", async () => {
  const { post, token, deletePage, readPageDocument } = await setup();
  const scope = "fusebase:read fusebase:write";
  const current = await token({ scope }), renewed = await token({ scope }), colleague = await token({ scope, sub: "other" });
  const deletion = { name: "delete_page", arguments: page };
  const pending = (await post("tools/call", deletion, current)).result;
  expect(pending.resultType).toBe("input_required");
  const retry = { ...deletion, requestState: pending.requestState, inputResponses: {
    review: { action: "accept", content: { confirmed: true } },
  } };
  expect((await post("tools/call", retry, colleague)).error?.code).toBe(-32602);
  expect(deletePage).not.toHaveBeenCalled();
  expect((await post("tools/call", retry, renewed)).result.isError).toBeFalsy();
  expect(deletePage).toHaveBeenCalledOnce();

  const poll = { name: "fusebase.page.changed", arguments: page };
  const cursor = (await post("events/poll", poll, current)).result.cursor;
  expect((await post("events/poll", { ...poll, cursor }, colleague)).result.truncated).toBe(true);
  expect((await post("events/poll", { ...poll, cursor }, renewed)).result.truncated).toBe(false);
  let finish!: () => void;
  readPageDocument.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ text: "page", format: "html" }); }));
  try {
    const task = (await post("tools/call", { name: "get_page_content", arguments: page }, current)).result;
    expect(task.resultType).toBe("task");
    const params = { taskId: task.taskId };
    expect((await post("tasks/get", params, colleague)).error?.code).toBe(-32602);
    expect((await post("tasks/get", params, await token({ scope, client_id: "different" }))).error?.code).toBe(-32602);
    expect((await post("tasks/get", params, renewed)).result.status).toBe("working");
  } finally { finish(); }
});
