/**
 * Credential store keys (SEC-10): random v2 key (key file or FUSEBASE_SECRET_KEY), legacy v1
 * files still readable (including drive-letter case variants) and migrated on first read.
 *
 * Every test points FUSEBASE_DATA_DIR at a temp directory; the real data/ is never touched.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decryptData,
  encryptData,
  getEncryptionKey,
  isEncryptedCookieFresh,
  legacyProjectPaths,
  listConfiguredProfiles,
  loadCredentialStore,
  loadEncryptedCookie,
  loadEncryptedToken,
  resetKeyCache,
  saveEncryptedCookie,
  saveCredentials,
  saveEncryptedToken,
} from "../../src/crypto.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Encrypt the way the pre-SEC-10 code did (PBKDF2 of hostname|username|project path). */
function legacyEncrypt(plaintext: string, projectPath = PROJECT_ROOT): string {
  const key = crypto.pbkdf2Sync(
    [os.hostname(), os.userInfo().username, projectPath].join("|"),
    "fusebase-mcp-v1", 100_000, 32, "sha256",
  );
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64");
}

let dir: string;
const saved = { dataDir: process.env.FUSEBASE_DATA_DIR, secret: process.env.FUSEBASE_SECRET_KEY };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fusebase-crypto-"));
  process.env.FUSEBASE_DATA_DIR = dir;
  delete process.env.FUSEBASE_SECRET_KEY;
  resetKeyCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  if (saved.dataDir === undefined) delete process.env.FUSEBASE_DATA_DIR;
  else process.env.FUSEBASE_DATA_DIR = saved.dataDir;
  if (saved.secret === undefined) delete process.env.FUSEBASE_SECRET_KEY;
  else process.env.FUSEBASE_SECRET_KEY = saved.secret;
  resetKeyCache();
});

describe("stored profile summaries", () => {
  it("uses profile-specific cookie metadata and warns once for each old profile", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console,"error").mockImplementation(()=>{});
    process.env.FUSEBASE_SECRET_KEY = "test-only-passphrase";
    expect(getEncryptionKey()).toEqual(crypto.createHash("sha256").update("test-only-passphrase").digest());
    const host = "qa.invalid";
    const meta = {host, cookieCount:1, cookies:[{name:"test",domain:host,expires:(Date.now()+86400000)/1000}]};
    expect(isEncryptedCookieFresh()).toBe(false);
    saveEncryptedCookie("no-metadata");
    expect(isEncryptedCookieFresh()).toBe(false);
    saveEncryptedCookie("a",meta);
    saveEncryptedCookie("b",meta,"qa");
    expect(isEncryptedCookieFresh()).toBe(true);
    const snapshot = loadEncryptedCookie()!;
    expect(isEncryptedCookieFresh(undefined, { ...snapshot, meta: { ...meta, cookies: [] } })).toBe(false);
    for (const expires of [Number.NaN, Date.now() / 1000]) {
      const cookies = [{ name: "test", domain: host, expires }];
      expect(isEncryptedCookieFresh(undefined, { ...snapshot, meta: { ...meta, cookies } })).toBe(false);
    }
    vi.advanceTimersByTime(25*3600000);
    warn.mockClear();
    for (const name of [undefined,"qa","qa",undefined]) expect(isEncryptedCookieFresh(name)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain("25h old");
    expect(warn.mock.calls[1][0]).toContain("--profile=qa");
  });

  it("keeps optional account settings and returns no data for a damaged store", () => {
    process.env.FUSEBASE_SECRET_KEY = Buffer.alloc(32, 3).toString("base64");
    expect(getEncryptionKey()).toEqual(Buffer.alloc(32, 3));
    const warn = vi.spyOn(console,"error").mockImplementation(()=>{});
    expect(loadCredentialStore()).toBeNull();
    expect(loadEncryptedToken()).toBeNull();
    const creds = {qa:{email:"qa@example.invalid",password:"synthetic"}};
    const proxy = {server:"https://proxy.invalid",username:"qa",password:"synthetic"};
    saveCredentials(creds,proxy,"qa.invalid");
    expect(loadCredentialStore()).toEqual({credentials:creds,proxy,host:"qa.invalid"});
    saveCredentials({});
    expect(loadCredentialStore()).toEqual({credentials:{},proxy:undefined,host:undefined});
    for (const name of ["credentials","token"]) fs.writeFileSync(path.join(dir,name+".enc"), "v2:bad");
    expect(loadCredentialStore()).toBeNull();
    expect(loadEncryptedToken()).toBeNull();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("synthetic");
  });

  it("includes token-only profiles without opening their stores", () => {
    fs.writeFileSync(path.join(dir, "token.enc"), "unopened-fixture");
    fs.writeFileSync(path.join(dir, "token_demo.enc"), "unopened-fixture");
    fs.writeFileSync(path.join(dir, "token_bad.name.enc"), "");
    fs.writeFileSync(path.join(dir, "token_default.enc"), "");
    fs.mkdirSync(path.join(dir, "cookie_fake.enc"));
    expect(listConfiguredProfiles()).toEqual([
      { profile: "default", filename: "token.enc", cookieStore: false, tokenStore: true },
      { profile: "demo", filename: "token_demo.enc", cookieStore: false, tokenStore: true },
    ]);
    expect(fs.existsSync(path.join(dir, ".key"))).toBe(false);
  });

  it("deduplicates hybrid profiles and keeps web session metadata", () => {
    saveEncryptedToken({ dashboardsToken: "synthetic-test-token" }, "team");
    saveEncryptedCookie("synthetic-test-cookie", { host: "team.invalid", cookieCount: 3, cookies: [] }, "team");
    const summaries = listConfiguredProfiles();
    expect(summaries).toMatchObject([{
      profile: "team", filename: "cookie_team.enc", cookieStore: true, tokenStore: true, cookieCount: 3, ageHours: 0,
    }]);
    expect(JSON.stringify(summaries)).not.toContain("synthetic-test");
  });
});

