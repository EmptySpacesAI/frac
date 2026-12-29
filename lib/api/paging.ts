import type { Prisma } from "@prisma/client";
import { ApiError } from "@/lib/api/errors";

// Cursors. A caller gets one as text it can't read and sends it back. What is
// in it is a place in the caller's own list and no authority: the page after
// it is read through the token's company, whatever the cursor says.

export const DEFAULT_LIMIT = 50;

const badCursor = () => new ApiError("invalid_request", "That cursor isn't one this list gave. Start again without it.", "cursor");

const encode = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
function decode(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw badCursor();
  }
}

type Place = { date: Date; createdAt: Date; id: string };

/** Newest first, with no two rows alike: what a keyset cursor needs of an order. */
export const NEWEST_FIRST = [{ date: "desc" as const }, { createdAt: "desc" as const }, { id: "desc" as const }];

/**
 * The rows after a cursor, in NEWEST_FIRST: by the place of the last row seen,
 * not by counting, so a transaction that syncs in between two pages neither
 * repeats a row nor hides one, and neither does one that is deleted.
 */
export function afterCursor(cursor: string | undefined) {
  if (!cursor) return {};
  const v = decode(cursor);
  if (!Array.isArray(v) || v.length !== 3 || typeof v[0] !== "number" || typeof v[1] !== "number" || typeof v[2] !== "string") throw badCursor();
  const [date, createdAt, id] = [new Date(v[0]), new Date(v[1]), v[2]];
  // A made-up one can name a year Postgres won't take.
  const real = (d: Date) => d.getUTCFullYear() >= 1 && d.getUTCFullYear() <= 9999;
  if (!real(date) || !real(createdAt) || id.length > 64 || id.includes("\0")) throw badCursor();
  return {
    OR: [{ date: { lt: date } }, { date, createdAt: { lt: createdAt } }, { date, createdAt, id: { lt: id } }],
  } satisfies Prisma.TransactionWhereInput & Prisma.JournalEntryWhereInput;
}

/** Splits `limit + 1` rows into the page and the cursor for the next one. */
export function keysetPage<T extends Place>(rows: T[], limit: number): { rows: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { rows: page, nextCursor: rows.length > limit && last ? encode([last.date.getTime(), last.createdAt.getTime(), last.id]) : null };
}

/**
 * The rows after a cursor in a list ordered by name, then id: the same keyset,
 * for a list whose rows are whole in the database (customers), so a page reads
 * a page and not every row there is.
 */
export function afterName(cursor: string | undefined) {
  if (!cursor) return {};
  const v = decode(cursor);
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "string" || typeof v[1] !== "string") throw badCursor();
  const [name, id] = v;
  if (name.length > 500 || id.length > 64 || name.includes("\0") || id.includes("\0")) throw badCursor();
  return { OR: [{ name: { gt: name } }, { name, id: { gt: id } }] } satisfies Prisma.CustomerWhereInput;
}

/** Splits `limit + 1` rows ordered by name, then id, into the page and the cursor for the next one. */
export function namePage<T extends { name: string; id: string }>(rows: T[], limit: number): { rows: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { rows: page, nextCursor: rows.length > limit && last ? encode([last.name, last.id]) : null };
}

/**
 * A page of a list that is worked out whole (an invoice's status comes from
 * its payments). The cursor is the last row seen and where it was, for when
 * that row is gone.
 */
export function listPage<T extends { id: string }>(all: T[], cursor: string | undefined, limit: number): { rows: T[]; nextCursor: string | null } {
  let start = 0;
  if (cursor) {
    const v = decode(cursor);
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "string" || !Number.isSafeInteger(v[1]) || v[1] < 0) throw badCursor();
    const at = all.findIndex((r) => r.id === v[0]);
    start = at >= 0 ? at + 1 : v[1];
  }
  const rows = all.slice(start, start + limit);
  const last = rows.at(-1);
  return { rows, nextCursor: start + limit < all.length && last ? encode([last.id, start + limit - 1]) : null };
}
