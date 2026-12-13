/** Exercise 2026-07-28 directly so automatic SDK retries cannot hide wire behavior. */
export function modernHttp(base: string, capabilities: Record<string, unknown> = {}) {
  let sequence = 0;
  const raw = async (method: string, params: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const revision = "2026-07-28";
    const _meta = {
      "io.modelcontextprotocol/clientInfo": { name: "unit-test", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": capabilities,
      "io.modelcontextprotocol/protocolVersion": revision,
    };
    const name = params.name ?? params.uri ?? params.taskId;
    const response = await fetch(base + "/mcp", {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": revision, "Mcp-Method": method,
        ...(typeof name === "string" && { "Mcp-Name": name }), ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params: { ...params, _meta } }),
    });
    if (response.headers.has("mcp-session-id")) throw new Error("Unexpected session");
    return response;
  };
  return Object.assign(async (...args: Parameters<typeof raw>) => {
    return await (await raw(...args)).json() as {
      id: number;
      result: Record<string, unknown> & { requestState?: string };
      error?: { code: number; message: string };
    };
  }, { raw });
}
