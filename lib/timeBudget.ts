// One request's worth of a long list. The load balancer cuts a request at
// 60 s, and one cut off mid-list still commits what it reached while the
// browser shows "Check your connection" over a page never revalidated: a bulk
// action stops itself well inside that and hands back what is left, for the
// client to send again (app/(app)/transactions/actions.ts).

/**
 * Runs `each` over `items` in order until `budgetMs` has passed, and returns
 * the items it never started. The first item always runs, so a repeat of the
 * request always gets somewhere.
 */
export async function withinTime<T>(
  items: readonly T[],
  budgetMs: number,
  each: (item: T) => Promise<void>,
  now: () => number = Date.now
): Promise<T[]> {
  const deadline = now() + budgetMs;
  let i = 0;
  for (; i < items.length && (i === 0 || now() < deadline); i++) await each(items[i]);
  return items.slice(i);
}
