import { afterEach, describe, expect, it, vi } from "vitest";
import { csvMapping } from "../../src/csv-import.js";
import { startServer } from "./helpers/server.js";
import { FusebaseClient } from "../../src/client.js";

const CSV = "Name,Qty\nAlpha,1\n";

function client() {
  return new FusebaseClient({ host: "unit-test.invalid", orgId: "unit-org", cookie: "unit-cookie", autoRefresh: false });
}

afterEach(() => vi.unstubAllGlobals());

describe("FusebaseClient.importCSV (COR-3)", () => {
  it.each([
    ["\uFEFF\"Company, Inc.\",\"Revenue\nFY\",Name\r\nA,1,B", ",", 3],
    ['"Quote""; part";Other\r1;two', ";", 2],
    ["First\tSecond\t\n", "\t", 3],
    ["Name|Notes\n1|two|more", "|", 2],
    ['Name^"More ^ info"', "^", 2],
  ] as const)("maps the first complete logical record in %j", (content, delimiter, width) => {
    expect(csvMapping(content, delimiter)).toHaveLength(width);
  });

  it.each(["", " \nvalue", ",,", '"Unclosed,field', '"Title"broken,field', 'Bad"quote,field', ",".repeat(16384)])(
    "rejects malformed or oversized headers before sending the file", async content => {
      const send = vi.fn();
      vi.stubGlobal("fetch", send);
      await expect(client().importCSV(content, "db", "dash", "view")).rejects.toThrow(/CSV/);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("maps custom columns and resolves a missing parent ID before uploading", async () => {
    const send = vi.fn(async (_url: string, options?: RequestInit) => options?.method === "POST"
      ? Response.json({ success: true }) : Response.json({ data: { global_id: "dash", database_id: "db" } }));
    vi.stubGlobal("fetch", send);
    const session = await startServer(client(), { tier: "all" });
    try {
      const mapping = [{ index: 1, type: "number", edit_type: "number" }];
      const data = { dashboardId: "dash", viewId: "view", csv: CSV, mapping };
      expect((await session.callText("import_csv", { ...data, csvContent: "other" })).isError).toBe(true);
      expect((await session.callText("import_csv", { ...data, mapping: [...mapping, ...mapping] })).isError).toBe(true);
      expect((await session.callText("import_csv", { ...data, mapping: [{ ...mapping[0], index: 2 }] })).isError).toBe(true);
      expect(send).not.toHaveBeenCalled();
      const result = await session.callText("import_csv", data);
      expect(result.isError, result.text).toBe(false);
      expect(send).toHaveBeenCalledTimes(2);
      const body = send.mock.calls[1][1]!.body as FormData;
      expect(body.get("database_id")).toBe("db");
      expect(JSON.parse(String(body.get("mapping")))).toEqual({ columns: mapping });
    } finally { await session.close(); }
  });

  it("stops when the dashboard has no known parent or reports a business error", async () => {
    const send = vi.fn().mockResolvedValueOnce(Response.json({ data: { global_id: "dash" } }))
      .mockResolvedValueOnce(Response.json({ success: false }));
    vi.stubGlobal("fetch", send);
    await expect(client().importCSV(CSV, "", "dash", "view")).rejects.toThrow(/databaseId/);
    await expect(client().importCSV(CSV, "db", "dash", "view")).rejects.toThrow(/declined/);
    expect(send).toHaveBeenCalledTimes(2);
  });

  // COR-3 regression: a 200 on a preliminary GET used to count as success without sending the CSV.
  it("uploads the CSV as multipart form data and sends no GET", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      new Response(init?.method === "POST" ? '{"ok":true}' : '{"status":"ready"}', { status: 200, headers: { "content-type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(client().importCSV(CSV, "db", "dash", "view")).resolves.toEqual({ success: true, data: { ok: true } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    expect(init?.method).toBe("POST");
    const body = init?.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(await (body.get("file") as Blob).text()).toBe(CSV);
    // Shape from the official dashboard-service SDK (importDashboardFromCsv)
    expect(body.get("database_id")).toBe("db");
    expect(JSON.parse(String(body.get("mapping")))).toEqual({
      columns: [
        { index: 0, type: "string", edit_type: "string-single-line" },
        { index: 1, type: "string", edit_type: "string-single-line" },
      ],
    });
    // fetch must set the multipart boundary itself
    expect((init?.headers as Record<string, string>)["content-type"]).toBeUndefined();
  });

  it("surfaces an API error instead of reporting success", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad mapping", { status: 400 })));
    await expect(client().importCSV(CSV, "db", "dash", "view")).rejects.toThrow(/400/);
  });

  // COR-3 regression: .json() then .text() on the same body threw "Body is unusable".
  it("handles a non-JSON 200 response body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("import queued", { status: 200 })));
    await expect(client().importCSV(CSV, "db", "dash", "view")).resolves.toMatchObject({ success: true, data: "import queued" });
  });

  // COR-8: an HTML page (e.g. a login page after the session expired) is not API data.
  it("reports an HTML page as an error instead of data", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<!DOCTYPE html><html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } })));
    await expect(client().importCSV(CSV, "db", "dash", "view")).rejects.toThrow(/HTML page instead of data/);
  });
});
