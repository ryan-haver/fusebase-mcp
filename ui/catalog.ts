import { App } from "@modelcontextprotocol/ext-apps";
import { element, label, record, theme } from "./common.js";
import type { ToolCatalog } from "../src/tool-catalog.js";

type Listing = ReturnType<ToolCatalog["search"]>;
type Tool = Listing["results"][number];
type Query = { query?: string; name?: string; connection?: string; readOnly?: boolean; limit?: number; offset?: number };

const app = new App({ name: "FuseBase tool explorer", version: "1.0.0" });
const filters = element("#filters");
const query = element<HTMLInputElement>("#query");
const route = element<HTMLSelectElement>("#route");
const effect = element<HTMLSelectElement>("#effect");
const notice = element("#notice");
const tools = element("#tools");
const count = element("#count");
const back = element<HTMLButtonElement>("#back");
const next = element<HTMLButtonElement>("#next");
const pages = element(".pages");
const tier = element("#tier");
let parameters: Query = {};
let generation = 0;
let nextOffset: number | null = null;
let interactive = false;


function listing(value: unknown): value is Listing {
  return record(value) && typeof value.tier === "string" && Number.isSafeInteger(value.total) &&
    (value.nextOffset === null || Number.isSafeInteger(value.nextOffset)) &&
    Array.isArray(value.results) && value.results.length <= 25 && value.results.every(item =>
      record(item) && typeof item.name === "string" && typeof item.description === "string" &&
      typeof item.readOnly === "boolean" && typeof item.active === "boolean" &&
      Array.isArray(item.connections) && Array.isArray(item.required));
}


function tell(message = "") {
  notice.hidden = !message;
  notice.textContent = message;
}

function schemas(detail: HTMLElement, item: Tool) {
  const properties = item.inputSchema?.properties;
  if (record(properties)) {
    const entries = Object.entries(properties);
    if (entries.length) detail.append(label("h2", "Parameters"));
    for (const [name, data] of entries.sort(([a], [b]) => Number(item.required.includes(b)) - Number(item.required.includes(a)))) {
      if (!record(data)) continue;
      const row = label("div", "", "parameter");
      const value = Array.isArray(data.enum) ? data.enum.join(" / ") : data.type;
      const fallback = data.default === undefined ? "" : " · default " + JSON.stringify(data.default);
      const required = item.required.includes(name) ? " · required" : "";
      row.append(label("b", name), label("span", " · " + (value ?? "value") + required + fallback));
      if (typeof data.description === "string") row.append(label("small", data.description));
      detail.append(row);
    }
  }
  for (const [heading, schema] of [["Input schema", item.inputSchema], ["Output schema", item.outputSchema]] as const) {
    if (!schema) continue;
    const section = label("details", "", "schema");
    section.append(label("summary", heading), label("pre", JSON.stringify(schema, null, 2)));
    detail.append(section);
  }
}

async function search(args: Query) {
  const result = await app.callServerTool({ name: "search_tools", arguments: args });
  if (result.isError || !listing(result.structuredContent)) throw new Error("Unavailable catalog");
  return result.structuredContent;
}

function row(item: Tool) {
  const container = document.createElement("details");
  const summary = document.createElement("summary");
  const text = label("div", "", "text");
  const routes = item.connections.join(", ") || "No connection listed";
  text.append(label("strong", item.name), label("small", [item.active ? "Active" : "Inactive", item.tier, routes].join(" · ")));
  const action = item.readOnly ? "Read only" : item.destructive ? "Can change data" : "Can write";
  summary.append(text, label("span", action, "pill " + (item.readOnly ? "read" : "write")));
  const detail = label("div", "", "detail");
  const description = label("p", item.description);
  detail.append(description, label("small", item.required.length ? "Required inputs · " + item.required.join(", ") : "No required inputs"));
  if (!item.active) detail.append(label("small", "This tool is outside the current tier."));
  if (item.inputSchema) {
    schemas(detail, item);
    container.open = true;
  } else if (interactive) {
    const button = document.createElement("button");
    button.textContent = "View schema";
    button.onclick = async () => {
      button.disabled = true;
      button.textContent = "Loading schema…";
      try {
        const result = (await search({ name: item.name })).results[0];
        if (!result?.inputSchema || result.name !== item.name) throw new Error("Tool unavailable");
        description.textContent = result.description;
        schemas(detail, result);
        button.remove();
      } catch {
        button.textContent = "Retry schema lookup";
        button.disabled = false;
      }
    };
    detail.append(button);
  }
  container.append(summary, detail);
  return container;
}

