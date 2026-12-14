import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { decodeUpload, receiveAttachment, resolveDownloadPath } from "../../src/attachments.js";
import { readBoundedText } from "../../src/response-body.js";
import { rm } from "node:fs/promises";

afterEach(() => vi.unstubAllEnvs());

async function destination() {
  const root = await mkdtemp(path.join(tmpdir(), "fb-download-test-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  vi.stubEnv("FUSEBASE_DOWNLOAD_DIR", path.join(root, "files"));
  return resolveDownloadPath("report.txt", "reports/report.txt");
}

describe("file transfers", () => {
  it("accepts standard padded and unpadded base64", () => {
    expect(decodeUpload("TQ==", "my report.csv").toString()).toBe("M");
    expect(decodeUpload("TQ", "my report.csv").toString()).toBe("M");
  });
  it.each(["", "?", "QQ=", "QQ==!", "AA==\n", "data:text/plain;base64,QQ==", "A", "AAAA="])("rejects invalid base64 %j", content => {
    expect(() => decodeUpload(content, "report.bin")).toThrow(/base64/);
  });
  it.each(["..", "../report", "a\\x.bin", "report.txt:notes", " .", "b\n.txt", "aux.csv"])("rejects invalid upload names %j", name => {
    expect(() => decodeUpload("QQ==", name)).toThrow(/file name/);
  });
  it("rejects oversized base64 at and beyond the maximum encoded length", () => {
    // At this length, omitting the last padding character allows one extra decoded byte.
    const maxEncoded = Math.ceil((32 * 1024 * 1024) / 3) * 4;
    for (const length of [maxEncoded, maxEncoded + 4]) {
      expect(() => decodeUpload("A".repeat(length), "report.bin")).toThrow(/32 MiB/);
    }
  });
  it("returns the decoded byte count, MIME type and SHA-256 digest", async () => {
    const result = await receiveAttachment(new Response("🕊", { headers: { "content-type": "TEXT/plain; charset=utf-8" } }));
    expect(result).toEqual({
      size: 4, mime: "text/plain", sha256: createHash("sha256").update("🕊").digest("hex"),
      base64: Buffer.from("🕊").toString("base64"),
    });
  });
  it("bounds a chunked transfer and cancels it when the inline limit is exceeded", async () => {
    const cancel = vi.fn();
    const block = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { sent++; controller.enqueue(block); },
      cancel,
    });
    await expect(receiveAttachment(new Response(body))).rejects.toThrow(/10 MiB/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(sent).toBeLessThanOrEqual(12);
  });
  it("checks the size of the decoded response independently of compression", async () => {
    const compressed = () => new Response("hello", { headers: { "content-length": "2", "content-encoding": "gzip" } });
    await expect(readBoundedText(compressed(), 4)).rejects.toThrow(/exceeds/);
    expect(await readBoundedText(compressed(), 5)).toBe("hello");
    await expect(receiveAttachment(new Response("short", { headers: { "content-length": "8" } }))).rejects.toThrow(/size/);
  });
  it("preserves an existing file until verified replacement and cleans staging files", async () => {
    const toFile = await destination();
    await mkdir(path.dirname(toFile), { recursive: true });
    await writeFile(toFile, "original");
    await expect(receiveAttachment(new Response("new"), { toFile })).rejects.toThrow(/already exists/);
    await expect(receiveAttachment(new Response("new"), { toFile, overwrite: true, expectedSha256: "f".repeat(64) }))
      .rejects.toThrow(/SHA-256/);
    expect(await readFile(toFile, "utf8")).toBe("original");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from("partial")); },
      pull(controller) { controller.error(new Error("interrupted")); },
    });
    await expect(receiveAttachment(new Response(stream), { toFile, overwrite: true })).rejects.toThrow(/interrupted/);
    expect(await readFile(toFile, "utf8")).toBe("original");
    expect(await readdir(path.dirname(toFile))).toEqual(["report.txt"]);
    const expectedSha256 = createHash("sha256").update("new").digest("hex");
    const result = await receiveAttachment(new Response("new"), { toFile, overwrite: true, expectedSha256 });
    expect(result).toMatchObject({ size: 3, base64: "", savedPath: toFile, sha256: expectedSha256 });
    expect(await readFile(toFile, "utf8")).toBe("new");
    expect(await readdir(path.dirname(toFile))).toEqual(["report.txt"]);
  });
  it("publishes exactly one of two racing downloads with the same destination", async () => {
    const toFile = await destination();
    const results = await Promise.allSettled(["first", "second"].map(body => receiveAttachment(new Response(body), { toFile })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(["first", "second"]).toContain(await readFile(toFile, "utf8"));
    expect(await readdir(path.dirname(toFile))).toEqual(["report.txt"]);
  });
  it("never creates directories through links below the configured folder", async () => {
    const toFile = await destination();
    const root = path.dirname(path.dirname(toFile));
    const other = path.join(path.dirname(root), "other");
    await mkdir(root);
    await mkdir(other);
    await symlink(other, path.join(root, "reports"), process.platform === "win32" ? "junction" : "dir");
    await expect(receiveAttachment(new Response("new"), { toFile: path.join(root, "reports", "nested", "x") })).rejects.toThrow(/without links/);
    expect(await readdir(other)).toEqual([]);
  });
});
