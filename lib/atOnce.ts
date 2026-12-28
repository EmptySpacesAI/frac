/**
 * Runs at most `limit` of the jobs handed to it at a time; the rest wait their
 * turn in the order they arrived. A job that throws gives its place back like
 * one that finishes. Pure: it knows nothing of what the jobs are.
 */
export function atOnce(limit: number): <T>(job: () => Promise<T>) => Promise<T> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("atOnce: limit must be a whole number, 1 or more");
  let running = 0;
  const waiting: Array<() => void> = [];

  return async function run<T>(job: () => Promise<T>): Promise<T> {
    if (running >= limit) {
      // The place is handed over by whoever finishes (below), already counted,
      // so a job arriving at that moment can't jump the queue.
      await new Promise<void>((go) => waiting.push(go));
    } else {
      running++;
    }
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
