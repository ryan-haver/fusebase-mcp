# Page content and files

Use the workspace and page IDs returned by FuseBase. Examples show tool arguments. Replace sample IDs and read the existing content before writing.

## Find the page

Start with `list_workspaces`. For `search_pages` with a Gate connection, try a keyword search.

```json
{"workspaceId":"workspace-id","query":"onboarding","match":"text","limit":10}
```

Full-text results are ranked and limited to the top matches. Choose `match: "tag"` for an exact workspace tag. For a web session, use `match: "title"`. A title search checks a bounded section of the listing per call, so follow `nextOffset` even when the current page has zero matches. Gate's `list_pages` defaults to the default folder. Use `list_folders` to navigate other folders.

## Read a long page

For `get_page_content`, start with a small chunk.

```json
{"workspaceId":"workspace-id","pageId":"page-id","format":"markdown","maxLength":6000}
```

1. Keep the exact text in `content[0].text`. Preserve all spaces and line breaks.
2. Read `structuredContent` for `format`, `contentVersion`, `totalLength`, `offset`, `nextOffset` and `contentHash`. Paged and v3 responses also include a second text block of JSON metadata.
3. For each subsequent call keep the same format and version, pass the previous `nextOffset` as `offset` and send the same `contentHash`. Stop at `null`. Concatenate only the first text blocks.
4. On a hash mismatch discard the partial assembly and restart at offset zero without a hash.

Offsets count Unicode code points. The hash is lowercase SHA-256 over the complete UTF-8 representation before slicing. It depends on the chosen format. The server reads the full document upstream for each call. Pagination controls the size sent to the MCP client.

## Append without replacing

Classic pages use `contentVersion: "v2"` by default. For `append_page_content`, supply either `markdown` or `blocks`. For example, with a web session the following creates a heading, a hint and a checklist.

```json
{
  "workspaceId": "workspace-id",
  "pageId": "page-id",
  "markdown": "## Launch review\n\n> [!TIP]\n> Ask the owner to verify the figures.\n\n- [ ] Confirm totals\n- [x] Send draft"
}
```

The web editor converts Markdown to native blocks. On a token-only connection, classic page creation and appends now render Markdown into escaped HTML for Gate's importer. It may simplify layout or styling. Raw HTML in the Markdown is treated as text. For literal Markdown source, add `"gateFormat": "text"` to the request. Omit `gateFormat` on a web session or a v3 page.

To keep a template as literal text on a classic page with a Gate token, call `append_page_content` with these arguments.

```json
{"workspaceId":"workspace-id","pageId":"page-id","markdown":"# Template heading","gateFormat":"text"}
```

For precise native layout, use web-session blocks. Classic reads default to HTML. A Gate-only read supplies Markdown, which the server wraps as escaped text in a `pre` element if the client requests HTML.

`create_page` takes `title`, `workspaceId`, optional `folderId` and optional content. Classic page creation and the first write are separate operations. On an error containing `id` and `contentWritten: false`, inspect that page before retrying. Creating it again may produce a duplicate.

## Add an inline table

