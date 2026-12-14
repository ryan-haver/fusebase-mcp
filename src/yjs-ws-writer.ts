/**
 * Fusebase Y.js WebSocket Content Writer
 *
 * Writes rich content to Fusebase pages using the native Y.js WebSocket connection.
 *
 * Protocol (as used by the FuseBase web editor):
 *
 *   1. Get JWT via POST /v4/api/workspaces/{wsId}/texts/{pageId}/tokens
 *   2. Initialize a blank Y.Doc to receive the server snapshot
 *   3. Encode SyncStep1 from initial doc state, embed in URL as base64
 *   4. Open WebSocket to wss://text.nimbusweb.me/socket.io.editor/{ws}/{page}
 *      with ?token=JWT&cid=...&encv2=true&syncStep1=...
 *   5. IMMEDIATELY send AWARENESS message (before any sync)
 *   6. Server sends SyncStep1 → respond with SyncStep2 (our state)
 *   7. Server sends SyncStep2 → apply update to our doc (try V2 then V1)
 *   8. Write content blocks → send incremental V1 updates
 *   9. Close and confirm the update on a fresh connection
 *
 * Message types (raw binary ArrayBuffer):
 *   0x00 = sync: sub 0x00=step1, 0x01=step2, 0x02=update
 *   0x01 = awareness
 *   0x11 = ping → respond with 0x12 (pong)
 *
 * Critical: Despite encv2=true in URL, the server expects V1-encoded
 * outbound updates (encodeStateAsUpdate). The server may send V2 inbound.
 *
 * @module yjs-ws-writer
 */

import * as Y from "yjs";
import { EditorVersions } from "./editor-versions.js";
import { publicErrorMessage } from "./error-redaction.js";
import { readBoundedText } from "./response-body.js";
import { checkCancelled, reportProgress, requestSignal, requestTimeout, waitForRequest } from "./request-context.js";
import { keyedWriteLock } from "./write-lock.js";
import { apiPath } from "./url-path.js";
import { WebSocket } from "ws";
import { pageContentHash } from "./content-hash.js";
import { htmlToMarkdown } from "./tools/helpers.js";
import type { ContentBlock, InlineSegment } from "./content-schema.js";
import { assertWritableTables, mergedCells } from "./content-validation.js";
import { applyYjsUpdate, assertReplaceableTables, decodeYDocToHtml } from "./yjs-html-decoder.js";
import { randomId, LOWER_ALPHANUMERIC, HEX } from "./ids.js";


// ─── Configuration ───

/** WebSocket text host for Y.js connections. Override via FUSEBASE_WS_HOST env var. */
const WS_TEXT_HOST = process.env.FUSEBASE_WS_HOST || "text.nimbusweb.me";

// ─── Encoding helpers ───

function writeVarUint(buf: number[], num: number): void {
  while (num > 0x7f) {
    buf.push(0x80 | (num & 0x7f));
    num >>>= 7;
  }
  buf.push(num & 0x7f);
}

function readVarUint(data: Uint8Array, offset: number): [number, number] {
  let result = 0, shift = 0, byte: number;
  do {
    if (offset >= data.length || shift >= 35) throw new Error("Incomplete editor sync header");
    byte = data[offset++];
    if (shift === 28 && byte > 7) throw new Error("Invalid editor sync length");
    result |= (byte & 0x7f) << shift;
    shift += 7;
  } while (byte & 0x80);
  return [result, offset];
}

function randomAlphaNum(len: number): string {
  return randomId(len, LOWER_ALPHANUMERIC);
}

// ─── Y.js message builders ───

/**
 * Encode a sync protocol message in the exact format Fusebase expects.
 * Format: [0x00, subType, varUint(data.length), ...data]
 */
function encodeSyncMessage(subType: number, data: Uint8Array): Uint8Array {
  const header: number[] = [0x00, subType];
  writeVarUint(header, data.length);
  const msg = new Uint8Array(header.length + data.length);
  msg.set(header);
  msg.set(data, header.length);
  return msg;
}

/**
 * Encode an awareness message.
 * Format: [0x01, varUint(innerLen), varUint(count=1), varUint(clientId), varUint(clock), varUint(stateLen), ...stateBytes]
 * The innerLen prefix wraps everything after the message type byte.
 */
function encodeAwarenessMessage(clientId: number, clock: number, state: string): Uint8Array {
  // Build the inner payload: count, clientId, clock, state
  const inner: number[] = [];
  writeVarUint(inner, 1); // count = 1
  writeVarUint(inner, clientId);
  writeVarUint(inner, clock);
  const stateBytes = new TextEncoder().encode(state);
  writeVarUint(inner, stateBytes.length);
  // Combine inner + stateBytes into a single buffer so we know its total length
  const innerBuf = new Uint8Array(inner.length + stateBytes.length);
  innerBuf.set(inner);
  innerBuf.set(stateBytes, inner.length);
  // Build the outer message: type byte + varuint(innerLen) + innerBuf
  const header: number[] = [0x01]; // awareness type
  writeVarUint(header, innerBuf.length); // length of everything that follows
  const result = new Uint8Array(header.length + innerBuf.length);
  result.set(header);
  result.set(innerBuf, header.length);
  return result;
}

/** Decode one editor sync frame. Never treat a short or truncated update as an empty document. */
export function editorSyncFrame(data: Uint8Array): { subType: number; payload: Uint8Array } {
  const [subType, offset] = readVarUint(data, 1);
  const [length, start] = readVarUint(data, offset);
  if (length < 1 || start + length !== data.byteLength) throw new Error("Invalid editor sync payload length");
  return { subType, payload: data.subarray(start) };
}

function editorSocket(host: string, workspaceId: string, pageId: string, cookie: string, jwt: string, doc: Y.Doc) {
  const url = new URL(apiPath`/socket.io.editor/${workspaceId}/${pageId}`, `wss://${WS_TEXT_HOST}`);
  url.search = new URLSearchParams({
    token: jwt, cid: String(doc.clientID), app: "web", reason: "editor", "web-editor": "1.1.10",
    frame_id: randomAlphaNum(7), ratempt: "0", widx: "0", encv2: "true",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    syncStep1: Buffer.from(encodeSyncMessage(0, Y.encodeStateVector(doc))).toString("base64"),
  }).toString();
  return new WebSocket(url, { headers: { origin: `https://${host}`, cookie } });
}

function sendEditorToken(ws: WebSocket, jwt: string): void {
  const header: number[] = [];
  const body = Buffer.from(jwt);
  writeVarUint(header, 300);
  writeVarUint(header, body.byteLength);
  ws.send(Buffer.concat([Buffer.from(header), body]));
}

