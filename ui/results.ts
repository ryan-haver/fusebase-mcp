import { App } from "@modelcontextprotocol/ext-apps";
import { element, label, record, theme } from "./common.js";

type Fields = Record<string, unknown>;
type Entry = { data: Fields; title: string; description: string; terms: string };
type Column = { key: string; title: string };
type ResultView = { title: string; entries: Entry[]; columns?: Column[]; total: unknown; continuation: string };

const app = new App({ name: "FuseBase results", version: "1.0.0" });
const view = element("#view");
const query = element<HTMLInputElement>("#query");
const order = element<HTMLSelectElement>("#order");
const back = element<HTMLButtonElement>("#back");
const next = element<HTMLButtonElement>("#next");
const detail = element("section");
const count = element("#count");
const pageSize = 8;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
let result: ResultView | undefined;
let offset = 0;
let selected: HTMLButtonElement | undefined;

function str(value: unknown) {
  return typeof value === "string" ? value : "";
}

function entry(data: Fields, title: string, description: string): Entry {
  return { data, title, description, terms: (title + " " + JSON.stringify(data)).toLowerCase() };
}

function parse(value: unknown): ResultView | undefined {
  if (!record(value)) return;
  const continuation = Number.isSafeInteger(value.nextOffset) ? "Next request · offset " + value.nextOffset
    : Number.isSafeInteger(value.nextPage) ? "Next request · page " + value.nextPage
    : value.limitReached === true ? "Result limit reached. Narrow the search." : "";
  const common = { continuation, total: value.total };
  if (Array.isArray(value.pages) && value.pages.every(p => record(p) && typeof p.id === "string")) {
    return {
      ...common, title: value.match ? "Page matches" : "Pages",
      entries: value.pages.map(p => entry(p, str(p.title) || "Untitled page",
        str(p.snippet) || [p.id, str(p.updatedAt).split("T")[0]].filter(Boolean).join(" · "))),
    };
  }
  if (Array.isArray(value.dashboards) && value.dashboards.every(d => record(d) && typeof d.dashboardId === "string" && Array.isArray(d.views))) {
    return {
      ...common, title: "Dashboards",
      entries: value.dashboards.map(d => entry(d, str(d.name) || "Untitled dashboard",
        [d.dashboardId, d.views.length === 1 ? "1 view" : d.views.length + " views"].join(" · "))),
    };
  }
  const fields = Array.isArray(value.columns) && value.columns.every(record) ? value.columns : [];
  if (Array.isArray(value.rows)) {
    if (!Array.isArray(value.columnKeys) || !value.columnKeys.every(k => typeof k === "string") ||
        !value.rows.every(r => record(r) && typeof r.rowUuid === "string" && record(r.cells))) return;
    const names = new Map(fields.map(f => [str(f.key), str(f.name)]));
    return {
      title: "Database rows", continuation, total: record(value.meta) ? value.meta.total : undefined,
      columns: value.columnKeys.map(key => ({ key, title: names.get(key) || key })),
      entries: value.rows.map(row => entry(row, row.rowUuid, "")),
    };
  }
  if (fields === value.columns && typeof value.schemaHash === "string") {
    return {
      ...common, title: "Database columns",
      entries: fields.map(f => entry(f, str(f.name) || str(f.key), [str(f.key), str(f.type)].filter(Boolean).join(" · "))),
    };
  }
}

function card(item: Entry) {
  const row = document.createElement("details");
  const header = document.createElement("summary");
  const title = label("span", "", "text");
  title.append(label("strong", item.title), label("small", item.description));
  header.append(title);
  if (item.data.contentVersion === "markdown_v3") header.append(label("span", "Markdown", "pill"));
  row.append(header);
  row.ontoggle = () => {
    if (row.open && row.childElementCount === 1) {
      const pre = label("pre", JSON.stringify(item.data, null, 2));
      pre.tabIndex = 0;
      row.append(pre);
    }
  };
  return row;
}

function cell(item: Entry, key: string) {
  const values = item.data.cells;
  return record(values) && Object.hasOwn(values, key) ? values[key] : undefined;
}

function display(value: unknown) {
  if (typeof value === "string") return value || '""';
  return value === undefined ? "—" : JSON.stringify(value);
}

function hideDetail() {
  detail.hidden = true;
  element("pre").textContent = "";
  element("h2").textContent = "";
  selected?.closest("tr")?.classList.remove("selected");
  selected?.setAttribute("aria-expanded", "false");
  selected = undefined;
}

