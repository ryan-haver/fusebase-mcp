import { checkCancelled, requestSignal, sharedOperation, waitForRequest } from "./request-context.js";

// Limit starts of web requests per tenant host across client instances. Never wait for a
// response here. Slow downloads must not block other calls after their start interval.
const intervalMs = 200;
type Lane = { next: number; queue: Set<() => void>; idle?: NodeJS.Timeout };
const lanes = new Map<string, Lane>();

function turn(lane: Lane) {
  const signal = requestSignal();
  return new Promise<void>((resolve, reject) => {
    const ready = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      lane.queue.delete(ready);
      reject(new Error("Request cancelled before dispatch."));
    };
    signal?.addEventListener("abort", cancel, { once: true });
    lane.queue.add(ready);
  });
}

export async function dispatchWebRequest(host: string, start: () => Promise<Response>): Promise<Response> {
  checkCancelled();
  const key = host.toLowerCase();
  let lane = lanes.get(key);
  if (!lane) {
    lane = { next: 0, queue: new Set() };
    lanes.set(key, lane);
  } else if (lane.idle) {
    clearTimeout(lane.idle);
    lane.idle = undefined;
  } else {
    await turn(lane);
  }

  try {
    // A timer can fire early, or the event loop can resume after several missed intervals.
    // Recheck the monotonic clock and advance from the actual start, never a planned slot.
    while (true) {
      const remaining = lane.next - performance.now();
      if (remaining <= 0) break;
      await waitForRequest(Math.ceil(remaining));
    }
    checkCancelled();
    const response = start();
    lane.next = performance.now() + intervalMs;
    return response;
  } finally {
    const next = lane.queue.values().next().value;
    if (next) {
      lane.queue.delete(next);
      next();
    } else {
      // Do not retain a completed request context for the idle interval.
      lane.idle = sharedOperation(() => setTimeout(() => lanes.delete(key), intervalMs + 1).unref());
    }
  }
}
