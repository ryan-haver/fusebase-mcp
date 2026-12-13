#!/usr/bin/env node

/** Local, interactive setup. Importing this module does not start a login. */
import { chromium, type Cookie } from "playwright";
import * as path from "path";
import { pathToFileURL } from "node:url";
import { existsSync, realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { publicErrorMessage } from "./error-redaction.js";
import { assertTenantHost, normalizeProfile, loadEnvironment, hasAnyToken, type TokenConfig } from "./config.js";
import { getDataDir, isEncryptedCookieFresh, loadCredentialStore, saveEncryptedCookie, saveEncryptedToken } from "./crypto.js";

// ─── Config ─────────────────────────────────────────────────────

export interface AuthConfig {
  host: string;
  headless?: boolean;
  timeout?: number; // max wait for login in ms (default: 120_000)
  userDataDir?: string; // persistent browser profile path
  envFile?: string; // path to .env file to update
  profile?: string; // name of the agent profile, e.g. "agent-pm"
  autoCredentials?: { email: string; password: string }; // for headless auto-login
  proxy?: { server: string; username: string; password: string }; // SOCKS5 proxy
}

// ─── Core ───────────────────────────────────────────────────────

export async function refreshCookies(config: AuthConfig): Promise<string> {
  const {
    host,
    headless = false,
    timeout = 120_000,
  } = config;
  const profile = normalizeProfile(config.profile);
  assertTenantHost(host);

  // Persistent browser profile (keeps the FuseBase login): data/browser-profiles/<profile>.
  const userDataDir =
    config.userDataDir ??
    path.resolve(getDataDir(), "browser-profiles", profile || "default");

  const baseUrl = `https://${host}`;
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 5_000;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      if (attempt > 1) {
        console.error(`[auth] Retry attempt ${attempt}/${MAX_ATTEMPTS} (waiting ${RETRY_DELAY_MS / 1000}s)...`);
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
      }

      console.error(`[auth] Launching browser (headless=${headless})...`);
      const context = await chromium.launchPersistentContext(userDataDir, {
        headless,
        viewport: { width: 1280, height: 800 },
        // Playwright's proxy option (unlike --proxy-server) carries the relay credentials.
        ...(config.proxy ? { proxy: config.proxy } : {}),
      });

      try {
        const page = context.pages()[0] || (await context.newPage());

        // Navigate to Fusebase
        console.error(`[auth] Navigating to ${baseUrl}...`);

        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });

        // Wait a moment for redirects
        await page.waitForTimeout(2000);

        const currentUrl = page.url();

        if (currentUrl.includes("/auth")) {
          if (config.autoCredentials) {
            // Auto-fill login form
            console.error("[auth] Auto-login: filling credentials...");

            // Look for email input — try common selectors
            const emailInput = page.locator('input[type="email"], input[name="email"], input[placeholder*="mail" i]').first();
            await emailInput.waitFor({ state: "visible", timeout: 10_000 });
            await emailInput.fill(config.autoCredentials.email);

            // Look for password input
            const passwordInput = page.locator('input[type="password"]').first();
            await passwordInput.waitFor({ state: "visible", timeout: 10_000 });
            await passwordInput.fill(config.autoCredentials.password);

            // Submit — try common button patterns
            const submitBtn = page.locator('button[type="submit"], button:has-text("Sign in"), button:has-text("Log in"), button:has-text("Continue")').first();
            await submitBtn.click();

            console.error("[auth] Credentials submitted — waiting for redirect...");

          } else {
            // Manual login
            console.error("[auth] Login required — waiting for user to authenticate...");
            console.error("[auth] Please log in via the browser window.");
          }

          // Wait for navigation away from /auth/ (login complete)
          await page.waitForURL((url) => !url.toString().includes("/auth"), {
            timeout,
          });

          console.error("[auth] Login detected! Capturing cookies...");
          // Give the app a moment to fully load and set all cookies
          await page.waitForTimeout(3000);
        } else {
          console.error("[auth] Already logged in! Capturing cookies...");
        }

        // Capture all cookies for this domain
        const cookies = await context.cookies(baseUrl);
        console.error(`[auth] Captured ${cookies.length} cookies`);

        if (cookies.length === 0) {
          throw new Error("No cookies captured — authentication may have failed");
        }

        // Build cookie string
        const cookieString = cookies
          .map((c: Cookie) => `${c.name}=${c.value}`)
          .join("; ");

        // Save encrypted cookie to data/cookie.enc
        const cookieMeta = cookies.map((c: Cookie) => ({
          name: c.name,
          domain: c.domain,
          expires: c.expires,
        }));

        saveEncryptedCookie(
          cookieString,
          {
            host,
            cookieCount: cookies.length,
            cookies: cookieMeta,
          },
          profile
        );
        console.error(`[auth] Cookie saved encrypted (profile: ${profile || "default"})`);

        return cookieString;
      } finally {
        await context.close();
      }
    } catch (error) {
      const msg = publicErrorMessage(error);
      console.error(`[auth] Attempt ${attempt}/${MAX_ATTEMPTS} failed: ${msg}`);

      if (attempt === MAX_ATTEMPTS) {
        throw new Error(`Auth failed after ${MAX_ATTEMPTS} attempts. Last error: ${msg}`, { cause: error });
      }
    }
  }

  // Unreachable, but TypeScript needs it
  throw new Error("Auth failed: exhausted all retry attempts");
}

