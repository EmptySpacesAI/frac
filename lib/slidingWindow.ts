import { createHash } from "node:crypto";

const MAX_KEYS = 100_000;

/**
 * Counts events per key over a sliding window, in this process's memory:
 * a restart forgetting the counts is fine, and a host running several copies
 * of the app allows each of them `max`. Keys whose
 * window has emptied are forgotten once there are many, at most once a
 * minute, so a spray of made-up keys can't make every count walk the map.
 *
 * Keys come from requests (an email address), so they are kept as a hash, not
 * as sent, and the map has a ceiling: a stranger posting 10 MB "addresses" at
 * sign-in once grew it by the megabyte until the task ran out of memory
 * (R-C1). Past MAX_KEYS the oldest key is forgotten first — a count lost
 * under a flood, never the task.
 */
export function slidingWindow(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  let lastPrune = 0;

  const id = (key: string) => createHash("sha256").update(key).digest("base64url");

  function live(k: string, now: number): number[] {
    return (hits.get(k) ?? []).filter((t) => now - t < windowMs);
  }

  // Map order is insertion order: re-inserting on every write keeps the
  // oldest-written key first, for the ceiling to drop.
  function store(k: string, times: number[], now: number): void {
    hits.delete(k);
    if (times.length > 0) hits.set(k, times);
    if (hits.size > 10_000 && now - lastPrune > 60_000) {
      lastPrune = now;
      for (const [key, v] of hits) if (v.every((t) => now - t >= windowMs)) hits.delete(key);
    }
    while (hits.size > MAX_KEYS) hits.delete(hits.keys().next().value as string);
  }

  return {
    /** Counts one for `key` if it has room; false, counting nothing, if not. */
    take(key: string): boolean {
      const now = Date.now();
      const k = id(key);
      const times = live(k, now);
      if (times.length >= max) return false;
      store(k, [...times, now], now);
      return true;
    },
    /** Takes back the latest count — for something counted that didn't happen. */
    refund(key: string): void {
      const now = Date.now();
      const k = id(key);
      const times = live(k, now);
      times.pop();
      store(k, times, now);
    },
    clear(key: string): void {
      hits.delete(id(key));
    },
  };
}