/** Read and write sessions speak the same sync protocol. Keep decoding errors inside the socket boundary. */
function onEditorUpdate(
  ws: WebSocket, doc: Y.Doc, jwt: string, done: () => boolean,
  apply: (payload: Uint8Array, snapshot: boolean) => void, fail: (error: unknown) => void,
): void {
  ws.on("open", () => {
    if (!done()) ws.send(Buffer.from(encodeAwarenessMessage(doc.clientID, 0, "{}")));
  });
  ws.on("message", (raw: Buffer, isBinary: boolean) => {
    if (done() || !isBinary) return;
    try {
      if (raw[0] === 0x11) { ws.send(Buffer.from([0x12])); return; }
      if (raw[0] !== 0) return;
      const { subType, payload } = editorSyncFrame(raw);
      if (subType === 0) {
        sendEditorToken(ws, jwt);
        ws.send(Buffer.from(encodeSyncMessage(1, Y.encodeStateAsUpdateV2(doc, payload))));
      } else if (subType === 1 || subType === 2) {
        apply(payload, subType === 1);
      }
    } catch (error) {
      fail(error);
    }
  });
}

// ─── Block ID generator ───

let blockCounter = 0;
function genBlockId(): string {
  return `b${Date.now()}_${blockCounter++}`;
}

/**
 * Build Y.Doc content blocks matching Fusebase's exact browser schema.
 *
 * Y.Doc structure (decoded from live browser CDP capture):
 *   doc.getMap("blocks")          — Y.Map<string, Y.Map> — block data keyed by ID (TOP-LEVEL)
 *   doc.getArray("rootChildren")  — Y.Array<string> — ordered block IDs (TOP-LEVEL)
 *   doc.getMap("root").get("children") — Y.Array<string> — EMPTY (vestige, must exist)
 *
 * Each block (Y.Map) — ONLY these fields (matching browser exactly):
 *   id         (string)
 *   type       (string)   — "paragraph", "hLarge", etc.
 *   indent     (number)
 *   color      (string)   — "transparent"
 *   align      (string)   — "left"
 *   characters (Y.Text)   — Quill delta formatted text (NOT Y.Array!)
 *
 * CRITICAL: characters is Y.Text, supporting .insert(pos, text, {bold: true}) etc.
 * Every block's characters MUST end with "\n".
 *
 * @internal Exported for offline round-trip tests.
 */
export function addBlocksToDoc(doc: Y.Doc, blocks: ContentBlock[]): void {
  assertWritableTables(blocks);
  encodeBlocks(doc, blocks);
}

