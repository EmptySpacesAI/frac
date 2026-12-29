import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { DOCUMENT_SUMMARY, type DocumentSummary, lockToAttach, makeRoom, readUpload, shownFilename } from "@/lib/documents";
import { MONEY_OUT, displayCents, moneyWentOut } from "@/lib/feedSigns";
import { likeText } from "@/lib/likeText";
import { parseMoneyInput } from "@/lib/money";
import { DAY_MS as DAY } from "@/lib/period";
import { Refused, fail, type Result } from "@/lib/result";
import { VISIBLE_TRANSACTIONS } from "@/lib/transactions";

// A receipt photographed at the counter, before the bank has sent the charge.
// It waits here, its amount and date typed in by a person if they like, until
// one is picked as its transaction. Then it is a Document like any other
// (lib/documents.ts), and leaves this list. Nothing reads the photo: what is
// suggested comes from the amount and the date alone. docs/receipts.md.

// A charge posts up to a week and a half after the receipt; a statement can
// carry the day before, in the bank's time zone.
const DAYS_BEFORE = 3;
const DAYS_AFTER = 10;
// What a tip can add to what the receipt was printed with.
const TIP = 1.3;
const READ = 200;
const SHOWN = 12;

type ReceiptRow = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  amountCents: number | null;
  date: Date | null;
  createdAt: Date;
};

const ROW = { id: true, filename: true, contentType: true, sizeBytes: true, amountCents: true, date: true, createdAt: true } as const;
const shown = (r: ReceiptRow): ReceiptRow => ({ ...r, filename: shownFilename(r) });

