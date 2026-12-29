import type { TenantDb } from "@/lib/db";
import { formatUSD } from "@/lib/money";
import { toInputDate } from "@/lib/period";

// Who changed the books, and how (sweep S87): a person in the app, or an
// assistant over MCP, or a program over the REST API, with that person's
// token. Written after a change has committed, so it never blocks one: a failure to record is logged, not
// thrown. Read on the Activity page and by list_activity.

export type Actor = {
  userId: string | null;
  /** A name to show: the person's name, else their email. */
  who: string;
  via: "web" | "assistant" | "api";
  /** The token's name, for a change made with one. */
  client?: string | null;
};

async function writeActivity(db: TenantDb, actor: Actor, action: string, detail: string): Promise<void> {
  await db.activityEvent.create({
    data: {
      userId: actor.userId,
      who: actor.who.slice(0, 200),
      via: actor.via,
      client: actor.client?.slice(0, 100) ?? null,
      action: action.slice(0, 100),
      detail: detail.replace(/\s+/g, " ").trim().slice(0, 500),
    },
    select: { id: true },
  });
}

export async function recordActivity(db: TenantDb, actor: Actor, action: string, detail: string): Promise<void> {
  try {
    await writeActivity(db, actor, action, detail);
  } catch (e) {
    console.error("[activity] not recorded:", action, e);
  }
}

/**
 * For the few things that must not happen unrecorded: it throws when the row
 * can't be written, so the caller can refuse. Call it before handing anything over.
 */
export async function noteWebOrFail(ctx: Parameters<typeof noteWeb>[0], action: string, detail: string): Promise<void> {
  await writeActivity(ctx.db, webActor(ctx), action, detail);
}

/** The person behind a page's server action. */
export function webActor(ctx: { userId: string; session: { email: string; name?: string | null } }): Actor {
  return { userId: ctx.userId, who: ctx.session.name?.trim() || ctx.session.email, via: "web" };
}

/**
 * A change made in the app, recorded as that person's. `detail` may be a
 * function that reads its words from the books: it runs inside the same catch
 * as the write, so a read that fails after the change committed costs the
 * Activity row and not the action's result.
 */
export async function noteWeb(
  ctx: { db: TenantDb; userId: string; session: { email: string; name?: string | null } },
  action: string,
  detail: string | (() => Promise<string>)
): Promise<void> {
  try {
    await writeActivity(ctx.db, webActor(ctx), action, typeof detail === "string" ? detail : await detail());
  } catch (e) {
    console.error("[activity] not recorded:", action, e);
  }
}

type ActivityRow = {
  id: string;
  at: Date;
  who: string;
  via: Actor["via"];
  client: string | null;
  action: string;
  detail: string;
};

/**
 * The latest changes, newest first; when paging, the ones after the row at
 * `before` with id `beforeId`. Both, not the time alone: the events of one
 * transaction share its `now()`, so a bulk change is many rows at one instant,
 * and a page boundary among them skipped the rest (L64).
 */
export async function listActivity(
  db: TenantDb,
  opts: { limit?: number; before?: Date; beforeId?: string } = {}
): Promise<ActivityRow[]> {
  const { before, beforeId } = opts;
  const rows = await db.activityEvent.findMany({
    where: before ? (beforeId ? { OR: [{ at: { lt: before } }, { at: before, id: { lt: beforeId } }] } : { at: { lt: before } }) : {},
    orderBy: [{ at: "desc" }, { id: "desc" }],
    take: Math.min(opts.limit ?? 100, 500),
    select: { id: true, at: true, who: true, via: true, client: true, action: true, detail: true },
  });
  return rows.map((r) => ({ ...r, via: r.via as ActivityRow["via"] }));
}

/** A tool's or an API call's arguments as a line of text: big values (a file, a CSV) named, not copied. */
export function describeArgs(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  return Object.entries(args as Record<string, unknown>)
    .map(([k, v]) => {
      if (typeof v === "string") return `${k}: ${v.length > 80 ? `${v.slice(0, 40)}… (${v.length} chars)` : v}`;
      if (Array.isArray(v)) return `${k}: ${v.length > 6 ? `${v.length} items` : JSON.stringify(v)}`;
      return `${k}: ${JSON.stringify(v)}`;
    })
    .join(" · ");
}

// ── Words for what was changed ─────────────────────────────────────────────
// Read before the change (a deleted entry has no words after it), and never
// thrown from: a missing row is "a transaction", not an error.

const money = (cents: number) => formatUSD(cents, { signed: true });
const day = toInputDate;

export async function txnLabel(db: TenantDb, id: string): Promise<string> {
  const t = await db.transaction.findUnique({ where: { id }, select: { date: true, description: true, amountCents: true } }).catch(() => null);
  return t ? `${day(t.date)} ${t.description} (${money(t.amountCents)})` : "a transaction";
}

export async function entryLabel(db: TenantDb, id: string): Promise<string> {
  const e = await db.journalEntry
    .findUnique({ where: { id }, select: { date: true, memo: true, transaction: { select: { description: true, amountCents: true } } } })
    .catch(() => null);
  if (!e) return "an entry";
  return e.transaction
    ? `${day(e.date)} ${e.transaction.description} (${money(e.transaction.amountCents)})`
    : `${day(e.date)} ${e.memo ?? "journal entry"}`;
}

export async function lineLabel(db: TenantDb, lineId: string): Promise<string> {
  const l = await db.journalLine.findUnique({ where: { id: lineId }, select: { journalEntryId: true } }).catch(() => null);
  return l ? entryLabel(db, l.journalEntryId) : "a line";
}

export async function accountLabel(db: TenantDb, id: string): Promise<string> {
  const a = await db.account.findUnique({ where: { id }, select: { code: true, name: true } }).catch(() => null);
  return a ? `${a.code} ${a.name}` : "an account";
}