/** Call only after validating the entire input, before starting a replacement. */
function encodeBlocks(doc: Y.Doc, blocks: ContentBlock[]): void {
  const blocksMap = doc.getMap("blocks");
  const rootChildren = doc.getArray<string>("rootChildren");

  function insertInlineText(ytext: Y.Text, offset: number, segments: InlineSegment[]): number {
    for (const seg of segments) {
      const attrs: Record<string, unknown> = {};
      if (seg.bold) attrs.bold = true;
      if (seg.italic) attrs.italic = true;
      if (seg.strikethrough) attrs.strikethrough = true;
      if (seg.underline) attrs.underline = true;
      if (seg.code) attrs.code = true;
      if (seg.link) attrs.link = seg.link;
      if (seg.highlight) attrs.highlight = typeof seg.highlight === "string" ? { color: seg.highlight } : seg.highlight;
      // Always pass the attributes object, even when empty. With `undefined`, Y.Text gives the
      // inserted text the formatting of the character before it, so plain text after a bold
      // run or a link would become bold / linked too (CON-1).
      if (seg.embed) {
        ytext.insertEmbed(offset, seg.embed, attrs);
        offset += 1; // object embed takes 1 unit of length
      } else if (seg.text) {
        ytext.insert(offset, seg.text, attrs);
        offset += seg.text.length;
      }
    }
    // CRITICAL: Every block's characters MUST end with "\n" — Fusebase block terminator.
    // Inserted without formatting so it doesn't inherit the last segment's attributes.
    ytext.insert(offset, "\n", {});
    offset += 1;
    return offset;
  }

  /**
   * Add a block to the Y.Doc. Returns the block ID.
   * For blocks with children (toggle, collapsible), set props.childIds to the array of child block IDs.
   * For blocks without text (hLine), set props.noCharacters = true.
   */
  function addBlock(type: string, props: { noCharacters: true } | {
    characters: Y.Text; indent?: number; color?: string; align?: string; childIds?: string[]; collapsed?: boolean;
  }): string {
    const id = genBlockId();
    const bm = new Y.Map();
    bm.set("id", id);
    bm.set("type", type);

    // hLine blocks have only id + type — no other fields
    if ("noCharacters" in props) {
      blocksMap!.set(id, bm);
      place(id);
      return id;
    }

    bm.set("indent", props.indent || 0);
    bm.set("color", props.color || "transparent");
    bm.set("align", props.align || "left");

    // Toggle/collapsible blocks have children (array of child block IDs) and collapsed flag
    if (props.childIds) {
      const childArr = new Y.Array<string>();
      childArr.push(props.childIds);
      bm.set("children", childArr);
      bm.set("collapsed", props.collapsed ?? false);
    }

    bm.set("characters", props.characters);
    blocksMap!.set(id, bm);
    place(id);
    return id;
  }

  // Blocks are placed into the container currently being filled: the page root, or the
  // children of a toggle, collapsible heading, step or grid column. Nested content of any
  // type is written recursively (CON-3).
  const targets: string[][] = [];
  function place(id: string): void {
    const top = targets[targets.length - 1];
    if (top) top.push(id);
    else rootChildren.push([id]);
  }
  function collectChildren(children: ContentBlock[]): string[] {
    targets.push([]);
    emit(children);
    return targets.pop()!;
  }

  function emit(list: ContentBlock[]): void {
    for (const block of list) {
      switch (block.type) {
        case "heading": {
          const type = block.level === 1 ? "hLarge" : block.level === 2 ? "hMedium" : "hSmall";
          const chars = new Y.Text();
          insertInlineText(chars, 0, block.children);
          addBlock(type, { indent: block.indent, color: block.color, align: block.align, characters: chars });
          break;
        }
        case "paragraph": {
          const chars = new Y.Text();
          insertInlineText(chars, 0, block.children);
          addBlock("paragraph", { indent: block.indent, color: block.color, align: block.align, characters: chars });
          break;
        }
        case "list": {
          // FuseBase wraps list items in a parent "list" container block
          const listType = block.style === "bullet" ? "listItemBullet" : "listItemNumber";
          const itemIds: string[] = [];
          for (const item of block.items) {
            const itemId = genBlockId();
            const itemBm = new Y.Map();
            itemBm.set("id", itemId);
            itemBm.set("type", listType);
            itemBm.set("align", "left");
            itemBm.set("indent", (item.indent as number) || 0);
            itemBm.set("color", "transparent");
            itemBm.set("collapsed", false);
            const chars = new Y.Text();
            insertInlineText(chars, 0, item.children);
            itemBm.set("characters", chars);
            blocksMap!.set(itemId, itemBm);
            itemIds.push(itemId);
          }
          // Parent list container
          const listId = genBlockId();
          const listBm = new Y.Map();
          listBm.set("id", listId);
          listBm.set("type", "list");
          listBm.set("number-list-template", "decimal-all");
          listBm.set("bullet-list-template", ["circle"]);
          const childArr = new Y.Array<string>();
          childArr.push(itemIds);
          listBm.set("children", childArr);
          blocksMap!.set(listId, listBm);
          place(listId);
          break;
        }
        case "checklist": {
          // Checkboxes also wrapped in a parent "list" container
          const itemIds: string[] = [];
          for (const item of block.items) {
            const itemId = genBlockId();
            const itemBm = new Y.Map();
            itemBm.set("id", itemId);
            itemBm.set("type", "listItemCheckbox");
            itemBm.set("checked", item.checked ?? false);
            itemBm.set("align", "left");
            itemBm.set("indent", 0);
            itemBm.set("color", "transparent");
            itemBm.set("collapsed", false);
            const chars = new Y.Text();
            insertInlineText(chars, 0, item.children);
            itemBm.set("characters", chars);
            blocksMap!.set(itemId, itemBm);
            itemIds.push(itemId);
          }
          const listId = genBlockId();
          const listBm = new Y.Map();
          listBm.set("id", listId);
          listBm.set("type", "list");
          listBm.set("number-list-template", "decimal-all");
          listBm.set("bullet-list-template", ["circle"]);
          const childArr = new Y.Array<string>();
          childArr.push(itemIds);
          listBm.set("children", childArr);
          blocksMap!.set(listId, listBm);
          place(listId);
          break;
        }
        case "divider":
          // Divider is Y.js type "hLine" — only has id + type, no characters
          addBlock("hLine", { noCharacters: true });
          break;
        case "blockquote": {
          const chars = new Y.Text();
          insertInlineText(chars, 0, block.children);
          addBlock("blockquote", { characters: chars });  // MUST be lowercase — "blockQuote" triggers version error
          break;
        }
        case "code": {
          const id = genBlockId();
          const bm = new Y.Map();
          bm.set("id", id);
          bm.set("type", "syntax");
          bm.set("setCursor", false);
          bm.set("wrap", false);
          bm.set("lineNumbers", true);
          bm.set("align", "left");
          bm.set("indent", 0);
          bm.set("data-language", block.language || "plaintext");
          const chars = new Y.Text();
          chars.insert(0, block.code + "\n");
          bm.set("characters", chars);
          // Caption sub-block (required by FuseBase client)
          const capId = genBlockId();
          const cap = new Y.Map();
          cap.set("id", capId);
          cap.set("type", "caption");
          cap.set("align", "left");
          cap.set("indent", 0);
          const capChars = new Y.Text();
          capChars.insert(0, "\n");
          cap.set("characters", capChars);
          blocksMap!.set(capId, cap);
          bm.set("caption", capId);
          blocksMap!.set(id, bm);
          place(id);
          break;
        }
        case "toggle": {
          // Toggle block: parent block has characters (summary text) + children (array of child block IDs)
          const childIds = collectChildren(block.children);
          const summaryChars = new Y.Text();
          insertInlineText(summaryChars, 0, block.summary);
          addBlock("toggle", {
            characters: summaryChars,
            childIds,
            collapsed: block.collapsed ?? false,
          });
          break;
        }
        case "hint": {
          // Hint/callout block — same structure as paragraph
          const chars = new Y.Text();
          insertInlineText(chars, 0, block.children);
          addBlock("hint", { color: block.color || "transparent", characters: chars });
          break;
        }
        case "collapsible-heading": {
          // Collapsible heading: regular heading type with children + collapsed (same structure as toggle)
          const typeMap = { 1: "hLarge", 2: "hMedium", 3: "hSmall" } as const;
          const childIds = collectChildren(block.children);
          const summaryChars = new Y.Text();
          insertInlineText(summaryChars, 0, block.summary);
          addBlock(typeMap[block.level], {
            characters: summaryChars,
            childIds,
            collapsed: block.collapsed ?? false,
          });
          break;
        }
        case "table": {
          // Create columns — native schema: text columns have only id+type,
          // non-text columns add columnType (and dbSelect for singleselect)
          const colIds: string[] = [];
          for (const col of block.columns) {
            const colId = genBlockId();
            const cm = new Y.Map();
            cm.set("id", colId);
            cm.set("type", "column");
            if (col.text) {
              cm.set("text", col.text);
            }
            // Only set columnType for non-text columns (text is the default)
            if (col.type && col.type !== "text") {
              cm.set("columnType", col.type);
            }
            if ((col.type === "singleselect" || col.type === "multiselect") && col.dbSelect) {
              cm.set("dbSelect", col.dbSelect);
            }
            // Column-level format options
            if (col.format) {
              const fmt: Record<string, unknown> = {};
              if (col.format.currency) fmt.currency = col.format.currency;
              if (col.format.customSymbol) fmt.customSymbol = col.format.customSymbol;
              if (col.format.type) fmt.type = col.format.type;
              if (col.format.symbolPosition) fmt.symbolPosition = col.format.symbolPosition;
              if (col.format.decimalSeparator) fmt.decimalSeparator = col.format.decimalSeparator;
              if (col.format.thousandSeparator) fmt.thousandSeparator = col.format.thousandSeparator;
              if (col.format.colorNumbers) fmt.colorNumbers = col.format.colorNumbers;
              if (col.format.dateFormat) fmt.dateFormat = col.format.dateFormat;
              if (col.format.showTime) fmt.showTime = col.format.showTime;
              if (col.format.firstDayOfWeek) fmt.firstDayOfWeek = col.format.firstDayOfWeek;
              if (col.format.ratingIcon) fmt.ratingIcon = col.format.ratingIcon;
              if (col.format.ratingAmount) fmt.ratingAmount = col.format.ratingAmount;
              if (col.format.progressStyle) fmt.progressStyle = col.format.progressStyle;
              if (Object.keys(fmt).length > 0) cm.set("format", fmt);
            }
            if (col.sortby) {
              cm.set("sortby", col.sortby);
            }
            blocksMap!.set(colId, cm);
            colIds.push(colId);
          }

          const rowIds: string[] = [];
          const covered = mergedCells(block);
          for (const [ri, row] of block.rows.entries()) {
            const cellIds: (string | false)[] = [];
            for (let ci = 0; ci < row.cells.length; ci++) {
              const cell = row.cells[ci];
              // null/undefined cell: check if it's consumed by a merge span
              if (!cell) {
                if (covered.get(ri)?.has(ci)) {
                  // Emit a hidden placeholder cell block
                  const hiddenId = genBlockId();
                  const hm = new Y.Map();
                  hm.set("id", hiddenId);
                  hm.set("cellType", "text");
                  hm.set("type", "tableCellText");
                  hm.set("hidden", true);
                  hm.set("children", new Y.Array<string>());
                  blocksMap!.set(hiddenId, hm);
                  cellIds.push(hiddenId);
                } else {
                  cellIds.push(false);
                }
                continue;
              }
              const cellId = genBlockId();
              const cellMap = new Y.Map();
              cellMap.set("id", cellId);

              if (cell.cellType === "text") {
                cellMap.set("type", "tableCellText");
                cellMap.set("cellType", "text");
                // Background color on the cell block
                if (cell.color) {
                  cellMap.set("color", cell.color);
                }
                // Vertical alignment on the cell block
                if (cell.valign) {
                  cellMap.set("valign", cell.valign);
                }
                const textId = genBlockId();
                const tm = new Y.Map();
                tm.set("id", textId);
                tm.set("type", "tableText");
                const chars = new Y.Text();
                insertInlineText(chars, 0, cell.children);
                tm.set("characters", chars);
                // Text alignment on the tableText block
                if (cell.align) {
                  tm.set("align", cell.align);
                }
                blocksMap!.set(textId, tm);
                const kids = new Y.Array<string>();
                kids.push([textId]);
                cellMap.set("children", kids);
              } else if (cell.cellType === "singleselect") {
                cellMap.set("type", "tableCellSelect");
                cellMap.set("cellType", "singleselect");
                const sel = new Y.Array<string>();
                sel.push(cell.selected);
                cellMap.set("selected", sel);
              } else if (cell.cellType === "progress") {
                cellMap.set("type", "tableCellProgress");
                cellMap.set("cellType", "progress");
                cellMap.set("progress", cell.progress);
                // Per-cell progress style (FuseBase reads style from cell, not column)
                const progressCol = block.columns[ci];
                if (progressCol?.format?.progressStyle) {
                  cellMap.set("format", { type: progressCol.format.progressStyle });
                }
              } else if (cell.cellType === "checkbox") {
                cellMap.set("type", "tableCellCheckbox");
                cellMap.set("cellType", "checkbox");
                cellMap.set("checked", cell.checked);
              } else if (cell.cellType === "date") {
                cellMap.set("type", "tableCellDate");
                cellMap.set("cellType", "date");
                cellMap.set("timestamp", cell.timestamp);
                // Per-cell date format (FuseBase reads format from cell, not column)
                const dateCol = block.columns[ci];
                const dateFmt = dateCol?.format?.dateFormat;
                if (dateFmt) {
                  const dateFmtMap: Record<string, string> = {
                    "yyyy/mm/dd": "yyyyddmm",
                    "dd/mm/yyyy": "ddmmyyyy",
                    "mm/dd/yyyy": "mmddyyyy",
                    "month_dd_yyyy": "month_dd_yyyy",
                    "browser": "browser",
                  };
                  const cellFmtType = dateFmtMap[dateFmt] || dateFmt;
                  cellMap.set("format", { type: cellFmtType });
                }
              } else if (cell.cellType === "number") {
                cellMap.set("type", "tableCellNumber");
                cellMap.set("cellType", "number");
                // Cell-level number format override
                if (cell.format) cellMap.set("format", cell.format);
                // Number cells use children + tableText (same as text cells)
                const textId = genBlockId();
                const tm2 = new Y.Map();
                tm2.set("id", textId);
                tm2.set("type", "tableText");
                const numChars = new Y.Text();
                numChars.insert(0, `${cell.value ?? 0}\n`);
                tm2.set("characters", numChars);
                blocksMap!.set(textId, tm2);
                const numKids = new Y.Array<string>();
                numKids.push([textId]);
                cellMap.set("children", numKids);
              } else if (cell.cellType === "currency") {
                cellMap.set("type", "tableCellCurrency");
                cellMap.set("cellType", "currency");
                if (cell.format?.currency) cellMap.set("format", { currency: cell.format.currency });
                const textId = genBlockId();
                const tm2 = new Y.Map();
                tm2.set("id", textId);
                tm2.set("type", "tableText");
                const curChars = new Y.Text();
                curChars.insert(0, `${cell.value ?? 0}\n`);
                tm2.set("characters", curChars);
                blocksMap!.set(textId, tm2);
                const curKids = new Y.Array<string>();
                curKids.push([textId]);
                cellMap.set("children", curKids);
              } else if (cell.cellType === "link") {
                cellMap.set("type", "tableCellLink");
                cellMap.set("cellType", "link");
                const textId = genBlockId();
                const tm2 = new Y.Map();
                tm2.set("id", textId);
                tm2.set("type", "tableText");
                const linkChars = new Y.Text();
                const linkText = cell.text || cell.url || "";
                linkChars.insert(0, linkText, { link: cell.url });
                tm2.set("characters", linkChars);
                blocksMap!.set(textId, tm2);
                const linkKids = new Y.Array<string>();
                linkKids.push([textId]);
                cellMap.set("children", linkKids);
              } else if (cell.cellType === "rating") {
                cellMap.set("type", "tableCellRating");
                cellMap.set("cellType", "rating");
                cellMap.set("rating", cell.rating ?? 0);
                // Per-cell rating format (FuseBase reads icon from cell, not column)
                const ratingCol = block.columns[ci];
                if (ratingCol?.format?.ratingIcon) {
                  cellMap.set("format", { type: ratingCol.format.ratingIcon });
                }
              } else if (cell.cellType === "multiselect") {
                cellMap.set("type", "tableCellSelect");
                cellMap.set("cellType", "multiselect");
                const sel = new Y.Array<string>();
                sel.push(cell.selected);
                cellMap.set("selected", sel);
              } else if (cell.cellType === "mention") {
                cellMap.set("type", "tableCellMention");
                cellMap.set("cellType", "mention");
                const textId = genBlockId();
                const tm2 = new Y.Map();
                tm2.set("id", textId);
                tm2.set("type", "tableText");
                const menChars = new Y.Text();
                const m = cell.mention;
                // Generate a short hex ID for the embed
                const embedId = randomId(6, HEX);
                if (m.mentionType === "date") {
                  menChars.insertEmbed(0, {
                    date: {
                      dateId: embedId,
                      value: m.value,
                      format: m.format ?? null,
                      name: m.name,
                    },
                  });
                } else if (m.mentionType === "user") {
                  menChars.insertEmbed(0, {
                    mention: {
                      type: "user",
                      object_id: m.objectId,
                      id: embedId,
                      name: m.name,
                    },
                  });
                } else if (m.mentionType === "folder") {
                  menChars.insertEmbed(0, {
                    mention: {
                      type: "folder",
                      object_id: m.objectId,
                      id: embedId,
                      name: m.name,
                      workspace_id: m.workspaceId ?? "",
                    },
                  });
                } else if (m.mentionType === "workspace") {
                  menChars.insertEmbed(0, {
                    mention: {
                      type: "workspace",
                      object_id: m.objectId,
                      id: embedId,
                      name: m.name,
                      workspace_id: m.workspaceId ?? m.objectId,
                    },
                  });
                } else if (m.mentionType === "page") {
                  menChars.insertEmbed(0, {
                    mention: {
                      type: "note",
                      object_id: m.objectId,
                      id: embedId,
                      name: m.name,
                      workspace_id: m.workspaceId ?? "",
                    },
                  });
                }
                menChars.insert(1, "\n");
                tm2.set("characters", menChars);
                blocksMap!.set(textId, tm2);
                const menKids = new Y.Array<string>();
                menKids.push([textId]);
                cellMap.set("children", menKids);
              } else if (cell.cellType === "collaborator") {
                cellMap.set("type", "tableCellCollaborator");
                cellMap.set("cellType", "collaborator");
                const textId = genBlockId();
                const tm2 = new Y.Map();
                tm2.set("id", textId);
                tm2.set("type", "tableText");
                const collabChars = new Y.Text();
                const embedId = randomId(6, HEX);
                collabChars.insertEmbed(0, {
                  mention: {
                    type: "user",
                    object_id: cell.userId,
                    id: embedId,
                    name: cell.userName,
                  },
                });
                collabChars.insert(1, "\n");
                tm2.set("characters", collabChars);
                blocksMap!.set(textId, tm2);
                const collabKids = new Y.Array<string>();
                collabKids.push([textId]);
                cellMap.set("children", collabKids);
              }

              // Merge support: colspan/rowspan on the spanning cell
              if (cell.colspan && cell.colspan > 1) {
                cellMap.set("colspan", cell.colspan);
              }
              if (cell.rowspan && cell.rowspan > 1) {
                cellMap.set("rowspan", cell.rowspan);
              }

              blocksMap!.set(cellId, cellMap);
              cellIds.push(cellId);
            }
            const rowId = genBlockId();
            const rm = new Y.Map();
            rm.set("id", rowId);
            rm.set("type", "row");
            const rowKids = new Y.Array<string | false>();
            rowKids.push(cellIds);
            rm.set("children", rowKids);
            // Row background color
            if (row.color) {
              rm.set("color", row.color);
            }
            blocksMap!.set(rowId, rm);
            rowIds.push(rowId);
          }

          const tableId = genBlockId();
          const tm = new Y.Map();
          tm.set("id", tableId);
          tm.set("type", "table");
          tm.set("version", 2);
          tm.set("size", { cols: block.columns.length, rows: block.rows.length, visibleRows: block.rows.length });

          const colArr = new Y.Array<string>();
          colArr.push(colIds);
          tm.set("columns", colArr);

          const rowArr = new Y.Array<string>();
          rowArr.push(rowIds);
          tm.set("rows", rowArr);
          tm.set("indent", 0);

          if (block.sortableColumn) {
            tm.set("sortableColumn", {
              columnId: colIds[block.sortableColumn.columnIndex],
              order: block.sortableColumn.order
            });

            const rowsOrderArr = new Y.Array<string>();
            rowsOrderArr.push(rowIds); // Caller should pass the sorted rows in order
            tm.set("rowsOrder", rowsOrderArr);
          }

          // Add empty caption
          const capId = genBlockId();
          const cap = new Y.Map();
          cap.set("id", capId);
          cap.set("type", "caption");
          cap.set("align", "left");
          cap.set("indent", 0);
          const chars = new Y.Text();
          chars.insert(0, "\n");
          cap.set("characters", chars);
          blocksMap!.set(capId, cap);
          tm.set("caption", capId);

          blocksMap!.set(tableId, tm);
          place(tableId);
          break;
        }
        case "grid": {
          const colIds: string[] = [];
          for (const col of block.columns) {
            const colId = genBlockId();
            const cm = new Y.Map();
            cm.set("id", colId);
            cm.set("type", "gridCol");
            cm.set("width", col.width);

            const kids = new Y.Array<string>();
            const kidIds = collectChildren(col.children);
            if (kidIds.length > 0) kids.push(kidIds);
            cm.set("children", kids);
            blocksMap!.set(colId, cm);
            colIds.push(colId);
          }

          const gridId = genBlockId();
          const gm = new Y.Map();
          gm.set("id", gridId);
          gm.set("type", "grid");
          gm.set("widths", new Y.Map());
          const colsArr = new Y.Array<string>();
          colsArr.push(colIds);
          gm.set("children", colsArr);

          blocksMap!.set(gridId, gm);
          place(gridId);
          break;
        }
        case "file": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "file");
          m.set("syncedViewerState", new Y.Map());
          m.set("syncedInterfaceState", new Y.Map());
          if (block.fileId) m.set("fileId", block.fileId);
          const capId = genBlockId();
          const cap = new Y.Map();
          cap.set("id", capId);
          cap.set("type", "caption");
          cap.set("align", "left");
          cap.set("indent", 0);
          const chars = new Y.Text();
          if (block.caption) {
            insertInlineText(chars, 0, block.caption);
          } else {
            chars.insert(0, "\n");
          }
          cap.set("characters", chars);
          blocksMap!.set(capId, cap);
          m.set("caption", capId);

          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "remote-frame": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "remote-frame");
          m.set("src", block.src);
          m.set("embed-type", null);
          m.set("html", null);
          m.set("signature", "");
          m.set("allowOverWidth", block.allowOverWidth ?? false);

          const capId = genBlockId();
          const cap = new Y.Map();
          cap.set("id", capId);
          cap.set("type", "caption");
          cap.set("align", "left");
          cap.set("indent", 0);
          const chars = new Y.Text();
          if (block.caption) {
            insertInlineText(chars, 0, block.caption);
          } else {
            chars.insert(0, "\n");
          }
          cap.set("characters", chars);
          blocksMap!.set(capId, cap);
          m.set("caption", capId);

          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "uploader": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "uploader");
          m.set("children", new Y.Array<string>());
          m.set("enabledInPublicPage", true);
          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "foreign-dashboard": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "foreign-dashboard");
          m.set("componentType", "dashboard");
          m.set("componentData", {
            entityType: "database",
            databaseId: block.databaseId,
            dashboardId: block.dashboardId,
            dashboardViewId: block.dashboardViewId,
            tableSelector: false,
            viewSelector: true
          });
          m.set("blotParams", { forbidInColumn: true });
          m.set("fullwidthMode", true);
          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "board": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "board");
          m.set("layout", { "add-new-column": true });
          m.set("boardId", block.boardId);
          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "tasks-list": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "tasks-list");
          m.set("tasksListId", block.tasksListId);
          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "button-single": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "button-single");
          m.set("showForm", false);
          m.set("title", block.title);
          m.set("url", block.url);
          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "step": {
          const childIds = collectChildren(block.children);

          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "step");
          m.set("collapsed", false);
          m.set("show-arrow", true);
          const chars = new Y.Text();
          chars.insert(0, "\n");
          m.set("characters", chars);

          const kids = new Y.Array<string>();
          if (childIds.length > 0) kids.push(childIds);
          m.set("children", kids);

          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "image": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "image");
          m.set("src", block.src);
          m.set("imageShadow", false);
          m.set("allowOverWidth", false);
          m.set("indent", 0);
          m.set("color", "transparent");
          m.set("align", "center");
          if (block.width) {
            m.set("width", block.width);
            m.set("noGridWidth", block.width);
          }
          if (block.ratio) m.set("ratio", block.ratio);
          if (block.originalSize) m.set("originalSize", block.originalSize);

          const capId = genBlockId();
          const cap = new Y.Map();
          cap.set("id", capId);
          cap.set("type", "caption");
          cap.set("align", "left");
          cap.set("indent", 0);
          const chars = new Y.Text();
          if (block.caption) {
            insertInlineText(chars, 0, block.caption);
          } else {
            chars.insert(0, "\n");
          }
          cap.set("characters", chars);
          blocksMap!.set(capId, cap);
          m.set("caption", capId);

          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "bookmark": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "bookmark");
          m.set("viewMode", "card");
          m.set("name", null);
          m.set("description", null);
          m.set("attachmentGlobalId", null);
          m.set("icon", null);
          m.set("src", block.url || null);
          m.set("color", "yellow-green");
          m.set("previewId", null);

          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "outline": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "outline");
          m.set("name", null);
          m.set("bordered", block.bordered ?? true);
          m.set("numbered", block.numbered ?? true);
          m.set("expanded", block.expanded ?? true);

          blocksMap!.set(id, m);
          place(id);
          break;
        }
        case "step-aggregator": {
          const id = genBlockId();
          const m = new Y.Map();
          m.set("id", id);
          m.set("type", "step-aggregator");

          blocksMap!.set(id, m);
          place(id);
          break;
        }
      }
    }
  }

  emit(blocks);
}

