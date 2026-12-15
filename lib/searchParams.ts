// Next hands a repeated query parameter (?q=a&q=b — a doubled link, a filter
// an integration appended twice) to a page as an array, and `.trim()` on it,
// or an array as a Prisma id, was the error page (A5-22). Every page reads
// its parameters through this: the first of each.

type Raw = Record<string, string | string[] | undefined>;

export function single<T extends Raw>(sp: T): { [K in keyof T]?: string } {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(sp)) out[k] = Array.isArray(v) ? v[0] : v;
  return out as { [K in keyof T]?: string };
}

/**
 * `?page=` as a page number: 1 for anything that isn't a positive whole
 * number. "Infinity" or 1e400 got through Math.floor as a skip Prisma
 * refuses — the error page (R-L19). Past the last page is an empty page.
 */
export function pageParam(raw: string | undefined): number {
  const n = Math.floor(Number(raw));
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 1_000_000) : 1;
}