describe("v2 key (SEC-10)", () => {
  it("rejects malformed keys and stops when it cannot check a previous encrypted file", () => {
    const key = path.join(dir, ".key");
    const encoded = Buffer.alloc(32, 17).toString("base64");
    for (const broken of ["bad", encoded + "!", encoded + "=", "!" + encoded]) {
      fs.writeFileSync(key, broken);
      expect(() => getEncryptionKey()).toThrow(/expected 32 bytes/);
      expect(fs.readFileSync(key, "utf8")).toBe(broken);
    }
    const other=path.join(dir,"isolated");
    process.env.FUSEBASE_DATA_DIR=other;
    expect(listConfiguredProfiles()).toEqual([]);
    fs.mkdirSync(path.join(other,"cookie.enc"),{recursive:true});
    expect(()=>getEncryptionKey()).toThrow(/Unable to check/);
    expect(fs.existsSync(path.join(other,".key"))).toBe(false);
  });
  it("accepts a valid unpadded key without rewriting the file", () => {
    const raw = Buffer.alloc(32, 19);
    const key = path.join(dir, ".key");
    const unpadded = raw.toString("base64").replace(/=$/, "");
    fs.writeFileSync(key, unpadded + "\n");
    expect(getEncryptionKey()).toEqual(raw);
    expect(fs.readFileSync(key, "utf8")).toBe(unpadded + "\n");
  });
  it("creates a random key file once and reuses it", () => {
    const key = getEncryptionKey();
    expect(key).toHaveLength(32);
    const keyFile = path.join(dir, ".key");
    expect(Buffer.from(fs.readFileSync(keyFile, "utf-8"), "base64").equals(key)).toBe(true);

    resetKeyCache(); // a new process reads the same file
    expect(getEncryptionKey().equals(key)).toBe(true);
  });

  it("writes v2 blobs that round-trip and fail under a different key", () => {
    const blob = encryptData("secret value");
    expect(blob.startsWith("v2:")).toBe(true);
    expect(decryptData(blob)).toBe("secret value");

    process.env.FUSEBASE_SECRET_KEY = "a".repeat(64);
    resetKeyCache();
    expect(() => decryptData(blob)).toThrow();
  });

  it("uses FUSEBASE_SECRET_KEY without creating a key file", () => {
    process.env.FUSEBASE_SECRET_KEY = crypto.randomBytes(32).toString("base64");
    resetKeyCache();
    expect(decryptData(encryptData("x"))).toBe("x");
    expect(fs.existsSync(path.join(dir, ".key"))).toBe(false);
  });

  it("refuses to create a new key when files encrypted with the old one exist", () => {
    saveEncryptedCookie("sid=1");
    fs.rmSync(path.join(dir, ".key")); // e.g. the key moved to 1Password but didn't resolve
    resetKeyCache();
    expect(() => getEncryptionKey()).toThrow(/No encryption key.*cookie\.enc/);
    expect(fs.existsSync(path.join(dir, ".key"))).toBe(false);
    expect(loadEncryptedCookie()).toBeNull();
    expect(() => saveEncryptedCookie("sid=2")).toThrow(/No encryption key/);
  });

  it("detects tampering", () => {
    const blob = Buffer.from(encryptData("secret value").slice(3), "base64");
    blob[blob.length - 1] ^= 0xff;
    expect(() => decryptData("v2:" + blob.toString("base64"))).toThrow();
  });

  it("stores cookies, tokens and credentials as v2 files", () => {
    saveEncryptedCookie("sid=1", undefined, "agent1");
    saveEncryptedToken({ gateToken: "g" }, "agent1");
    expect(loadEncryptedCookie("agent1")?.cookie).toBe("sid=1");
    expect(loadEncryptedToken("agent1")?.gateToken).toBe("g");
    for (const f of ["cookie_agent1.enc", "token_agent1.enc"]) {
      expect(fs.readFileSync(path.join(dir, f), "utf-8").startsWith("v2:")).toBe(true);
    }
    // No temp files left behind by the atomic write.
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("legacy v1 files (SEC-10)", () => {
  it("preserves the original legacy store if its migration is blocked", () => {
    const log=vi.spyOn(console,"error").mockImplementation(()=>{});
    const file=path.join(dir,"credentials.enc");
    const before=legacyEncrypt(JSON.stringify({credentials:{}}));
    fs.writeFileSync(file,before);
    fs.writeFileSync(path.join(dir,".key"),"short");
    expect(loadCredentialStore()?.credentials).toEqual({});
    expect(log).toHaveBeenCalledWith(expect.stringContaining("could not migrate"));
    expect(fs.readFileSync(file,"utf8")).toBe(before);
  });
  it("reads a legacy cookie, backs it up once and re-encrypts it with the v2 key", () => {
    const file = path.join(dir, "cookie.enc");
    const legacy = legacyEncrypt(JSON.stringify({ cookie: "sid=old", meta: null, savedAt: new Date().toISOString() }));
    fs.writeFileSync(file, legacy);

    expect(loadEncryptedCookie()?.cookie).toBe("sid=old");
    expect(fs.readFileSync(`${file}.legacy-bak`, "utf-8")).toBe(legacy);
    expect(fs.readFileSync(file, "utf-8").startsWith("v2:")).toBe(true);

    // Second read uses the v2 file; the backup is kept as-is.
    expect(loadEncryptedCookie()?.cookie).toBe("sid=old");
    expect(fs.readFileSync(`${file}.legacy-bak`, "utf-8")).toBe(legacy);
  });

  it("varies only the drive letter and checks the original path first on every platform", () => {
    for (const original of ["/opt/Project", "\\\\server\\Share", "Project"]) {
      expect(legacyProjectPaths(original)).toEqual([original]);
    }
    expect(legacyProjectPaths("D:\\Project")).toEqual(["D:\\Project", "d:\\Project"]);
    expect(legacyProjectPaths("d:/Project")).toEqual(["d:/Project", "D:/Project"]);
  });

  it.runIf(/^[a-z]:/i.test(PROJECT_ROOT))("reads files encrypted under the other drive-letter case", () => {
    const flipped = (PROJECT_ROOT[0] === PROJECT_ROOT[0].toUpperCase()
      ? PROJECT_ROOT[0].toLowerCase()
      : PROJECT_ROOT[0].toUpperCase()) + PROJECT_ROOT.slice(1);
    fs.writeFileSync(path.join(dir, "token.enc"), legacyEncrypt(JSON.stringify({ gateToken: "g1" }), flipped));
    expect(loadEncryptedToken()?.gateToken).toBe("g1");
  });

  it("retains the original backup if an interrupted migration has to run again", () => {
    const file = path.join(dir, "token.enc");
    fs.writeFileSync(file, legacyEncrypt(JSON.stringify({ dashboardsToken: "second" })));
    fs.writeFileSync(file + ".legacy-bak", "original-fixture");
    expect(loadEncryptedToken()).toMatchObject({ dashboardsToken: "second", gateToken: undefined });
    expect(fs.readFileSync(file + ".legacy-bak", "utf8")).toBe("original-fixture");
    expect(fs.readFileSync(file, "utf8")).toMatch(/^v2:/);
  });

  it("migrates the credential store", () => {
    fs.writeFileSync(path.join(dir, "credentials.enc"), legacyEncrypt(JSON.stringify({ credentials: { a: { email: "e" } } })));
    expect(loadCredentialStore()?.credentials).toEqual({ a: { email: "e" } });
    expect(fs.readFileSync(path.join(dir, "credentials.enc"), "utf-8").startsWith("v2:")).toBe(true);
  });

  it("keeps the profile list usable when one stored cookie is unreadable", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fs.writeFileSync(path.join(dir, "cookie_team.enc"), "v2:unreadable");
    fs.writeFileSync(path.join(dir, "token_alpha.enc"), "unopened-fixture");
    expect(listConfiguredProfiles()).toMatchObject([
      { profile: "alpha", tokenStore: true, cookieStore: false },
      { profile: "team", cookieStore: true, tokenStore: false },
    ]);
    expect(listConfiguredProfiles()[1]).not.toHaveProperty("ageHours");
  });

  it("returns null for a file no key can decrypt", () => {
    fs.writeFileSync(path.join(dir, "cookie.enc"), legacyEncrypt("{}", "/somewhere/else"));
    expect(loadEncryptedCookie()).toBeNull();
    expect(fs.existsSync(path.join(dir, "cookie.enc.legacy-bak"))).toBe(false);
  });
});