// ─── Helpers ────────────────────────────────────────────────────

/**
 * Check whether the stored cookie is likely still fresh.
 * Returns true if the file exists and no cookies have expired.
 */
export async function isCookieFresh(profile?: string): Promise<boolean> {
  try {
    return isEncryptedCookieFresh(profile);
  } catch {
    return false;
  }
}

// ─── CLI Entry Point ────────────────────────────────────────────

const help = `fusebase-auth [--profile NAME] [--host TENANT] [--headless] [--no-proxy]
fusebase-auth --from-env [--profile NAME]

  --from-env     Verify and save configured FuseBase tokens in the selected profile.
                 Reads FUSEBASE_GATE_TOKEN, FUSEBASE_DASHBOARDS_TOKEN or FUSEBASE_TOKEN.
  --host         Web login host, without https:// or a path. Defaults to FUSEBASE_HOST.
  --headless     Use an existing browser profile without opening a visible window.
  --auto         Use stored login credentials for a named profile.
  --no-proxy     Skip the configured local relay.

Run npm run setup:browser in a checkout before the first web login.
Successful logins save to FUSEBASE_DATA_DIR or the package's data directory.
Secrets are never printed. Prefer --from-env to passing tokens on the command line.`;

export function parseAuthArgs(args: string[]) {
  let flags;
  try {
    flags = parseArgs({ args, strict: true, allowPositionals: false, options: {
      help: { type: "boolean", short: "h" },
      profile: { type: "string" }, host: { type: "string" },
      auto: { type: "boolean" }, headless: { type: "boolean" }, "no-proxy": { type: "boolean" },
      "from-env": { type: "boolean" },
      token: { type: "string" }, "gate-token": { type: "string" }, "dashboards-token": { type: "string" },
    } }).values;
  } catch {
    throw new Error("Unknown option or missing value. Run fusebase-auth --help.");
  }
  const explicit = [flags.token, flags["gate-token"], flags["dashboards-token"]].filter(value => value !== undefined);
  if (explicit.some(value => !value.trim())) throw new Error("Token values cannot be empty.");
  if (flags["from-env"] && explicit.length) throw new Error("Use --from-env or explicit tokens on their own.");
  if ((explicit.length || flags["from-env"]) && (flags.auto || flags.headless || flags["no-proxy"])) {
    throw new Error("Token options cannot be combined with browser options.");
  }
  if (flags.profile === "") throw new Error("Missing profile name.");
  if (flags.host !== undefined) assertTenantHost(flags.host);
  return flags;
}