// ─── JWT ───

async function getAuthToken(host: string, workspaceId: string, pageId: string, cookie: string, timeoutMs = 15000): Promise<string> {
  const url = `https://${host}` + apiPath`/v4/api/workspaces/${workspaceId}/texts/${pageId}/tokens`;
  const signal = requestTimeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ tokens: [] }),
      redirect: "error",
      signal,
    });
  } catch {
    checkCancelled();
    throw new Error(signal.aborted ? "Editor token request timed out." : "Could not reach the editor token service.");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Token request failed: ${res.status}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(await readBoundedText(res, 64 * 1024));
  } catch {
    // JSON parse errors can include fragments of a token or the rejected response.
    checkCancelled();
    throw new Error(signal.aborted ? "Editor token request timed out." : "Invalid editor token response.");
  }
  if (!data || typeof data !== "object" || !("token" in data) || typeof data.token !== "string" || !data.token.trim()) {
    throw new Error("Editor did not issue a token.");
  }
  return data.token;
}

// ─── Main writer ───

/**
 * Write content to a Fusebase page using the native Y.js WebSocket protocol.
 *
 * @param host - Fusebase host (e.g., "yourorg.nimbusweb.me")
 * @param workspaceId - Workspace ID
 * @param pageId - Page/note ID
 * @param cookie - Auth cookie string
 * @param blocks - Content blocks to write
 * @param options - Options
 */
