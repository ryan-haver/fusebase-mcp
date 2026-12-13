/** Read decoded response bytes incrementally. A compressed or chunked response may have no useful Content-Length. */
export async function consumeBody(res: Response, limit: number, message: string, onChunk: (bytes: Uint8Array) => void | Promise<void>) {
  const declared = Number(res.headers.get("content-length"));
  if (declared > limit && !res.headers.has("content-encoding")) {
    await res.body?.cancel().catch(() => {});
    throw new Error(message);
  }
  if (!res.body) return 0;
  const reader = res.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.byteLength;
      if (total > limit) throw new Error(message);
      await onChunk(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readBoundedText(res: Response, limit = 32 * 1024 * 1024): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  await consumeBody(res, limit, `FuseBase response exceeds ${limit} bytes. Reduce the requested page or export size.`, chunk => {
    text += decoder.decode(chunk, { stream: true });
  });
  return text + decoder.decode();
}