function render(list: Listing, params: Query) {
  parameters = params;
  const offset = params.offset ?? 0;
  const visible = list.results.length;
  const active = list.results.filter(tool => tool.active).length;
  tier.hidden = false;
  tier.textContent = list.tier === "all" ? "All tools" : list.tier === "focused" ? "Focused tier" : "Core tier";
  count.textContent = visible ? `${offset + 1}–${offset + visible} of ${list.total} tools` : "No matching tools";
  element("#active").textContent = visible ? `${active} active on this page` : "";
  nextOffset = list.nextOffset;
  pages.hidden = !interactive || (!offset && nextOffset === null);
  back.disabled = !offset;
  next.disabled = nextOffset === null;
  tools.replaceChildren(...list.results.map(row));
  tools.scrollTop = 0;
  tell(visible ? "" : "Try a shorter phrase or clear a connection filter.");
}

async function load(params: Query) {
  const current = ++generation;
  tools.setAttribute("aria-busy", "true");
  tell("Searching the permitted catalog…");
  try {
    const result = await search(params);
    if (current === generation) render(result, params);
  } catch {
    if (current === generation) tell("Search failed. Check the connection and try again.");
  } finally {
    if (current === generation) tools.removeAttribute("aria-busy");
  }
}

function submit() {
  const phrase = query.value.trim();
  void load({
    ...(phrase && { query: phrase }), ...(route.value && { connection: route.value }),
    ...(effect.value && { readOnly: effect.value === "true" }), limit: 8, offset: 0,
  });
}
element("#find").onclick = submit;
query.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) submit(); };
route.onchange = effect.onchange = submit;
back.onclick = () => void load({ ...parameters, offset: Math.max(0, (parameters.offset ?? 0) - (parameters.limit ?? 8)) });
next.onclick = () => { if (nextOffset !== null) void load({ ...parameters, offset: nextOffset }); };

function configure() {
  interactive = Boolean(app.getHostCapabilities()?.serverTools);
  filters.hidden = !interactive;
  theme(app.getHostContext()?.theme);
}
app.onhostcontextchanged = context => theme(context.theme);
app.ontoolinput = input => {
  const args = input.arguments ?? {};
  query.value = String(args.query ?? args.name ?? "");
  route.value = String(args.connection ?? "");
  effect.value = String(args.readOnly ?? "");
  parameters = {
    ...(query.value && { query: query.value }), ...(route.value && { connection: route.value }),
    ...(effect.value && { readOnly: effect.value === "true" }),
    offset: typeof args.offset === "number" ? args.offset : 0, limit: typeof args.limit === "number" ? args.limit : 8,
  };
};
app.ontoolresult = result => {
  ++generation;
  tools.removeAttribute("aria-busy");
  configure();
  if (!result.isError && listing(result.structuredContent)) render(result.structuredContent, parameters);
  else {
    tools.replaceChildren();
    pages.hidden = true;
    count.textContent = "Search unavailable";
    element("#active").textContent = "";
    tell("Try a different tool name or check the active catalog.");
  }
};
app.ontoolcancelled = () => { ++generation; count.textContent = "Search cancelled"; tell(); };
app.onteardown = async () => { ++generation; return {}; };
theme();
void app.connect().then(configure).catch(() => {
  count.textContent = "Unable to connect";
  tell("Use the text result from search_tools to inspect the catalog.");
});
