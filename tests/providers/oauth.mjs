// Test a real client-credentials grant and HTTPS key discovery with an ephemeral issuer.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { join } from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";
import {
  Client, ClientCredentialsProvider, discoverAuthorizationServerMetadata, fetchToken, StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createFusebaseServer } from "../../dist/server.js";
import { startHttpServer } from "../../dist/http-server.js";
import { serverSettings } from "../../dist/settings.js";
import { modernHttp } from "../unit/helpers/modern-http.ts";
import { fakeClient } from "../unit/helpers/server.ts";

const fixture = createRequire(join(process.argv[2], "package.json"));
const { Provider } = await import(pathToFileURL(fixture.resolve("oidc-provider")).href);
const { generate } = fixture("selfsigned");
const audience = "https://mcp.example.invalid/mcp";
const scopes = "fusebase:read fusebase:write";
const clientId = "qa-loopback";
const secret = randomBytes(48).toString("hex");
const trusted = tls.getCACertificates("default");
const cert = await generate([{ name: "commonName", value: "127.0.0.1" }], {
  keySize: 2048, algorithm: "sha256", notAfterDate: new Date(Date.now() + 360_000),
  extensions: [
    { name: "basicConstraints", cA: true },
    { name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] },
  ],
});
const listener = createServer({ key: cert.private, cert: cert.cert });
let service, keysRead = 0, writes = 0;

async function grant(metadata, scope) {
  const client = new ClientCredentialsProvider({
    clientId, clientSecret: secret, expectedIssuer: metadata.issuer, scope,
  });
  const body = await fetchToken(client, metadata.issuer, { metadata, resource: new URL(audience), scope });
  assert.equal(body.token_type.toLowerCase(), "bearer");
  assert.equal(body.scope, scope);
  assert(body.expires_in > 0 && body.expires_in <= 60);
  return { Authorization: "Bearer " + body.access_token };
}

try {
  tls.setDefaultCACertificates([cert.cert]);
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const issuer = "https://127.0.0.1:" + listener.address().port;
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = pair.privateKey.export({ format: "jwk" });
  const provider = new Provider(issuer, {
    clients: [{
      client_id: clientId, client_secret: secret, grant_types: ["client_credentials"], response_types: [],
      redirect_uris: [], token_endpoint_auth_method: "client_secret_basic", scope: scopes,
    }],
    jwks: { keys: [{ ...jwk, kid: "loopback", use: "sig", alg: "RS256" }] },
    cookies: { keys: [randomBytes(32).toString("hex")] },
    ttl: { ClientCredentials: 60 },
    features: {
      devInteractions: { enabled: false }, clientCredentials: { enabled: true },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo: async (_ctx, resource) => {
          assert.equal(resource, audience);
          return { scope: scopes, audience, accessTokenTTL: 60, accessTokenFormat: "jwt", jwt: { sign: { alg: "RS256" } } };
        },
      },
    },
    scopes: ["openid", ...scopes.split(" ")],
  });
  const callback = provider.callback();
  listener.on("request", (request, response) => {
    if (request.url === "/jwks") keysRead++;
    callback(request, response);
  });
  const discovery = await discoverAuthorizationServerMetadata(issuer);
  assert.equal(discovery.issuer, issuer);
  assert(discovery.grant_types_supported.includes("client_credentials"));
  for (const url of [discovery.token_endpoint, discovery.jwks_uri]) assert.equal(new URL(url).origin, issuer);

  const { http, policy } = serverSettings({ transport: "http", port: "0" }, {
    MCP_OAUTH_RESOURCE_URL: audience, MCP_OAUTH_ISSUER: issuer, MCP_OAUTH_JWKS_URL: discovery.jwks_uri,
    MCP_OAUTH_CLIENT_CREDENTIALS: "true",
  });
  const buildClient = () => fakeClient({ appendPageContent: async () => { writes++; return { success: true }; } });
  service = await startHttpServer(http, () => createFusebaseServer({ ...policy, buildClient }).server, { version: "test" });
  const url = "http://127.0.0.1:" + service.port;
  const metadata = await (await fetch(url + "/.well-known/oauth-protected-resource/mcp")).json();
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  assert.equal(metadata.resource, audience);

  const post = modernHttp(url);
  const reader = await grant(discovery, "fusebase:read");
  const response = await post("server/discover", {}, reader);
  assert(response.result.capabilities.extensions["io.modelcontextprotocol/oauth-client-credentials"]);
  const version = { name: "check_version", arguments: {} };
  const read = await post("tools/call", version, reader);
  assert.equal(read.result.structuredContent.mcp.features.oauthWriteScope, false);
  const write = { name: "append_page_content", arguments: { workspaceId: "ws", pageId: "page", markdown: "example" } };
  const stepUp = await post.raw("tools/call", write, reader);
  assert.equal(stepUp.status, 403);
  assert(stepUp.headers.get("www-authenticate")?.includes(scopes));
  assert.equal(writes, 0);
  const writer = await grant(discovery, scopes);
  const result = await post("tools/call", write, writer);
  assert(result.result && !result.result.isError);
  assert.equal(writes, 1);

  const legacy = await fetch(url + "/mcp", {
    method: "POST", headers: {
      ...reader, "Mcp-Protocol-Version": "2025-11-25", "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ id: 2, jsonrpc: "2.0", method: "tools/call", params: version }),
  });
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json()).result.structuredContent.mcp.features.oauthWriteScope, false);
  // Emulate the HTTPS ingress locally. Only the two fixture servers may receive requests.
  const client = new Client({ name: "oauth-test", version: "1" }, { versionNegotiation: { mode: "auto" } });
  const authProvider = new ClientCredentialsProvider({
    clientId, clientSecret: secret, expectedIssuer: issuer, scope: "fusebase:read",
  });
  const priorWrites = writes;
  const transport = new StreamableHTTPClientTransport(new URL(audience), {
    authProvider,
    fetch: (input, init) => {
      const original = new URL(input instanceof globalThis.Request ? input.url : input);
      assert([issuer, new URL(audience).origin].includes(original.origin), "Unexpected destination");
      const target = original.origin === issuer ? original : new URL(original.pathname + original.search, url);
      return fetch(target, { ...init, redirect: "error" });
    },
  });
  try {
    await client.connect(transport);
    const before = await client.callTool(version);
    assert.equal(before.structuredContent.mcp.features.oauthWriteScope, false);
    const reply = await client.callTool(write);
    assert(!reply.isError);
    assert.equal(writes, priorWrites + 1);
    const after = await client.callTool(version);
    assert.equal(after.structuredContent.mcp.features.oauthWriteScope, true);
  } finally { await client.close(); }
  assert.equal(keysRead, 1);
  console.log("OAuth passed. HTTPS discovery, client credentials, key reuse, scope challenge, SDK step-up and legacy read.");
} finally {
  tls.setDefaultCACertificates(trusted);
  listener.closeAllConnections();
  if (listener.listening) await new Promise(done => listener.close(done));
  await service?.close();
}
