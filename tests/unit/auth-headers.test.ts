/**
 * COR-5: automation endpoints authenticate with their own JWT. When a Gate/Dashboards token
 * is also configured, the generic `authorization` header must not be sent alongside it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";

afterEach(() => vi.unstubAllGlobals());

function capture() {
  const sent: Array<{ url: string; headers: Headers }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), headers: new Headers(init?.headers as HeadersInit) });
    const body = String(url).includes("fusebase-auth") ? { token: "automation-jwt", projectId: "proj" } : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }));
  return sent;
}

describe("automation auth headers (COR-5)", () => {
  const web = () => new FusebaseClient({ host: "flows.invalid", orgId: "o", cookie: "eversessionid=session", autoRefresh: false });
  it("requires web login before requesting a flow", async () => {
    const sent = capture();
    const noSession = new FusebaseClient({ host: "test.invalid", orgId: "o", gateToken: "token" });
    await expect(noSession.createAutomationFlow("Example")).rejects.toThrow(/web session/);
    expect(sent).toHaveLength(0);
  });

  it.each([
    [new Response("upstream failure", { status: 503 }), /HTTP 503.*Retry later/],
    [new Response("rate limit", { status: 429 }), /HTTP 429.*Retry later/],
    [new Response("access denied", { status: 403 }), /HTTP 403.*permissions/],
    [new Response("not JSON"), /invalid JSON/],
    [Response.json({ token: "only" }), /project ID/],
    [Response.json({ projectId: "only" }), /token/],
    [Response.json({ token: "t", projectId: "  " }), /project ID/],
  ] as const)("stops after a failed or incomplete bootstrap", async (response, message) => {
    const send = vi.fn().mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", send);
    await expect(web().createAutomationFlow("Example")).rejects.toThrow(message);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain("authentication/fusebase-auth");
  });

  it("refreshes an expired automation token once and uses the same project", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ token: "old", projectId: "p" }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: "new", projectId: "p" }))
      .mockResolvedValueOnce(Response.json({ id: "flow" }));
    vi.stubGlobal("fetch", send);
    await expect(web().createAutomationFlow("Example")).resolves.toEqual({ id: "flow" });
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[1][1].body).toBe(send.mock.calls[3][1].body);
    expect(new Headers(send.mock.calls[3][1].headers).get("authorization")).toBe("Bearer new");
  });

  it("does not replay a rejected write with a changed project", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce(Response.json({ token: "old", projectId: "old" }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: "new", projectId: "other" }));
    vi.stubGlobal("fetch", send);
    await expect(web().createAutomationFlow("Example")).rejects.toThrow(/project changed/);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("sends only the automation JWT to automation endpoints when a Gate token is configured", async () => {
    const sent = capture();
    const c = new FusebaseClient({ host: "unit-test.invalid", orgId: "o", cookie: "eversessionid=s", gateToken: "gate-token", autoRefresh: false });
    await c.listAutomationPieces();
    const call = sent.find((s) => s.url.includes("/automation/api/v1/pieces"))!;
    expect(call.headers.get("authorization")).toBe("Bearer automation-jwt");
  });

  it("keeps the same dedicated Gate credential when a unified fallback is present", async () => {
    const sent = capture();
    const client = new FusebaseClient({ host: "unit-test.invalid", orgId: "o", cookie: "fixture", gateToken: "specific", token: "fallback" });
    await client.listWorkspaces().catch(() => {});
    expect(sent[0].headers.get("authorization")).toBe("Bearer specific");
  });

  it("still sends the Gate token to non-automation endpoints", async () => {
    const sent = capture();
    const c = new FusebaseClient({ host: "unit-test.invalid", orgId: "o", cookie: "eversessionid=s", gateToken: "gate-token", autoRefresh: false });
    await c.listWorkspaces().catch(() => {});
    expect(sent[0].headers.get("authorization")).toBe("Bearer gate-token");
  });
});
