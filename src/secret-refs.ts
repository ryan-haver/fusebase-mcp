/**
 * 1Password integration. See docs/1PASSWORD.md for the set-up.
 *
 * The recommended launch is `op run --env-file=.env -- node dist/index.js`: op run resolves the
 * `op://` references before the server starts, and the steps below find nothing to resolve.
 * Without op run, startup (config.ts loadEnvironment) does it itself:
 *  1. FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN is usually an `op://` reference to the service account
 *     token saved in 1Password. It is read with the 1Password CLI through the desktop app, as the
 *     account in FUSEBASE_OP_ACCOUNT (you approve the prompt), so the token is never on disk.
 *  2. The 1Password Environment FUSEBASE_OP_ENVIRONMENT_ID is loaded with the 1Password SDK and
 *     that service account (the stable CLI can't read Environments yet).
 *  3. Any other `op://` value is read with the CLI as the service account.
 *
 * OP_SERVICE_ACCOUNT_TOKEN from the surrounding environment is never passed to `op`: on a shared
 * machine it may belong to another tool's service account.
 *
 * A reference that can't be resolved is removed from the environment (never left as the literal
 * "op://..." string, which would be sent as a token) and reported by variable name only.
 */

import { execFileSync } from "child_process";
import { version } from "./version.js";

export type SecretReader = (ref: string) => string;

// Long enough for a person to approve the desktop app prompt.
const OP_TIMEOUT_MS = 120_000;

export function isSecretReference(value: string | undefined): value is string {
  return typeof value === "string" && value.startsWith("op://");
}

/**
 * Read one secret with `op read`: as the FuseBase service account once its token is resolved,
 * otherwise through the desktop app as FUSEBASE_OP_ACCOUNT.
 */
export function opRead(ref: string): string {
  const env = { ...process.env };
  delete env.OP_SERVICE_ACCOUNT_TOKEN; // may belong to another tool
  const args = ["read", "--no-newline", ref];
  const saToken = process.env.FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN;
  if (saToken && !isSecretReference(saToken)) {
    env.OP_SERVICE_ACCOUNT_TOKEN = saToken;
  } else if (process.env.FUSEBASE_OP_ACCOUNT) {
    args.unshift("--account", process.env.FUSEBASE_OP_ACCOUNT);
  }
  return execFileSync("op", args, {
    encoding: "utf-8",
    env,
    timeout: OP_TIMEOUT_MS,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Replace every `op://` value in `env` with its secret. Returns the names of variables that
 * could not be resolved (they are deleted from `env`).
 */
export function resolveSecretReferences(
  env: NodeJS.ProcessEnv = process.env,
  read: SecretReader = opRead,
  only?: readonly string[],
): string[] {
  const failed: string[] = [];
  const cache = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    if (!isSecretReference(value)) continue;
    if (only && !only.includes(name)) continue;
    try {
      let secret = cache.get(value);
      if (secret === undefined) {
        secret = read(value).trim();
        if (!secret) throw new Error("empty value");
        cache.set(value, secret);
      }
      env[name] = secret;
    } catch {
      delete env[name];
      failed.push(name);
      console.error(`[fusebase] Could not read ${name} from 1Password. Check CLI sign-in and access.`);
    }
  }
  return failed;
}

// ─── 1Password Environments ─────────────────────────────────────

/** Fetch an Environment's variables (name → value). */
export type EnvironmentFetcher = (environmentId: string, serviceAccountToken: string) => Promise<Array<{ name: string; value: string }>>;

/** Read an Environment with the 1Password SDK (loaded only when an Environment is configured). */
export const sdkFetchEnvironment: EnvironmentFetcher = async (environmentId, serviceAccountToken) => {
  const { createClient } = await import("@1password/sdk");
  const client = await createClient({ auth: serviceAccountToken, integrationName: "fusebase-mcp", integrationVersion: version });
  const { variables } = await client.environments.getVariables(environmentId);
  return variables;
};

/**
 * Load the variables of the 1Password Environment named by FUSEBASE_OP_ENVIRONMENT_ID, read with
 * the service account in FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN. Variables already set in the real
 * environment win; `overridable` names (values that came from .env files) are replaced.
 * Returns names only. Startup checks the loaded marker before using any fallback credentials.
 */
export async function loadOnePasswordEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: { overridable?: ReadonlySet<string>; fetch?: EnvironmentFetcher } = {},
): Promise<string[]> {
  const environmentId = env.FUSEBASE_OP_ENVIRONMENT_ID?.trim();
  if (!environmentId) return [];
  // Already loaded by a parent process (its variables were inherited).
  if (env.FUSEBASE_OP_ENVIRONMENT_LOADED === environmentId) return [];
  // Only the FuseBase service account: OP_SERVICE_ACCOUNT_TOKEN may belong to another tool.
  const token = env.FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN;
  if (!token) {
    console.error("[fusebase] FUSEBASE_OP_ENVIRONMENT_ID is set but FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN is not; skipping the 1Password Environment.");
    return [];
  }
  try {
    const variables = await (options.fetch ?? sdkFetchEnvironment)(environmentId, token);
    const loaded: string[] = [];
    for (const { name, value } of variables) {
      if (!name || value === undefined || !isServerSetting(name)) continue;
      if (env[name] !== undefined && !options.overridable?.has(name)) continue; // the real environment wins
      env[name] = value;
      loaded.push(name);
    }
    env.FUSEBASE_OP_ENVIRONMENT_LOADED = environmentId;
    console.error(`[fusebase] Loaded ${loaded.length} settings from 1Password.`);
    return loaded;
  } catch {
    console.error("[fusebase] Could not load 1Password Environment. Verify service account access.");
    return [];
  }
}

function isServerSetting(name: string) {
  return /^(?:(?:FUSEBASE_|MCP_|GATE_MCP_|DASHBOARDS_MCP_)[A-Z0-9_]+|PORT)$/.test(name);
}

function requireReferences(env: NodeJS.ProcessEnv, read: SecretReader, names: string[]) {
  const failed = resolveSecretReferences(env, read, names);
  if (failed.length) throw new Error(`Could not resolve configured 1Password settings: ${failed.join(", ")}. Check access and restart.`);
}

/** Resolve only settings belonging to this server. A missing configured source must never
 * silently select different credentials or remove an operator's tool policy. */
export async function configureSecrets(
  env: NodeJS.ProcessEnv, overridable: ReadonlySet<string>,
  read = opRead, fetchEnvironment?: EnvironmentFetcher,
) {
  requireReferences(env, read, ["FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN"]);
  const id = env.FUSEBASE_OP_ENVIRONMENT_ID?.trim();
  await loadOnePasswordEnvironment(env, { overridable, fetch: fetchEnvironment });
  if (id && env.FUSEBASE_OP_ENVIRONMENT_LOADED !== id) {
    throw new Error("The configured 1Password Environment is unavailable. Check the service account and restart.");
  }
  requireServerReferences(env, read);
}

export function requireServerReferences(env: NodeJS.ProcessEnv, read = opRead) {
  requireReferences(env, read, Object.keys(env).filter(isServerSetting));
}
