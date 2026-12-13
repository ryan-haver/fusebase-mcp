/** The Gate multipart endpoint creates a public file. The existing web upload path never uses this flow. */
import { z } from "zod";
import { createHash } from "node:crypto";
import { decodeUpload } from "./attachments.js";
import { gatePayload, type FusebaseGateBridge } from "./gate-bridge.js";
import { verifyNoteWorkspace } from "./gate-notes.js";
import { checkCancelled, reportProgress, requestTimeout } from "./request-context.js";
import { publicErrorMessage } from "./error-redaction.js";

const id = z.string().trim().min(1);
const start = z.object({
  uploadId: id, tempStoredfileName: id, method: z.literal("PUT"), partSize: z.number().int().nonnegative(),
  headers: z.record(z.string(), z.string()), uploadUrl: z.string(), partsUrls: z.array(z.string()),
});
const finished = z.object({
  storedFileCreated: z.literal(true), committed: z.literal(true), storedFileUUID: id,
  size: z.number().int().positive(), partCount: z.number().int().positive(),
});
const attachment = z.object({
  storedFileUUID: id, globalId: id, displayName: z.string(), type: id, mime: z.string().nullish(),
  size: z.number().int().nonnegative(), inList: z.boolean(),
});
const markdownResponse = z.object({
  url: id, markdown: z.string(), note: z.object({ globalId: id, revision: z.number().int().nonnegative() }),
});
const operations = ["startMultipartFileUpload", "completeMultipartFileUpload"];
type Gate = Pick<FusebaseGateBridge, "toolCall" | "toolsList">;
type Upload = { filename: string; mime: string; content: string; confirmPublic: true };
type Input = {
  workspaceId: string; pageId: string; contentVersion: "v2" | "markdown_v3"; alt?: string;
  storedFileUUID?: string; upload?: Upload;
};

function partEndpoints(plan: z.infer<typeof start>, size: number) {
  const count = plan.partSize ? Math.ceil(size / plan.partSize) : 1;
  const urls = plan.partsUrls.length ? plan.partsUrls : [plan.uploadUrl];
  if (count > 100 || count !== urls.length || new Set(urls).size !== urls.length) {
    throw new Error("Gate returned an inconsistent multipart plan. No file bytes were sent.");
  }
  // Gate currently supplies no custom headers for multipart PUTs. Never copy an authorization header.
  if (Object.keys(plan.headers).some(name => name.toLowerCase() !== "content-type")) {
    throw new Error("Unsupported headers for a Gate file upload. No file bytes were sent.");
  }
  return urls.map(value => {
    const url = URL.parse(value);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) {
      throw new Error("Gate returned an invalid file upload endpoint. No file bytes were sent.");
    }
    return url;
  });
}

async function putPart(endpoint: URL, headers: Record<string, string>, bytes: Uint8Array) {
  checkCancelled();
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "PUT", credentials: "omit", redirect: "error", headers,
      body: new Uint8Array(bytes), signal: requestTimeout(120_000),
    });
  } catch {
    throw new Error("Direct file transfer failed. The upload was not finalized.");
  }
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw new Error(`Gate file transfer returned HTTP ${response.status}. The upload was not finalized.`);
  const etag = response.headers.get("etag")?.trim().replace(/^"([^"]+)"$/, "$1");
  if (!etag || etag.includes('"')) throw new Error("Missing or invalid file part ETag. The upload was not finalized.");
  return etag;
}

