import { checkCancelled } from "./request-context.js";

/** Serialize only operations that modify the same object. Scope the map to a single resource type. */
export function keyedWriteLock() {
  const pending = new Map<string, Promise<unknown>>();
  return async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    checkCancelled();
    const previous = pending.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => {
      checkCancelled();
      return work();
    });
    pending.set(key, run);
    try { return await run; }
    finally {
      if (pending.get(key) === run) pending.delete(key);
    }
  };
}
