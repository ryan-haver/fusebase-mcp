import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { sessionHealth } from "../../src/session-health.js";

const mock = vi.hoisted(() => ({
  refresh: vi.fn(),
  load: vi.fn(),
  fresh: vi.fn(),
  save: vi.fn(),
}));
vi.mock("../../src/auth.js", () => ({ refreshCookies: mock.refresh }));
vi.mock("../../src/crypto.js", async (load) => ({
  ...(await load<typeof import("../../src/crypto.js")>()),
  isEncryptedCookieFresh: mock.fresh,
  loadEncryptedCookie: mock.load,
  saveEncryptedCookie: mock.save,
}));

function client(host = "refresh.invalid") {
  return new FusebaseClient({ host, orgId: "org", cookie: "initial", profile: "qa", autoRefresh: true });
}

beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Unexpected network request");
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const stub of Object.values(mock)) stub.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("web session refresh", () => {
  it("reports an aging web-only session while treating an invalid timestamp as unknown", async () => {
    const c = client();
    vi.spyOn(c, "listWebWorkspaces").mockResolvedValue([]);
    const now = Date.now();
    for (const [savedAt, status, ageHours] of [
      [new Date(now - 105 * 3600000).toISOString(), "WARNING", 105],
      [new Date(now + 2 * 3600000).toISOString(), "HEALTHY", 0],
      ["unknown", "HEALTHY", null],
    ] as const) {
      mock.load.mockReturnValueOnce({ savedAt, meta: { cookieCount: 2 } });
      const result = (await sessionHealth(c, "qa")).structuredContent;
      expect(result).toMatchObject({ authMode: "SESSION_COOKIE", status, ageHours, cookiesStored: 2 });
      if (status === "WARNING") expect(result?.recommendation).toMatch(/over 100 hours/);
    }
    expect(mock.refresh).not.toHaveBeenCalled();
  });

  it("returns the original 401 without repeating a request when refresh fails", async () => {
    const c = client("refused.invalid");
    const fetch = vi.fn().mockResolvedValueOnce(new Response("denied", { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    mock.refresh.mockResolvedValueOnce("");
    await expect(c.updateTask("w", "t", { title: "local" })).rejects.toThrow(/401/);
    expect(fetch).toHaveBeenCalledOnce();
    expect(mock.refresh).toHaveBeenCalledOnce();
    expect(c.getCookie()).toBe("initial");
  });

  it("keeps metadata owned by the sign-in process and drops previously cached project state", async () => {
    const c = client();
    c["automationAuth"] = { token: "synthetic", projectId: "previous" };
    mock.refresh.mockResolvedValue("replacement");
    await expect(c.refreshAuth(true)).resolves.toBe(true);
    expect(c.getCookie()).toBe("replacement");
    expect(c["automationAuth"]).toBeUndefined();
    expect(mock.refresh).toHaveBeenCalledWith({ host: c.host, profile: "qa", headless: true });
    expect(mock.load).not.toHaveBeenCalled();
    expect(mock.save).not.toHaveBeenCalled();
    mock.refresh.mockResolvedValue("interactive");
    await expect(c.refreshAuthInteractive()).resolves.toBe(true);
    expect(mock.refresh).toHaveBeenLastCalledWith({ host: c.host, profile: "qa", headless: false });
    expect(c.getCookie()).toBe("interactive");
    expect(mock.save).not.toHaveBeenCalled();
  });

  it("reuses only matching tenant metadata and never applies an empty refresh", async () => {
    const c = client();
    mock.fresh.mockReturnValue(true);
    mock.load.mockReturnValueOnce({ cookie: "current", meta: { host: "REFRESH.invalid." } });
    await expect(c.refreshAuth()).resolves.toBe(true);
    expect(c.getCookie()).toBe("current");
    expect(mock.refresh).not.toHaveBeenCalled();
    for (const store of [null, { cookie: "unverified" }, { cookie: "other", meta: { host: "other.invalid" } }]) {
      mock.load.mockReturnValueOnce(store);
      mock.refresh.mockResolvedValueOnce("");
      await expect(c.refreshAuth()).resolves.toBe(false);
      expect(c.getCookie()).toBe("current");
    }
    mock.fresh.mockReturnValue(false);
    mock.refresh.mockRejectedValueOnce(new Error("Headless failure"));
    await expect(c.refreshAuth()).resolves.toBe(false);
    mock.refresh.mockRejectedValueOnce(new Error("Interactive failure")).mockResolvedValueOnce("");
    await expect(c.refreshAuthInteractive()).resolves.toBe(false);
    await expect(c.refreshAuthInteractive()).resolves.toBe(false);
    expect(c.getCookie()).toBe("current");
  });

  it("does not reuse the rejected value and will not reissue another profile's request", async () => {
    const c = client("refresh-one.invalid");
    const matching = client(c.host);
    const different = client(c.host);
    mock.fresh.mockReturnValue(true);
    mock.load
      .mockReturnValueOnce({ cookie: "initial", meta: { host: c.host } })
      .mockReturnValueOnce({ cookie: "replacement", meta: { host: c.host } })
      .mockReturnValueOnce({ cookie: "unrelated", meta: { host: "other.invalid" } });
    let finish!: (value: string) => void;
    const refresh = new Promise<string>((resolve) => {
      finish = resolve;
    });
    mock.refresh.mockReturnValue(refresh);
    const start = c["refreshAuthShared"]();
    const joins = [matching["refreshAuthShared"](), different["refreshAuthShared"]()];
    finish("replacement");
    expect(await Promise.all([start, ...joins])).toEqual([true, true, false]);
    expect(mock.refresh).toHaveBeenCalledOnce();
    expect(mock.fresh).toHaveBeenCalledOnce();
    expect(matching.getCookie()).toBe("replacement");
    expect(different.getCookie()).toBe("initial");
  });

  it("uses an already renewed value after a late 401 and rejects the same cached session", async () => {
    const c = client("late.invalid");
    mock.fresh.mockReturnValue(true);
    mock.load.mockReturnValue({ cookie: "current", meta: { host: c.host } });
    await expect(c["refreshAuthShared"]("initial")).resolves.toBe(true);
    expect(c.getCookie()).toBe("current");
    await expect(c["refreshAuthShared"]("initial")).resolves.toBe(true);
    expect(mock.load).toHaveBeenCalledOnce();
    expect(mock.refresh).not.toHaveBeenCalled();
    mock.refresh.mockResolvedValueOnce("current");
    await expect(c["refreshAuthShared"]("current")).resolves.toBe(false);
    expect(mock.refresh).toHaveBeenCalledOnce();
  });

  it("does not reauthenticate or repeat a write after a permission denial", async () => {
    const c = client("permission.invalid");
    const fetch = vi.fn().mockResolvedValueOnce(new Response("permission denied", { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    await expect(c.updateTask("w", "t", { title: "local" })).rejects.toThrow(/403/);
    expect(fetch).toHaveBeenCalledOnce();
    expect(mock.refresh).not.toHaveBeenCalled();
    expect(mock.load).not.toHaveBeenCalled();
  });

  it("checks the exact saved session and never retries with an expired one after a shared refresh", async () => {
    const owner = client("match.invalid");
    const waiter = client("MATCH.invalid.");
    const expired = { cookie: "expired", meta: { host: "match.invalid" } };
    mock.load.mockReturnValueOnce(null).mockReturnValueOnce(expired);
    mock.fresh.mockReturnValue(false);
    let finish!: (cookie: string) => void;
    mock.refresh.mockReturnValue(
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
    );
    const a = owner["refreshAuthShared"]();
    const b = waiter["refreshAuthShared"]();
    finish("new");
    await expect(Promise.all([a, b])).resolves.toEqual([true, false]);
    expect(mock.refresh).toHaveBeenCalledOnce();
    expect(mock.fresh).toHaveBeenCalledWith("qa", expired);
    expect(waiter.getCookie()).toBe("initial");
  });

  it("preserves sign-in and redirect errors even if a discarded response cannot be cancelled", async () => {
    const c = client("cancel.invalid");
    const cancel = vi.fn().mockRejectedValue(new Error("body closed"));
    const denied = { ok: false, status: 401, body: { cancel } };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(denied)
      .mockResolvedValueOnce(denied)
      .mockResolvedValueOnce(Response.json({ token: "new", projectId: "p" }))
      .mockResolvedValueOnce(Response.json({ ready: true }))
      .mockResolvedValueOnce(denied)
      .mockResolvedValueOnce({ status: 200, redirected: true, url: "https://cancel.invalid/login", body: { cancel } });
    vi.stubGlobal("fetch", fetch);
    await expect(c.ensureAutomationAuth()).rejects.toThrow(/HTTP 401/);
    c["automationAuth"] = { token: "old", projectId: "p" };
    await expect(c.getAutomationFlags()).resolves.toEqual({ ready: true });
    mock.refresh.mockResolvedValueOnce("replacement");
    await expect(c.getTaskCount("w")).rejects.toThrow(/redirected to the login/);
    expect(cancel).toHaveBeenCalledTimes(4);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("keeps a failed response bounded when stream cancellation also fails", async () => {
    const c = client("body.invalid");
    const cancel = vi.fn().mockRejectedValue(new Error("body closed"));
    const headers = new Headers({ "content-length": "1000000" });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Unavailable", headers, body: { cancel } });
    vi.stubGlobal("fetch", fetch);
    await expect(c.getTaskCount("w")).rejects.toThrow(/Response details unavailable/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("refreshes once on a login redirect and waits for the replacement before retrying", async () => {
    const c = client("redirect.invalid");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 200, redirected: true, url: "https://redirect.invalid/login", body: null })
      .mockResolvedValueOnce(Response.json({ count: 3 }));
    vi.stubGlobal("fetch", fetch);
    mock.refresh.mockResolvedValue("replacement");
    expect(await c.getTaskCount("w")).toEqual({ count: 3 });
    expect(fetch.mock.calls.map(([, options]) => options.headers.cookie)).toEqual(["initial", "replacement"]);
    expect(mock.refresh).toHaveBeenCalledOnce();
  });
});