function grid(items: Entry[], columns: Column[]) {
  const table = document.createElement("table");
  table.setAttribute("aria-label", "Database rows");
  const heading = table.createTHead().insertRow();
  const body = table.createTBody();
  const first = label("th", "Row ID");
  first.scope = "col";
  heading.append(first);
  columns.forEach(({ key, title }, index) => {
    const th = document.createElement("th");
    th.scope = "col";
    const active = Math.abs(Number(order.value)) === index + 1;
    const ascending = active && Number(order.value) > 0;
    const button = label("button", title + (active ? ascending ? " ↑" : " ↓" : ""));
    button.onclick = () => {
      order.value = String((index + 1) * (ascending ? -1 : 1));
      update();
      view.querySelectorAll("th button")[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
      view.querySelectorAll<HTMLButtonElement>("th button")[index]?.focus({ preventScroll: true });
    };
    if (active) th.setAttribute("aria-sort", ascending ? "ascending" : "descending");
    th.append(button);
    if (title !== key) th.append(label("small", key));
    heading.append(th);
  });
  for (const item of items) {
    const tr = body.insertRow();
    const button = label("button", item.title);
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-label", "Inspect row " + item.title);
    button.onclick = () => {
      const close = selected === button;
      hideDetail();
      if (close) return;
      selected = button;
      tr.classList.add("selected");
      button.setAttribute("aria-expanded", "true");
      element("h2").textContent = "Row " + item.title;
      element("pre").textContent = JSON.stringify(item.data, null, 2);
      detail.hidden = false;
      element("h2").focus();
    };
    tr.insertCell().append(button);
    for (const { key } of columns) {
      const raw = cell(item, key);
      tr.insertCell().append(label("span", display(raw).slice(0, 320), raw == null ? "muted" : ""));
    }
  }
  return table;
}

function render() {
  if (!result) return;
  hideDetail();
  const { entries, columns, continuation } = result;
  const needle = query.value.trim().toLowerCase();
  const list = entries.filter(item => item.terms.includes(needle));
  const sort = Number(order.value);
  const column = columns?.[Math.abs(sort) - 1];
  if (sort) list.sort((a, b) => {
    const left = column ? cell(a, column.key) : a.title;
    const right = column ? cell(b, column.key) : b.title;
    if (left == null || right == null) return Number(left == null) - Number(right == null);
    return Math.sign(sort) * (typeof left === "number" && typeof right === "number"
      ? left - right : collator.compare(display(left), display(right)));
  });
  const slice = list.slice(offset, offset + pageSize);
  view.replaceChildren();
  if (slice.length && columns) view.append(grid(slice, columns.slice(0, 40)));
  else view.append(...slice.map(card));
  view.scrollTop = 0;
  count.textContent = slice.length ? (offset + 1) + "–" + (offset + slice.length) + " of " + list.length + (needle ? " matches" : " loaded")
    : entries.length ? "No matching results" : "No results returned";
  back.disabled = offset === 0;
  next.disabled = offset + pageSize >= list.length;
  element(".pages").hidden = list.length <= pageSize;
  element("footer").hidden = list.length <= pageSize && !continuation;
  element("#continuation").textContent = continuation;
  const wide = columns && columns.length > 40;
  const notice = element("#notice");
  notice.hidden = !wide;
  notice.textContent = wide ? "Showing the first 40 columns. Select a row ID for every value." : "";
}

function update() {
  offset = 0;
  render();
}

function load(data: ResultView | undefined, message: string) {
  result = data;
  query.value = "";
  hideDetail();
  element("h1").textContent = data?.title ?? "Results";
  element("#filters").hidden = !data?.entries.length;
  element("#total").textContent = Number.isSafeInteger(data?.total) ? data?.total + " total" : "";
  view.replaceChildren();
  order.replaceChildren(new Option("Original order", "0"));
  element("footer").hidden = true;
  element("#notice").hidden = true;
  count.textContent = message;
  if (!data) return;
  if (data.columns) {
    for (const [i, field] of data.columns.slice(0, 40).entries()) {
      const name = field.title === field.key ? field.key : field.title + " (" + field.key + ")";
      order.add(new Option(name + " ↑", String(i + 1)));
      order.add(new Option(name + " ↓", String(-i - 1)));
    }
  } else {
    order.add(new Option("Name · A to Z", "1"));
    order.add(new Option("Name · Z to A", "-1"));
  }
  update();
}

query.oninput = order.onchange = update;
back.onclick = () => { offset -= pageSize; render(); };
next.onclick = () => { offset += pageSize; render(); };
element("#close").onclick = () => { selected?.focus(); hideDetail(); };
app.onhostcontextchanged = context => theme(context.theme);
app.ontoolinput = () => load(undefined, "Waiting for results…");
app.ontoolresult = response => {
  try {
    load(response.isError ? undefined : parse(response.structuredContent), "Preview unavailable. See the text result.");
  } catch {
    load(undefined, "Preview unavailable. See the text result.");
  }
};
app.ontoolcancelled = () => load(undefined, "Request cancelled");
theme();
void app.connect().then(() => theme(app.getHostContext()?.theme)).catch(() => load(undefined, "Unable to connect. See the text result."));
