// Where a company switch lands. Pure, so scripts/verifySync.ts can hold it to
// the route list; the action that uses it is app/(app)/workspaceActions.ts.

// The sections whose pages are named by a row's id: /accounts/<id>,
// /invoices/<id>/edit. The words after the lookahead are those sections' own
// fixed pages (/bills/new, /invoices/owed, /invoices/customers), which exist
// in every company and stay.
const ENTITY_PAGE = /^\/(accounts|loans|assets|reconcile|invoices|bills|inventory|receipts)\/(?!(?:new|owed|customers)$)[^/]+(?:\/edit)?$/;

/**
 * The page to land on in the other company: the same section, without what
 * names a row of the first one. /reconcile/<id>, /bills/<id>/edit or
 * ?account=<id> would be a not-found or an empty list there (A6-35). Period
 * and view filters stay.
 */
export function withoutEntities(next: string): string {
  const url = new URL(next, "http://x");
  const path = url.pathname.replace(ENTITY_PAGE, "/$1");
  url.searchParams.delete("account");
  url.searchParams.delete("page");
  const q = url.searchParams.toString();
  return q ? `${path}?${q}` : path;
}