async function publicUpload(bridge: Gate, orgId: string, file: Upload, bytes: Buffer) {
  const { filename, mime: contentType } = file;
  const raw = await bridge.toolCall("startMultipartFileUpload", {
    orgId, body: { filename, size: bytes.length, contentType },
  }, "gate", { applyDefaults: false });
  const plan = start.safeParse(gatePayload(raw));
  if (!plan.success) throw new Error("Invalid Gate file upload plan. No bytes were sent.");
  const { uploadId, tempStoredfileName, partSize, headers } = plan.data;
  const endpoints = partEndpoints(plan.data, bytes.length);
  const parts = [];
  for (const [i, endpoint] of endpoints.entries()) {
    reportProgress("Uploading a public file part");
    const part = partSize ? bytes.subarray(i * partSize, (i + 1) * partSize) : bytes;
    parts.push({ partNumber: i + 1, etag: await putPart(endpoint, headers, part) });
  }
  checkCancelled();
  const result = await bridge.toolCall("completeMultipartFileUpload", {
    orgId, uploadId, body: { tempStoredfileName, parts, contentType, saveStoredFile: true },
  }, "gate", { applyDefaults: false }).catch(() => {
    throw new Error("Public upload completion unconfirmed. Verify stored files before retrying. No page attachment was requested.");
  });
  const saved = finished.safeParse(gatePayload(result));
  if (!saved.success || saved.data.size !== bytes.length || saved.data.partCount !== parts.length) {
    throw new Error("Could not verify the public upload. Inspect stored files before retrying. No page attachment was requested.");
  }
  return { storedFileUUID: saved.data.storedFileUUID, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function attachGateFile(bridge: Gate, orgId: string, input: Input) {
  const { workspaceId, pageId, contentVersion, alt, upload } = input;
  const v3 = contentVersion === "markdown_v3";
  if (Boolean(input.storedFileUUID) === Boolean(upload)) throw new Error("Choose one of storedFileUUID or upload.");
  if (alt !== undefined && !v3) throw new Error("Alternative text requires a native markdown_v3 note.");
  const target = { orgId, workspaceId, noteId: pageId };
  const operation = v3 ? "addWorkspaceMarkdownNoteAttachment" : "addWorkspaceNoteAttachment";
  let stored: Awaited<ReturnType<typeof publicUpload>> | undefined;
  if (upload) {
    if (upload.confirmPublic !== true) throw new Error("Gate uploads create public files. Confirm exposure first.");
    const bytes = decodeUpload(upload.content, upload.filename);
    const getNote = v3 ? "getWorkspaceMarkdownNote" : "getWorkspaceNote";
    const available = new Set((await bridge.toolsList("gate")).map(tool => tool.name));
    const missing = [operation, getNote, ...operations].filter(name => !available.has(name));
    if (missing.length) throw new Error(`Gate operations unavailable: ${missing.join(", ")}. No file uploaded.`);
    const raw = await bridge.toolCall(getNote, target, "gate", { applyDefaults: false });
    verifyNoteWorkspace(raw, workspaceId);
    const note = gatePayload(gatePayload(raw).note);
    if (note.globalId !== pageId || typeof note[v3 ? "markdown" : "md"] !== "string") {
      throw new Error("Could not verify the destination page and content version. No file uploaded.");
    }
    stored = await publicUpload(bridge, orgId, upload, bytes);
  }
  const storedFileUUID = stored?.storedFileUUID ?? input.storedFileUUID!;
  const receipt = {
    workspaceId, pageId, contentVersion, storedFileUUID,
    ...(stored ? { uploadedPublicly: true, sha256: stored.sha256, size: stored.size } : {}),
  };
  try {
    checkCancelled();
    reportProgress("Attaching the stored file to the page");
    const result = await bridge.toolCall(operation, {
      ...target, body: { storedFileUUID, ...(alt !== undefined ? { alt } : {}) },
    }, "gate", { applyDefaults: false });
    verifyNoteWorkspace(result, workspaceId);
    const payload = gatePayload(result);
    const saved = attachment.safeParse(payload.attachment);
    if (!saved.success || saved.data.storedFileUUID !== storedFileUUID || (stored && stored.size !== saved.data.size)) {
      throw new Error("Gate did not confirm the requested file.");
    }
    const { globalId: attachmentId, displayName, mime, type, size } = saved.data;
    const complete = { ...receipt, success: true as const, attachmentId, displayName, mime, type, size };
    if (!v3) return complete;
    const revision = markdownResponse.safeParse(payload);
    if (!revision.success || revision.data.note.globalId !== pageId) throw new Error("Gate did not confirm the expected note revision.");
    return { ...complete, revision: revision.data.note.revision, markdown: revision.data.markdown, url: revision.data.url };
  } catch (error) {
    return {
      ...receipt, success: false as const, error: publicErrorMessage(error),
      recovery: "Attachment unconfirmed. Inspect the page before retrying. If absent, reuse storedFileUUID without uploading again.",
    };
  }
}