export async function writeContentViaWebSocket(
  host: string,
  workspaceId: string,
  pageId: string,
  cookie: string,
  blocks: ContentBlock[],
  options: EditorWriteOptions = {},
): Promise<WriteResult> {
  assertWritableTables(blocks);
  // One write per page at a time in this process, so concurrent replaces can't interleave (CON-5).
  const key = pageKey(host, workspaceId, pageId);
  return withPageLock(key, async () => {
    checkCancelled();
    reportProgress("Synchronizing with the page editor");
    const sent = await retryOlderSnapshot("write", options.timeout ?? 20000, timeout =>
      sendContentUpdate(host, workspaceId, pageId, cookie, blocks, { ...options, timeout }, knownPageState.get(key)));
    if (!sent.success || (!sent.pending && !sent.rootIds)) return stripPending(sent);
    const confirmed = await confirmUpdate(host, workspaceId, pageId, cookie, sent.pending, sent.rootIds);
    if (!confirmed.success || !confirmed.doc) return stripDoc(confirmed);
    if (sent.rootIds) {
      const result = verifyReplacement(confirmed.doc, sent.rootIds);
      if (!result.success) return result;
    }
    // An unconfirmed write must never be replayed from the process cache on the next request.
    knownPageState.remember(key, Y.encodeStateAsUpdate(confirmed.doc));
    return { success: true };
  });
}