/** Keeps a photo or PDF until it has a transaction. The same file again is the one already here. */
export async function keepReceipt(
  db: WorkspaceDb,
  input: { filename: string; bytes: Uint8Array; uploadedByUserId: string | null }
): Promise<{ ok: true; id: string; filename: string; isNew: boolean } | { ok: false; error: string }> {
  const { bytes } = input;
  try {
    const { filename, contentType } = readUpload(input.filename, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return await db.$tx(async (tx) => {
      // First, for its lock: two sends of one photo are one after the other.
      await makeRoom(tx, db.workspaceId, bytes.byteLength);
      const same = await tx.receipt.findFirst({ where: { sha256 }, select: { id: true, filename: true } });
      if (same) return { ok: true as const, ...same, isNew: false };
      const r = await tx.receipt.create({
        data: {
          filename, contentType, sha256, sizeBytes: bytes.byteLength, uploadedByUserId: input.uploadedByUserId,
          bytes: bytes as Uint8Array<ArrayBuffer>,
        },
        select: { id: true, filename: true },
      });
      return { ok: true as const, ...r, isNew: true };
    }, { timeout: 30_000 });
  } catch (e) {
    return fail(e);
  }
}

const GONE = "That receipt isn't waiting any more. It was attached or deleted already.";

/** What the receipt says, as a person typed it; null for what they left empty. */
export async function describeReceipt(db: TenantDb, id: string, says: { amountCents: number | null; date: Date | null }): Promise<Result> {
  try {
    if (says.amountCents !== null && !(Number.isSafeInteger(says.amountCents) && says.amountCents > 0)) throw new Refused("Enter an amount above zero.");
    const { count } = await db.receipt.updateMany({ where: { id }, data: { amountCents: says.amountCents, date: says.date } });
    if (count === 0) throw new Refused(GONE);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Deletes one that will never have a transaction. Nothing in the books changes, so a closed period doesn't matter. */
export async function removeReceipt(db: TenantDb, id: string): Promise<Result> {
  try {
    if ((await db.receipt.deleteMany({ where: { id } })).count === 0) throw new Refused(GONE);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Moves a waiting receipt onto a transaction, under the rules of any attached file. */
export async function attachReceipt(
  db: WorkspaceDb,
  input: { receiptId: string; transactionId: string }
): Promise<{ ok: true; document: DocumentSummary } | { ok: false; error: string }> {
  const { receiptId, transactionId } = input;
  try {
    const document = await db.$tx(async (tx) => {
      await lockToAttach(tx, transactionId);
      // Two people at once: the second waits here, and finds it gone.
      await tx.$queryRaw`SELECT 1 FROM "Receipt" WHERE "Receipt"."workspaceId" = current_workspace_id() AND "id" = ${receiptId} FOR UPDATE`;
      const r = await tx.receipt.findUnique({
        where: { id: receiptId },
        select: { filename: true, contentType: true, sizeBytes: true, sha256: true, uploadedByUserId: true },
      });
      if (!r) throw new Refused(GONE);
      let doc = await tx.document.findFirst({ where: { transactionId, sha256: r.sha256 }, select: DOCUMENT_SUMMARY });
      if (!doc) {
        doc = await tx.document.create({ data: { transactionId, ...r }, select: DOCUMENT_SUMMARY });
        // Inside the database: 10 MB needn't come here and go back.
        await tx.$executeRaw`INSERT INTO "DocumentContent" ("workspaceId", "documentId", "bytes") SELECT current_workspace_id(), ${doc.id}::text, "bytes" FROM "Receipt" WHERE "Receipt"."workspaceId" = current_workspace_id() AND "id" = ${receiptId}`;
      }
      await tx.receipt.delete({ where: { id: receiptId }, select: { id: true } });
      return doc;
    }, { timeout: 30_000 });
    return { ok: true, document };
  } catch (e) {
    return fail(e);
  }
}

/** One receipt's file, for serving it. Null when it isn't this workspace's. */
export async function receiptFile(db: TenantDb, id: string): Promise<{ filename: string; contentType: string; bytes: Uint8Array } | null> {
  const r = await db.receipt.findUnique({ where: { id }, select: { filename: true, contentType: true, bytes: true } });
  return r && { ...r, filename: shownFilename(r) };
}

export async function readReceipt(db: TenantDb, id: string): Promise<ReceiptRow | null> {
  const r = await db.receipt.findUnique({ where: { id }, select: ROW });
  return r && shown(r);
}

/** The receipts waiting, newest first, and whether the bank has sent what looks like each one's charge. */
export async function listReceipts(db: TenantDb, page: { skip: number; take: number }): Promise<{ rows: Array<ReceiptRow & { likely: boolean }>; total: number }> {
  const [rows, total] = await Promise.all([
    db.receipt.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...page, select: ROW }),
    db.receipt.count(),
  ]);
  const asked = rows.filter((r) => r.amountCents !== null && r.date !== null);
  const found = asked.length
    ? await db.transaction.findMany({
        where: { AND: [VISIBLE_TRANSACTIONS, { documents: { none: {} }, OR: asked.map((r) => ({ ...comesTo(r.amountCents!), date: around(r.date!) })) }] },
        select: { amountCents: true, date: true },
      })
    : [];
  return {
    total,
    rows: rows.map((r) => ({
      ...shown(r),
      likely: r.amountCents !== null && r.date !== null && found.some((t) => Math.abs(t.amountCents) === r.amountCents && near(t.date, r.date!)),
    })),
  };
}

// Either sign: which one is money out is the feed's business, and a refund has a receipt too.
const comesTo = (cents: number) => ({ amountCents: { in: [cents, -cents] } }) satisfies Prisma.TransactionWhereInput;
// To the end of the last day: rows synced before ledger days were kept at midnight carry a time.
const around = (d: Date) => ({ gte: new Date(d.getTime() - DAYS_BEFORE * DAY), lt: new Date(d.getTime() + (DAYS_AFTER + 1) * DAY) });
const near = (t: Date, d: Date) => t >= around(d).gte && t < around(d).lt;

type ReceiptMatch = {
  id: string;
  date: Date;
  description: string;
  /** Signed as a person reads it: below zero is money out. */
  cents: number;
  /** Files already on it. */
  files: number;
  /** "same": the amount, near the date. "tip": a little more than the receipt says, near the date. */
  why: "same" | "tip" | null;
};

type Row = { id: string; date: Date; description: string; source: string; amountCents: number; files: number };

/** The likely ones first, by how near their day is; a transaction that has a file already after one that doesn't. */
export function rankMatches(rows: Row[], says: { amountCents: number | null; date: Date | null }): ReceiptMatch[] {
  const away = (t: Row) => (says.date ? Math.abs(Math.round((t.date.getTime() - says.date.getTime()) / DAY)) : 0);
  const why = (t: Row): ReceiptMatch["why"] => {
    if (says.amountCents === null || (says.date && !near(t.date, says.date))) return null;
    const abs = Math.abs(t.amountCents);
    if (abs === says.amountCents) return "same";
    return says.date && moneyWentOut(t.source, t.amountCents) && abs > says.amountCents && abs <= Math.round(says.amountCents * TIP) ? "tip" : null;
  };
  const order = { same: 0, tip: 1, none: 2 };
  return rows
    .map((t) => ({ t, why: why(t) }))
    .sort(
      (a, b) =>
        order[a.why ?? "none"] - order[b.why ?? "none"] ||
        Math.sign(a.t.files) - Math.sign(b.t.files) ||
        away(a.t) - away(b.t) ||
        b.t.date.getTime() - a.t.date.getTime()
    )
    .map(({ t, why }) => ({ id: t.id, date: t.date, description: t.description, cents: displayCents(t.source, t.amountCents), files: t.files, why }));
}

/**
 * Transactions a receipt could belong to. By its amount and date: the same
 * amount near that day, a restaurant's with the tip on it, then the same
 * amount on any day. With the date alone, what happened around it; with
 * neither, the latest spending with no file. `search`: words on the bank's
 * line or an amount, instead of all that.
 */
export async function matchesFor(db: TenantDb, says: { amountCents: number | null; date: Date | null }, search?: string): Promise<ReceiptMatch[]> {
  const words = search?.trim();
  const read = async (where: Prisma.TransactionWhereInput, take: number): Promise<Row[]> => {
    const rows = await db.transaction.findMany({
      where: { AND: [VISIBLE_TRANSACTIONS, where] },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      take,
      select: { id: true, date: true, description: true, source: true, amountCents: true, _count: { select: { documents: true } } },
    });
    return rows.map(({ _count, ...t }) => ({ ...t, files: _count.documents }));
  };
  if (words) {
    const amount = parseMoneyInput(words);
    const rows = await read({ OR: [{ description: { contains: likeText(words), mode: "insensitive" } }, ...(amount ? [comesTo(amount)] : [])] }, SHOWN);
    return rankMatches(rows, says);
  }
  const { amountCents: cents, date } = says;
  const most = cents === null ? 0 : Math.round(cents * TIP);
  const reads =
    cents !== null && date
      ? [
          read({ ...comesTo(cents), date: around(date) }, READ),
          read({ AND: [MONEY_OUT], date: around(date), OR: [{ amountCents: { gt: cents, lte: most } }, { amountCents: { gte: -most, lt: -cents } }] }, READ),
          read(comesTo(cents), SHOWN),
        ]
      : cents !== null
        ? [read(comesTo(cents), SHOWN)]
        : date
          ? [read({ date: around(date) }, READ)]
          : [read({ AND: [MONEY_OUT], documents: { none: {} } }, SHOWN)];
  const rows = new Map((await Promise.all(reads)).flat().map((t) => [t.id, t]));
  return rankMatches([...rows.values()], says).slice(0, SHOWN);
}