export async function verifyProfileTokens(tokens: TokenConfig, tenant: { host?: string; orgId?: string }) {
  if (!hasAnyToken(tokens)) throw new Error("No FuseBase tokens found. Configure a Gate, Dashboards or unified token.");
  const { FusebaseGateBridge } = await import("./gate-bridge.js");
  const bridge = new FusebaseGateBridge({ ...tokens, useEnvironment: false });
  const targets = (["gate", "dashboards"] as const).filter(t => t === "gate" ? bridge.hasGate : bridge.hasDashboards);
  const identities = await Promise.all(targets.map(target => bridge.getIdentity(target)));
  const orgId = tenant.orgId || identities.find(identity => identity.orgId)?.orgId;
  if (!orgId || identities.some(identity => !identity.orgId || identity.orgId !== orgId)) {
    throw new Error("All configured tokens must identify the same FuseBase organization.");
  }
  const host = tenant.host || identities.find(identity => identity.orgDomain)?.orgDomain;
  if (host) assertTenantHost(host);
  return { ...tokens, host, orgId };
}

export async function main(args = process.argv.slice(2)) {
  const flags = parseAuthArgs(args);
  if (flags.help) { console.log(help); return; }
  await loadEnvironment();
  const profile = normalizeProfile(flags.profile ?? process.env.FUSEBASE_PROFILE);
  const autoMode = Boolean(flags.auto);
  const noProxy = Boolean(flags["no-proxy"]);
  const headless = autoMode || Boolean(flags.headless);
  let host = flags.host || process.env.FUSEBASE_HOST || "";
  const tokens = flags["from-env"] ? {
    token: process.env.FUSEBASE_TOKEN,
    gateToken: process.env.FUSEBASE_GATE_TOKEN || process.env.GATE_MCP_TOKEN,
    dashboardsToken: process.env.FUSEBASE_DASHBOARDS_TOKEN || process.env.DASHBOARDS_MCP_TOKEN,
  } : { token: flags.token, gateToken: flags["gate-token"], dashboardsToken: flags["dashboards-token"] };
  if (flags["from-env"] || hasAnyToken(tokens)) {
    const verified = await verifyProfileTokens(tokens, { host, orgId: process.env.FUSEBASE_ORG_ID });
    saveEncryptedToken(verified, profile);
    console.log(`AUTHENTICATED_TOKEN: ${verified.orgId} (${verified.host || "cloud"})`);
    return;
  }

  let autoCredentials: { email: string; password: string } | undefined;
  let proxyForBrowser: { server: string; username: string; password: string } | undefined;
  let relayStop: (() => void) | undefined;

  if (autoMode || !noProxy) {
    const store = loadCredentialStore();

    // Use stored host if not set via CLI/env
    if (!host && store?.host) {
      host = store.host;
    }

    if (autoMode) {
      if (!profile) throw new Error("--auto requires a named --profile.");
      if (!store?.credentials || !Object.hasOwn(store.credentials, profile)) {
        throw new Error(`No credentials configured for profile '${profile}'.`);
      }
      autoCredentials = store.credentials[profile];
    }

    // Start local proxy relay if proxy config exists
    if (!noProxy && store?.proxy) {
      const { startProxyRelay } = await import("./proxy-relay.js");
      const relay = await startProxyRelay(store.proxy);
      relayStop = relay.stop;
      // Give Chromium the local relay and its per-process credentials
      proxyForBrowser = {
        server: `http://127.0.0.1:${relay.port}`,
        username: relay.username,
        password: relay.password,
      };
    }
  }

  try {
    if (!host) throw new Error("Set FUSEBASE_HOST or supply --host with the tenant hostname before web login.");
    await refreshCookies({ host, headless, profile, autoCredentials, proxy: proxyForBrowser });
    console.log(`AUTHENTICATED: ${profile || "default"}`);
  } finally {
    // Always stop the relay
    if (relayStop) relayStop();
  }
}

export async function runAuth() {
  try { await main(); } catch (error) {
    console.error("[auth] " + publicErrorMessage(error));
    process.exitCode = 1;
  }
}

// npm links executables via symlinks on Unix. Resolve the CLI path before comparing it.
if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void runAuth();