export interface WriteResult {
  success: boolean;
  error?: string;
  /** Set when the update was sent but the server could not be shown to hold it. Don't blindly retry an append. */
  unconfirmed?: boolean;
  /** An older snapshot was rejected before any edit was sent. */
  stale?: boolean;
}

function stripPending({ success, error, unconfirmed, stale }: WriteResult): WriteResult {
  return { success, error, unconfirmed, stale };
}

function stripDoc(result: WriteResult & { doc?: Y.Doc }): WriteResult {
  const { doc: _doc, ...rest } = result;
  return rest;
}

export interface EditorWriteOptions {
  replace?: boolean;
  timeout?: number;
  expectedContentHash?: string;
  hashFormat?: "html" | "markdown";
}

/** Compare the synchronized document just before the edit. The editor has no atomic conditional write. */
export function assertContentUnchanged(doc: Y.Doc, options: EditorWriteOptions): void {
  if (!options.expectedContentHash) return;
  const html = decodeYDocToHtml(doc);
  const rendered = options.hashFormat === "markdown" ? htmlToMarkdown(html) : html;
  if (pageContentHash(rendered) !== options.expectedContentHash) {
    throw new Error("Page changed since the last read or the hash format differs. No update sent. Re-read the page and reconcile edits.");
  }
}

/** A different block may be a collaborator's edit. Never issue a second deletion to make the read-back match. */
export function verifyReplacement(doc: Y.Doc, own: readonly string[]): WriteResult {
  const observed = doc.getArray<string>("rootChildren").toArray();
  const blocks = doc.getMap("blocks");
  if (observed.length === own.length && own.every((id, i) => observed[i] === id && blocks.has(id))) {
    return { success: true };
  }
  return {
    success: false,
    error: "The replacement was sent, but the page contains different blocks or ordering. Concurrent edits were preserved. Re-read the page and reconcile changes before retrying.",
  };
}

// ─── Latest state this process wrote, per page (CON-11) ───
//
// FuseBase's editor servers can briefly hand a new connection a copy of a page that lacks a
// write made seconds earlier (seen live: an append followed by a replace). A replace made on
// that copy leaves the append behind, and an update that builds on content the server hasn't
// seen can sit unapplied until it catches up. So the writer remembers the state it last wrote
// to each page, merges it into the copy it receives, and sends the server everything its copy
// lacks. Y.js merges are idempotent and keep everyone's deletions, so this never resurrects
// content. Reads are never merged with this state: read-backs must come from FuseBase.

