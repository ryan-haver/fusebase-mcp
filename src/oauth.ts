/** Optional OAuth resource server. Client registration, login and grants stay with the operator's issuer. */
import { createHash } from "node:crypto";
import {
  bearerAuthChallengeResponse, getOAuthProtectedResourceMetadataUrl, verifyBearerToken,
  OAuthError, OAuthErrorCode, type AuthInfo, type OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/server";
import { envFlag } from "./config.js";
import { publicEndpoint } from "./server-card.js";

export type OAuthSettings = {
  issuer: string;
  jwks: string;
  resource: string;
  clientCredentials: boolean;
  enterpriseManaged: boolean;
};

export const readScope = "fusebase:read";
export const writeScope = "fusebase:write";

function httpsUrl(name: string, value?: string) {
  if (value && /^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/.test(value) && URL.canParse(value)) return value;
  throw new Error(name + " must be an HTTPS URL without credentials, query or fragment.");
}

export function oauthSettings(env: NodeJS.ProcessEnv, card?: string): OAuthSettings | undefined {
  const clientCredentials = envFlag(env, "MCP_OAUTH_CLIENT_CREDENTIALS");
  const enterpriseManaged = envFlag(env, "MCP_OAUTH_ENTERPRISE_MANAGED");
  if (!env.MCP_OAUTH_ISSUER && !env.MCP_OAUTH_RESOURCE_URL && !env.MCP_OAUTH_JWKS_URL && !clientCredentials && !enterpriseManaged) return;
  if (env.MCP_AUTH_TOKEN) throw new Error("OAuth and MCP_AUTH_TOKEN are mutually exclusive. Configure one access mode.");
  if (envFlag(env, "MCP_TRUSTED_LOCAL_CLIENT")) throw new Error("OAuth requires the restricted HTTP policy. Unset MCP_TRUSTED_LOCAL_CLIENT.");
  if (env.MCP_STATELESS !== undefined && !envFlag(env, "MCP_STATELESS")) {
    throw new Error("OAuth requires the stateless HTTP transport. Unset MCP_STATELESS or set it to true.");
  }
  const issuer = httpsUrl("MCP_OAUTH_ISSUER", env.MCP_OAUTH_ISSUER);
  const jwks = httpsUrl("MCP_OAUTH_JWKS_URL", env.MCP_OAUTH_JWKS_URL);
  const resource = publicEndpoint(env.MCP_OAUTH_RESOURCE_URL || card, "MCP_OAUTH_RESOURCE_URL");
  if (!resource) throw new Error("Set MCP_OAUTH_RESOURCE_URL to your public HTTPS /mcp endpoint.");
  if (card && card !== resource) throw new Error("MCP_OAUTH_RESOURCE_URL and MCP_PUBLIC_URL must identify the same endpoint.");
  return { issuer, resource, jwks, clientCredentials, enterpriseManaged };
}

/** A shared client ID (e.g. a desktop app) does not identify the signed-in user. */
export function principal(auth?: AuthInfo) {
  return typeof auth?.extra?.principal === "string" ? auth.extra.principal : auth?.clientId;
}

export async function oauthAccess(config: OAuthSettings) {
  const { createRemoteJWKSet, jwtVerify, errors } = await import("jose");
  const resource = new URL(config.resource);
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const metadata: OAuthProtectedResourceMetadata = {
    resource: resource.href, resource_name: "FuseBase", authorization_servers: [config.issuer],
    scopes_supported: [readScope, writeScope], bearer_methods_supported: ["header"],
    resource_documentation: "https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/OPERATIONS.md",
  };
  // No redirects or token-supplied key URLs. One bounded, rotating key cache per listener.
  const keys = createRemoteJWKSet(new URL(config.jwks), { timeoutDuration: 5000, cacheMaxAge: 300_000 });
  const invalid = () => new OAuthError(OAuthErrorCode.InvalidToken, "Expected an active access token for this MCP server.");
  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        const { payload } = await jwtVerify(token, keys, {
          issuer: config.issuer, audience: resource.href, typ: "at+jwt", algorithms: ["RS256", "PS256", "ES256", "EdDSA"],
          requiredClaims: ["exp", "iat", "sub", "client_id", "jti"],
        });
        const clientId = payload.client_id;
        if (typeof clientId !== "string" || !clientId.trim() || typeof payload.sub !== "string" || !payload.sub.trim() ||
          typeof payload.jti !== "string" || !payload.jti.trim() || payload.cnf !== undefined ||
          !payload.exp || !Number.isSafeInteger(payload.exp) || !payload.iat || !Number.isSafeInteger(payload.iat) ||
          payload.iat > Date.now() / 1000 + 30 || payload.iat >= payload.exp) throw invalid();
        const id = createHash("sha256").update(JSON.stringify([config.issuer, clientId, payload.sub])).digest("base64url");
        return {
          token, clientId, scopes: typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [],
          expiresAt: payload.exp, resource, extra: { principal: id },
        };
      } catch (error) {
        if (error instanceof errors.JWKSTimeout || error instanceof TypeError) {
          throw new OAuthError(OAuthErrorCode.ServerError, "Authorization service unavailable.");
        }
        throw invalid();
      }
    },
  };
  const options = { verifier, expectedResource: resource, requiredScopes: [readScope], resourceMetadataUrl: metadataUrl };
  return {
    path: new URL(metadataUrl).pathname, metadata,
    async authenticate(header?: string) {
      try {
        if (header && !/^Bearer [^\s]+$/i.test(header)) throw invalid();
        return await verifyBearerToken(header, options);
      } catch (error) {
        return bearerAuthChallengeResponse(error, options);
      }
    },
  };
}
