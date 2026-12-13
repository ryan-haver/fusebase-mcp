import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerContext } from "@modelcontextprotocol/server";

export type RequestExtra = ServerContext;
type RequestContext = {
  signal: AbortSignal;
  progress?: (message: string, force: boolean) => void;
};
const current = new AsyncLocalStorage<RequestContext>();

/** A connection or identity lookup may be shared by several callers. No single request owns it. */
export function sharedOperation<T>(work: () => T): T {
  return current.exit(work);
}

export function requestSignal() {
  return current.getStore()?.signal;
}

export function checkCancelled(): void {
  if (requestSignal()?.aborted) throw new Error("Request cancelled. Verify any operation already sent before retrying.");
}

export function requestTimeout(ms: number, external?: AbortSignal | null) {
  checkCancelled();
  const signals = [AbortSignal.timeout(ms)];
  const signal = requestSignal();
  if (signal) signals.push(signal);
  if (external) signals.push(external);
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

export function waitForRequest(ms: number) {
  checkCancelled();
  const signal = requestSignal();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new Error("Request cancelled. Verify any operation already sent before retrying."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

/** Only fixed status messages belong here. Progress notifications can reach shared client logs. */
export function reportProgress(message: string) {
  current.getStore()?.progress?.(message, false);
}

export function withRequest<T>(request: RequestExtra | undefined, work: () => Promise<T>): Promise<T> {
  const extra = request?.mcpReq;
  if (!extra?.signal) return work();
  const context: RequestContext = { signal: extra.signal };
  const progressToken = extra._meta?.progressToken;
  if (progressToken !== undefined) {
    let steps = 0;
    let last = -Infinity;
    context.progress = (message, force) => {
      const now = performance.now();
      if (extra.signal.aborted || (!force && now - last < 250)) return;
      last = now;
      // Progress delivery is best effort. It cannot change the result of a completed operation.
      try {
        void extra.notify({
          method: "notifications/progress", params: { progressToken, progress: steps++, message },
        }).catch(() => {});
      } catch { /* the requesting transport closed */ }
    };
  }
  return current.run(context, async () => {
    context.progress?.("Starting FuseBase operation", true);
    try { return await work(); }
    finally {
      context.progress?.("Finishing FuseBase operation", true);
      context.progress = undefined;
    }
  });
}