export class ConfirmedPageCache {
  private readonly pages = new Map<string, Uint8Array>();
  private bytes = 0;

  constructor(private readonly maxPages = 200, private readonly maxBytes = 32 * 1024 * 1024) {}

  get(key: string): Uint8Array | undefined {
    return this.pages.get(key);
  }

  remember(key: string, state: Uint8Array): void {
    this.drop(key);
    if (state.byteLength > this.maxBytes) return;
    this.pages.set(key, state);
    this.bytes += state.byteLength;
    while (this.pages.size > this.maxPages || this.bytes > this.maxBytes) {
      this.drop(this.pages.keys().next().value!);
    }
  }

  private drop(key: string): void {
    this.bytes -= this.pages.get(key)?.byteLength ?? 0;
    this.pages.delete(key);
  }
}

const knownPageState = new ConfirmedPageCache();
const editorVersions = new EditorVersions();
const pageKey = (host: string, workspaceId: string, pageId: string) => JSON.stringify([host, workspaceId, pageId]);

// The editor may route consecutive sockets to different replicas. Only a known
// older snapshot is retryable here. In particular never retry a sent write.
const staleSnapshot = { success: false, stale: true, error: "The editor returned an older page revision. Re-read the page before editing." } as const;
async function retryOlderSnapshot<T extends { success: boolean; stale?: boolean }>(
  kind: "read" | "write", timeout: number, attempt: (remaining: number) => Promise<T>,
): Promise<T> {
  const end = Date.now() + timeout;
  let result = await attempt(timeout);
  // Three or more versions can remain in rotation for minutes. Give the
  // editor time to settle between sockets and bound both time and attempts.
  for (let retry = 1; retry <= 14; retry++) {
    const delay = Math.min(400, 100 * retry);
    if (!result.stale || end - Date.now() <= delay) break;
    checkCancelled();
    reportProgress("Waiting for the current editor revision");
    await waitForRequest(delay);
    const remaining = end - Date.now();
    if (remaining <= 0) break;
    const next = await attempt(remaining);
    // A transport failure after an older snapshot cannot establish freshness.
    if (kind === "read" && !next.success && !next.stale) return result;
    result = next;
  }
  return result;
}

/**
 * Merge `known` (what this process last wrote to the page) into `doc` (the server's copy),
 * apply `change` in one transaction, and return the V1 update to send: everything the server's
 * copy lacks, including earlier writes it hasn't caught up on, plus the change.
 */
export function composeUpdate(doc: Y.Doc, known: Uint8Array | undefined, change: () => void): Uint8Array {
  const serverSv = Y.encodeStateVector(doc);
  if (known) Y.applyUpdate(doc, known);
  doc.transact(change);
  return Y.encodeStateAsUpdate(doc, serverSv);
}

// ─── Per-page write lock (CON-5) ───

export const withPageLock = keyedWriteLock();

// ─── Write confirmation (CON-4) ───

export interface PendingUpdate {
  clientId: number;
  clock: number;
}

/** True when the server-side doc contains our client's updates up to `clock`. */
export function docHasUpdate(doc: Y.Doc, pending: PendingUpdate): boolean {
  return (Y.decodeStateVector(Y.encodeStateVector(doc)).get(pending.clientId) ?? 0) >= pending.clock;
}

/** Waits between confirmation reads (~10 s in total): FuseBase can take several seconds to show a write. */
const CONFIRM_DELAYS_MS = [700, 700, 1000, 1000, 1500, 1500, 2000, 2000];

async function confirmUpdate(
  host: string,
  workspaceId: string,
  pageId: string,
  cookie: string,
  pending: PendingUpdate | undefined,
  rootIds: readonly string[] | undefined,
): Promise<WriteResult & { doc?: Y.Doc }> {
  let lastError = "";
  const attempts = CONFIRM_DELAYS_MS.length;
  for (const delayMs of CONFIRM_DELAYS_MS) {
    reportProgress("Verifying the editor update");
    await waitForRequest(delayMs);
    // Confirmation already has a retry budget. Avoid nesting the normal read loop.
    const read = await readEditorSnapshot(host, workspaceId, pageId, cookie, 10000);
    if (read.success && read.doc) {
      // A delete-only update has no new clock. Verify the actual result, even for an empty page.
      if (pending ? docHasUpdate(read.doc, pending) : rootIds && verifyReplacement(read.doc, rootIds).success) {
        return { success: true, doc: read.doc };
      }
    } else {
      lastError = read.error ?? "read failed";
    }
  }
  return {
    success: false,
    unconfirmed: true,
    error: `Write unconfirmed: the update was sent but the server did not show it after ${attempts} checks${lastError ? ` (last read error: ${lastError})` : ""}. It may still have been applied; check the page before retrying.`,
  };
}

/**
 * Open the editor socket, sync, and send one update with `blocks`. Resolves once the update
 * has been handed to the socket; confirmation happens separately in confirmUpdate().
 */
