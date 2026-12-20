/**
 * Text typed into a search, for Prisma's contains / startsWith: Prisma passes
 * it to LIKE as it is, so a "%" or "_" in it was a wildcard — "100%" matched
 * every row with "100" in it (R-L78, checked against Prisma 5.22's SQL).
 * Backslash is Postgres's default LIKE escape.
 */
export function likeText(q: string): string {
  return q.replace(/[\\%_]/g, "\\$&");
}