With a web session pass structured blocks to `append_page_content`. This table lives inside a page. To manage a table with reusable views and relations, use [database tools](TOKEN-ROUTES.md#dashboards) instead.

```json
{
  "workspaceId": "workspace-id",
  "pageId": "page-id",
  "blocks": [
    {
      "type": "heading",
      "level": 2,
      "children": [{"text":"Readiness"}]
    },
    {
      "type": "table",
      "columns": [
        {"text":"Stream","type":"text"},
        {"text":"Complete","type":"progress"},
        {"text":"Reviewed","type":"checkbox"}
      ],
      "rows": [
        {"cells":[
          {"cellType":"text","children":[{"text":"Docs","bold":true}]},
          {"cellType":"progress","progress":75},
          {"cellType":"checkbox","checked":false}
        ]}
      ]
    }
  ]
}
```

Classic blocks include paragraphs, headings (levels 1–3), hints, blockquotes, dividers, lists, checklists, code, toggles, collapsible headings, tables, grids, images, files, bookmarks and embeds. Supply inline text as `children` segments. Tables allow `null` for an empty cell. See the [block types](https://github.com/ryan-haver/fusebase-mcp/blob/master/src/content-schema.ts) and [runtime validation](https://github.com/ryan-haver/fusebase-mcp/blob/master/src/content-validation.ts).

For a merged cell, set positive integer `colspan` and `rowspan` values on its top-left cell. Supply `null` at each covered position. Merges must stay within the table and cannot overlap or cross an attachment column. Markdown shows blank positions in place of covered cells and cannot preserve the native merge on replacement.

### Attachments in classic tables

An attachment column can have empty cells (`null`). The writer rejects populated attachment cells before creating, appending to, or replacing a page, including inside nested tables. Use a separate `file` block with the uploaded `fileId` or [add the attachment in the FuseBase editor](https://thefusebase.com/guides/basics/images/).

When replacing a classic page, the editor connection checks the original document for attachment cells, including hidden rows. Replacement also stops if column references are missing or a partial attachment table prevents a reliable check. Use `append_page_content` to keep the original table. A rendered `[Attachment]` is a placeholder and carries no file reference. See the [native example needed for write support](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TESTING.md#native-inline-table-attachment-example).

## Replace a classic page

**`update_page_content` replaces the full document by default.** Use `append_page_content` for additions. Reading Markdown can lose rich layout or embedded data. Review what will be lost before replacing.

With a web session, get a fresh `contentHash` from `get_page_content` and provide it as `expectedContentHash`. Use the same `hashFormat` as the read (default `html`). For example, replace the illustrative hash below with the real value.

```json
{
  "workspaceId":"workspace-id",
  "pageId":"page-id",
  "replace":true,
  "hashFormat":"markdown",
  "expectedContentHash":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "markdown":"## Launch review\n\nAll figures verified."
}
```

A fresh editor connection can land on a replica that has missed an earlier edit. For up to five minutes after a read or confirmed write, the server compares Yjs revision counters and deletion ranges before returning another editor snapshot or sending an edit. It retries older snapshots within the request timeout. If the replica still lags, re-read the page before editing. A retry never resends an edit.

This check uses a bounded, in-memory history of 200 pages and 50,000 counters and deletion ranges per server process. A new process has no history. Keep reads and writes on the same server and verify the result after editing.

The editor compares the hash against synchronized content before writing. Another client may edit concurrently. The check cannot guarantee an atomic replacement. If the result is unconfirmed or reports a conflict, re-read the page, reconcile both edits and verify the final result. An empty replacement requires `allowEmpty: true`.

## Native Markdown v3

Use `contentVersion: "markdown_v3"` consistently on `create_page`, `get_page_content`, `append_page_content` and `update_page_content` for a native Markdown note. This requires the corresponding Gate operations on your account. See [availability](TOKEN-ROUTES.md#gate). Never assume the version from the presence of Markdown text alone.

Read using `get_page_content` with `contentVersion: "markdown_v3"`. The default format is Markdown. To preview a full replacement, copy the returned `revision` into `update_page_content`, replacing the sample value.

```json
{
  "workspaceId":"workspace-id",
  "pageId":"page-id",
  "contentVersion":"markdown_v3",
  "revision":7,
  "markdown":"# Next actions\n\nSend the approved draft."
}
```

The preview is local. It returns the target, supplied revision, UTF-8 byte count, SHA-256 of the proposed Markdown and whether the page would be cleared. It does not check current access or contact Gate. Expect `confirmationRequired: true` and `contentWritten: false`.

Show the user the target and proposed changes. After explicit approval, repeat the exact request with `"confirm": true`. A client may also prompt for review under the [server policy](MCP-V2.md). Check `contentWritten: true` and verify the new revision with a fresh read. Clearing a page also requires `allowEmpty: true`.

After a conflict, read again, merge the changes and preview the revised draft for approval. Never replay a write after an ambiguous timeout without checking the page. For an append, omit `confirm` and include the revision when the edit depends on the current text. V3 accepts Markdown only. The server never silently converts a failed v3 write into a classic edit.

## Files and attachments

- For files alongside pages, use `list_folder_files` and `download_folder_file` with Gate.
- For files embedded in a note, use `get_page_attachments` and `download_attachment` with a web session. Supply the original filename. `upload_file` accepts base64 (up to 32 MiB decoded, subject to smaller transport limits).
- Inline downloads are limited to 10 MiB. Both download tools return a SHA-256 digest and accept `expectedSha256`. Validate the digest against a trusted value when available.
- For large attachments on a trusted local server, use `saveToDisk: true`. Files are staged under `FUSEBASE_DOWNLOAD_DIR` (default `data/downloads`) and limited to 512 MiB. Use a unique path or explicitly opt into `overwrite: true`. The path is on the MCP host. Standard HTTP policy disables disk output.

### Attach a stored file through Gate

Use `attach_gate_file` with a stored file ID from Gate. First check that the file belongs on this page and that its sharing settings suit the audience. The default HTTP policy excludes this tool.

```json
{
  "workspaceId": "workspace-id",
  "pageId": "page-id",
  "storedFileUUID": "3e79545a-a251-4a01-b10e-e3514e60c3b0"
}
```

Use `contentVersion: "markdown_v3"` and optional `alt` for a native Markdown note if Gate advertises `addWorkspaceMarkdownNoteAttachment`. A classic page uses `addWorkspaceNoteAttachment`.

**New Gate uploads are public, even when the page is private.** Never send confidential bytes. Only after approval for public hosting, replace `storedFileUUID` with an `upload` object containing `filename`, standard base64 `content`, optional `mime` and `confirmPublic: true`. The decoded limit is 32 MiB. The transport can impose a smaller request limit.

Uploading and attaching are separate writes. If the tool reports an unconfirmed attachment, check the page first. Reuse the returned `storedFileUUID` if the file is missing from the page. If upload completion is uncertain, check the stored files before uploading again.