async function sendContentUpdate(
  host: string,
  workspaceId: string,
  pageId: string,
  cookie: string,
  blocks: ContentBlock[],
  options: EditorWriteOptions,
  known: Uint8Array | undefined,
): Promise<WriteResult & { pending?: PendingUpdate; rootIds?: string[] }> {
  const { replace = true, timeout = 20000 } = options;
  const deadline = Date.now() + timeout;

  // Step 1: Get JWT
  let jwt: string;
  try {
    jwt = await getAuthToken(host, workspaceId, pageId, cookie, timeout);
  } catch (e) {
    checkCancelled();
    return { success: false, error: `JWT auth failed: ${publicErrorMessage(e)}` };
  }

  const ydoc = new Y.Doc();
  return new Promise((resolve) => {
    checkCancelled();
    const signal = requestSignal();
    const ws = editorSocket(host, workspaceId, pageId, cookie, jwt, ydoc);
    let resolved = false;
    let pending: PendingUpdate | undefined; // set once our update has been sent
    let rootIds: string[] | undefined; // top-level blocks a replace wrote
    const done = (result: WriteResult & { pending?: PendingUpdate; rootIds?: string[] }) => {
      if (resolved) return;
      resolved = true;
      signal?.removeEventListener("abort", cancel);
      clearTimeout(timeoutId);
      resolve(result);
      try { ws.close(); } catch { /* already closed */ }
    };
    // Once the update is on the wire, let confirmation decide instead of reporting failure.
    const doneAfterSend = () => done({ success: true, pending, rootIds });

    let sent = false; // the update is on the wire
    const cancel = () => done({ success: false, unconfirmed: sent, error: sent
      ? "Cancelled after the update was sent. Verify the page before retrying."
      : "Cancelled before sending the page update." });
    signal?.addEventListener("abort", cancel, { once: true });
    const timeoutId = setTimeout(() => (sent ? doneAfterSend() : done({ success: false, error: "Timeout" })), Math.max(1, deadline - Date.now()));

    ws.on("error", (e: Error) => (sent ? doneAfterSend() : done({ success: false, error: `WebSocket error: ${e.message}` })));
    ws.on("close", (code: number, reason: Buffer) => {
      if (resolved) return;
      if (sent) doneAfterSend();
      else done({ success: false, error: `Connection closed before sync (code=${code}, reason=${reason?.toString() || "none"})` });
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      done({ success: false, error: `WebSocket upgrade failed: HTTP ${res.statusCode} (text sync server may be down)` });
    });

    let wrote = false;
    onEditorUpdate(ws, ydoc, jwt, () => resolved || sent, (update, snapshot) => {
      if (wrote) return;
      applyYjsUpdate(ydoc, update);
      if (!snapshot) return;
      wrote = true;
      if (!editorVersions.accept(pageKey(host, workspaceId, pageId), ydoc, false)) {
        done(staleSnapshot);
        return;
      }
      const diff = composeUpdate(ydoc, known, () => {
        assertContentUnchanged(ydoc, options);
        if (replace) {
          assertReplaceableTables(ydoc);
          // Clear existing content from both structures
          const rch = ydoc.getArray<string>("rootChildren");
          const blk = ydoc.getMap("blocks");
          if (rch.length > 0) rch.delete(0, rch.length);
          blk.clear();
          // Also clear root.children if it exists (browser keeps it empty)
          const root = ydoc.getMap("root");
          const rootCh = root.get("children");
          if (rootCh instanceof Y.Array && rootCh.length > 0) rootCh.delete(0, rootCh.length);
        }
        // Ensure root.children exists (browser creates it, even if empty)
        const root = ydoc.getMap("root");
        if (!root.has("children")) {
          root.set("children", new Y.Array<string>());
        }
        encodeBlocks(ydoc, blocks);
      });
      if (replace) rootIds = ydoc.getArray<string>("rootChildren").toArray();

      sendEditorToken(ws, jwt);

      // Server expects V1 outbound update encoding (composeUpdate encodes V1)
      const clock = Y.decodeStateVector(Y.encodeStateVector(ydoc)).get(ydoc.clientID) ?? 0;
      // Deletes do not advance our clock. An intentional clear can carry only a delete set.
      const hasDeletes = Y.decodeUpdate(diff).ds.clients.size > 0;
      if (clock === 0 && !hasDeletes) {
        done({ success: true }); // nothing to write (e.g. an empty append)
        return;
      }
      // Inserts are confirmed through the state vector; delete-only updates by re-reading.
      if (clock > 0) pending = { clientId: ydoc.clientID, clock };
      sent = true;
      ws.send(Buffer.from(encodeSyncMessage(0x02, diff)), () => {
        // Handed to the socket; give the server a moment to process before closing.
        setTimeout(doneAfterSend, 300);
      });
    }, (error) => {
      if (sent) return doneAfterSend();
      done({ success: false, error: publicErrorMessage(error) });
    });
  });
}

/**
 * Read content from a Fusebase page via WebSocket sync.
 *
 * Connects to the Y.js sync server, receives the full document state,
 * and returns the decoded HTML and raw Y.Doc.
 *
 * @returns Object with html (decoded HTML string) and doc (synced Y.Doc)
 */
export async function readContentViaWebSocket(
  host: string,
  workspaceId: string,
  pageId: string,
  cookie: string,
  options: { timeout?: number } = {},
): Promise<EditorRead> {
  return retryOlderSnapshot("read", options.timeout ?? 15000, timeout =>
    readEditorSnapshot(host, workspaceId, pageId, cookie, timeout));
}

interface EditorRead {
  success: boolean;
  html?: string;
  doc?: Y.Doc;
  error?: string;
  stale?: boolean;
}

async function readEditorSnapshot(
  host: string, workspaceId: string, pageId: string, cookie: string, timeout: number,
): Promise<EditorRead> {
  const deadline = Date.now() + timeout;

  // Step 1: Get JWT
  let jwt: string;
  try {
    jwt = await getAuthToken(host, workspaceId, pageId, cookie, timeout);
  } catch (e) {
    checkCancelled();
    return { success: false, error: `JWT auth failed: ${publicErrorMessage(e)}` };
  }

  const ydoc = new Y.Doc();
  return new Promise((resolve) => {
    checkCancelled();
    const signal = requestSignal();
    const ws = editorSocket(host, workspaceId, pageId, cookie, jwt, ydoc);
    let resolved = false;
    let settleTimer: NodeJS.Timeout | null = null;
    const done = (result: EditorRead) => {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (resolved) return;
      resolved = true;
      signal?.removeEventListener("abort", cancel);
      clearTimeout(timeoutId);
      resolve(result);
      try { ws.close(); } catch { /* already closed */ }
    };
    const finish = () => {
      try {
        const html = decodeYDocToHtml(ydoc);
        done(editorVersions.accept(pageKey(host, workspaceId, pageId), ydoc)
          ? { success: true, html, doc: ydoc } : staleSnapshot);
      } catch (e) {
        done({ success: false, error: `Could not decode page content: ${(e as Error).message}` });
      }
    };

    const cancel = () => done({ success: false, error: "Editor read cancelled." });
    signal?.addEventListener("abort", cancel, { once: true });
    const timeoutId = setTimeout(() => done({ success: false, error: "Timeout" }), Math.max(1, deadline - Date.now()));

    ws.on("error", (e: Error) => done({ success: false, error: `WebSocket error: ${e.message}` }));
    ws.on("close", (code: number, reason: Buffer) => {
      if (!resolved) done({ success: false, error: `Connection closed (code=${code}${reason.length ? `, reason=${reason.toString()}` : ""})` });
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      done({ success: false, error: `WebSocket upgrade failed: HTTP ${res.statusCode}` });
    });

    onEditorUpdate(ws, ydoc, jwt, () => resolved, (update, snapshot) => {
      applyYjsUpdate(ydoc, update);
      // Wait for a full snapshot and allow trailing incremental updates to settle.
      if (snapshot || settleTimer) {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, 350);
      }
    }, (error) => {
      done({ success: false, error: `Could not decode page content: ${publicErrorMessage(error)}` });
    });
  });
}

/**
 * Append blocks to an existing FuseBase page without overwriting previous content.
 */
export async function appendContentViaWebSocket(
  host: string,
  workspaceId: string,
  noteId: string,
  cookie: string,
  blocks: ContentBlock[],
  options?: { timeout?: number },
): Promise<{ success: boolean; error?: string }> {
  return writeContentViaWebSocket(host, workspaceId, noteId, cookie, blocks, {
    replace: false,
    timeout: options?.timeout ?? 20000,
  });
}

