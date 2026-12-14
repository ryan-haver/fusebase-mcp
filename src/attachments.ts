import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { getDataDir } from "./crypto.js";
import { requestTimeout } from "./request-context.js";
import { gatePayload, type FusebaseGateBridge } from "./gate-bridge.js";
import { z } from "zod";
import { consumeBody } from "./response-body.js";

const INLINE_BYTES = 10 * 1024 * 1024;
const UPLOAD_BYTES = 32 * 1024 * 1024;
const DISK_BYTES = 512 * 1024 * 1024;

export function downloadRoot(): string {
  return path.resolve(process.env.FUSEBASE_DOWNLOAD_DIR || path.join(getDataDir(), "downloads"));
}

function validFilename(name: string): boolean {
  return Boolean(name.trim()) && !/[\\/<>:"|?*]/.test(name) &&
    !Array.from(name).some(ch => ch.charCodeAt(0) < 32) && !/[. ]$/.test(name) &&
    !/^(?:com[1-9]|lpt[1-9]|nul|prn|aux|con)(?:\.|$)/i.test(name);
}

/** Destination paths are relative to a single operator-selected directory. */
export function resolveDownloadPath(filename: string, outputPath?: string): string {
  const root = downloadRoot();
  const target = path.resolve(root, outputPath ?? path.basename(filename.replaceAll("\\", "/")));
  const relative = path.relative(root, target);
  if (!relative || path.isAbsolute(relative) || !relative.split(path.sep).every(validFilename)) {
    throw new Error("Use a valid file name or path inside the download directory. Configure it with FUSEBASE_DOWNLOAD_DIR.");
  }
  return target;
}

export function decodeUpload(content: string, filename: string): Buffer {
  if (!validFilename(filename)) throw new Error("Provide a file name with no folder path or reserved characters.");
  // Check the number of data characters before allocating the decoded buffer.
  // Each symbol contributes six bits. At the limit, padding changes the decoded size.
  const padding = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
  if (content.length - padding > Math.ceil(UPLOAD_BYTES * 8 / 6)) throw new Error("Upload exceeds the 32 MiB limit.");
  // Buffer.from silently skips invalid characters. Check the canonical bytes before contacting FuseBase.
  const bytes = Buffer.from(content, "base64");
  const canonical = bytes.toString("base64");
  if (!content || (padding ? canonical !== content : canonical.replace(/=+$/, "") !== content)) {
    throw new Error("Provide valid base64 content without a data URL prefix, whitespace or extra padding.");
  }
  return bytes;
}

/** Walk the parent components individually. Never create a directory through a link. */
async function downloadDestination(toFile: string, overwrite: boolean): Promise<string> {
  const target = resolveDownloadPath("", toFile);
  const root = downloadRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  let parent = await realpath(root);
  for (const part of path.relative(root, target).split(path.sep).slice(0, -1)) {
    parent = path.join(parent, part);
    try { await mkdir(parent, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = await lstat(parent);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Download folders must be ordinary directories without links.");
  }
  const destination = path.join(parent, path.basename(target));
  const existing = await lstat(destination).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error("Destination must be a regular file.");
  if (existing && !overwrite) throw new Error("File already exists. Choose a different outputPath or explicitly set overwrite=true.");
  return destination;
}

export interface DownloadOptions {
  toFile?: string;
  overwrite?: boolean;
  expectedSha256?: string;
  expectedSize?: number;
}

const gateFile = z.object({
  orgId: z.string().optional(), workspaceId: z.string().optional(), fileId: z.string().optional(),
  fileName: z.string().min(1), size: z.number().int().nonnegative(),
  expiresAt: z.number().positive(), url: z.string().url(), mimeType: z.string().nullish(),
});

/** Gate links are short-lived bearer URLs. Only the file content and verified metadata leave this function. */
export async function downloadWorkspaceFile(
  bridge: Pick<FusebaseGateBridge, "toolCall">, orgId: string, workspaceId: string, fileId: string,
  expectedSha256?: string,
) {
  const response = await bridge.toolCall("getWorkspaceFileLink", { orgId, workspaceId, fileId }, "gate", { applyDefaults: false });
  const parsed = gateFile.safeParse(gatePayload(response));
  if (!parsed.success) throw new Error("Gate did not return complete file metadata.");
  const { url, fileName, size, expiresAt } = parsed.data;
  if ((parsed.data.orgId !== undefined && parsed.data.orgId !== orgId) ||
      (parsed.data.workspaceId !== undefined && workspaceId !== "default" && parsed.data.workspaceId !== workspaceId) ||
      (parsed.data.fileId !== undefined && parsed.data.fileId !== fileId)) {
    throw new Error("Gate returned a different file or workspace. Refresh the file listing before proceeding.");
  }
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || expiresAt * 1000 <= Date.now()) {
    throw new Error("The file link from Gate is invalid or expired. Check the file ID and request the file again.");
  }
  if (size > INLINE_BYTES) throw new Error("This file exceeds the 10 MiB inline limit. Download it from the FuseBase workspace.");
  // No session, token or custom client headers go to the file service.
  let res: Response;
  try {
    res = await fetch(endpoint, { credentials: "omit", redirect: "error", signal: requestTimeout(120000) });
  } catch {
    throw new Error("Workspace file download failed. Check network access to the FuseBase file service.");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Workspace file download failed with HTTP ${res.status}. Verify file access and request the file again.`);
  }
  const result = await receiveAttachment(res, { expectedSha256, expectedSize: size });
  return { fileName, result };
}

export async function receiveAttachment(res: Response, options: DownloadOptions = {}) {
  const hash = createHash("sha256");
  const mime = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "application/octet-stream";
  const check = (size: number) => {
    const length = res.headers.get("content-length");
    if (length !== null && !res.headers.get("content-encoding") && Number(length) !== size) {
      throw new Error("Attachment size differs from Content-Length. Download was discarded.");
    }
    const sha256 = hash.digest("hex");
    if (options.expectedSha256 && options.expectedSha256.toLowerCase() !== sha256) {
      throw new Error("SHA-256 mismatch. Download was discarded.");
    }
    if (options.expectedSize !== undefined && options.expectedSize !== size) {
      throw new Error("Downloaded file differs from the size reported by Gate. Download was discarded.");
    }
    return { sha256, mime, size };
  };
  if (!res.body) throw new Error("Download failed. The response has no file body.");
  if (!options.toFile) {
    const chunks: Uint8Array[] = [];
    const size = await consumeBody(res, INLINE_BYTES, "Attachment exceeds the 10 MiB inline limit. Use saveToDisk=true.", bytes => {
      hash.update(bytes);
      chunks.push(bytes);
    });
    return { ...check(size), base64: Buffer.concat(chunks, size).toString("base64") };
  }

  // Stage in the same directory for an atomic publish. Never truncate an existing file on a failed transfer.
  try {
    const destination = await downloadDestination(options.toFile, options.overwrite === true);
    const temp = path.join(path.dirname(destination), `.fusebase-${randomUUID()}.part`);
    const file = await open(temp, "wx", 0o600);
    let moved = false;
    try {
      let size: number;
      try {
        size = await consumeBody(res, DISK_BYTES, "Attachment exceeds the 512 MiB disk download limit.", async bytes => {
          hash.update(bytes);
          await file.writeFile(bytes);
        });
        await file.sync();
      } finally {
        await file.close();
      }
      const metadata = check(size);
      if (options.overwrite) {
        await rename(temp, destination);
        moved = true;
      } else {
        // Atomic create-if-absent even if two sessions pick the same destination.
        await link(temp, destination);
      }
      return { ...metadata, base64: "", savedPath: options.toFile };
    } finally {
      if (!moved) await unlink(temp);
    }
  } catch (error) {
    if (!res.bodyUsed) await res.body.cancel().catch(() => {});
    throw error;
  }
}
