import { z } from "zod";
import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import {
  ACCOUNT_TYPE_LABEL,
  NORMAL_BALANCE,
  isFeedBank,
  isReservedCode,
  MERCURY_CARD_CODE,
  MERCURY_CHECKING_CODE,
  RAMP_CARD_CODE,
  RAMP_CLEARING_CODE,
  RESERVED_CODES,
  WISE_CODE_MIN,
  WISE_CODE_MAX,
} from "@/lib/accounts";
import { ACCOUNT_TYPES, asAccountType, type AccountType } from "@/lib/types";
import { mercuryIsLive } from "@/lib/settings";
import { RAMP_SOURCES } from "@/lib/feedSigns";
import { fail, type Result } from "@/lib/result";
import { simplefinFeeds } from "@/lib/simplefinLinks";
import { BRAND } from "@/lib/brand";
import { TAX_CATEGORIES, TAX_CATEGORY_KEYS, type TaxCategory } from "@/lib/taxForms";

// Edits to the chart of accounts: add one, rename or re-code one, remove one.
// Shared by the Accounts page's server actions and the MCP tools, so the
// reserved codes and the archive-instead-of-delete rule hold whoever asks.

// Four digits, like the rest of the chart, so codes sort as numbers and the
// sync's lookups by code stay unambiguous.
export const AccountCode = z.string().trim().regex(/^\d{4}$/, "A code is four digits, like 5400.");

const BankAccount = z
  .boolean()
  .optional()
  .describe(
    `For an asset: true when it is a bank account ${BRAND.name} has no feed for (Mercury, SVB, Chase…). Its balance then ` +
      "counts as cash — cash on hand, runway, the cash-flow statement — and money can be paid from it by hand."
  );

const TaxLine = z
  .enum(TAX_CATEGORY_KEYS)
  .nullable()
  .optional()
  .describe(
    "For an income or expense account: its tax category, which the company's tax form puts a line to. One of: " +
      TAX_CATEGORY_KEYS.map((k) => `${k} (${TAX_CATEGORIES[k].label}, ${TAX_CATEGORIES[k].kind.toLowerCase()})`).join("; ") +
      ". null for none."
  );

/** Why this account can't carry this tax category, or null when it can. */
function taxLineProblem(type: string, taxLine: TaxCategory | null | undefined): string | null {
  if (!taxLine) return null;
  if (type !== "INCOME" && type !== "EXPENSE") return "Only income and expense accounts have a tax line.";
  if (TAX_CATEGORIES[taxLine].kind !== type) {
    return `“${TAX_CATEGORIES[taxLine].label}” is ${TAX_CATEGORIES[taxLine].kind === "INCOME" ? "an income" : "an expense"} line, and this is ${type === "INCOME" ? "an income" : "an expense"} account.`;
  }
  return null;
}

export const CreateAccountInput = z.object({
  code: AccountCode,
  name: z.string().trim().min(1).max(80),
  type: z.enum(ACCOUNT_TYPES),
  description: z.string().trim().max(200).optional(),
  bank_account: BankAccount,
  tax_line: TaxLine,
});

export const UpdateAccountInput = z.object({
  id: z.string().min(1),
  code: AccountCode,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(200).optional().nullable(),
  bank_account: BankAccount,
  tax_line: TaxLine,
});

// The chart's ranges, by first digit. 7000s–9000s are left free.
const TYPE_BY_FIRST_DIGIT: Record<string, AccountType | undefined> = {
  "1": "ASSET",
  "2": "LIABILITY",
  "3": "EQUITY",
  "4": "INCOME",
  "5": "EXPENSE",
  "6": "EXPENSE",
};

function rangeProblem(code: string, type: AccountType): string | null {
  const expected = TYPE_BY_FIRST_DIGIT[code[0]];
  if (!expected || expected === type) return null;
  return `${code[0]}000s are ${ACCOUNT_TYPE_LABEL[expected].toLowerCase()} accounts — pick a code in the ${type.toLowerCase()} range.`;
}

function reservedMessage(code: string): string {
  return RESERVED_CODES.has(code)
    ? `${code} is one of the accounts the bank feeds and the categoriser book to, so it can't be changed or removed.`
    : `${WISE_CODE_MIN}–${WISE_CODE_MAX} is reserved for Wise's per-currency balances.`;
}

/**
 * Ramp's two accounts and Mercury's aren't reserved — a company not on that
 * feed may delete them (lib/accounts.ts) — but once the feed has booked into
 * them, moving one would leave its history behind and the next sync would
 * book into a fresh one.
 */
async function feedHolds(db: WorkspaceDb, code: string): Promise<string | null> {
  const feed =
    code === RAMP_CARD_CODE || code === RAMP_CLEARING_CODE
      ? { name: "Ramp", sources: RAMP_SOURCES }
      : code === MERCURY_CHECKING_CODE
        ? { name: "Mercury", sources: ["MERCURY_CHECKING"] }
        : code === MERCURY_CARD_CODE
          ? { name: "Mercury IO card", sources: ["MERCURY_CARD"] }
          : null;
  if (!feed) return null;
  const booked = await db.transaction.count({ where: { source: { in: feed.sources } } });
  return booked > 0 ? `${code} is where the ${feed.name} feed books, so it can't be re-coded or removed.` : null;
}

/**
 * A bank account a SimpleFIN link feeds stays a bank account on the chart
 * while it does. Archived or unmarked, its link stops booking while the
 * connection's other accounts move the shared cursor on, and the rows of the
 * days in between never arrive once it is restored (lib/syncSimplefin.ts).
 */
function simplefinHolds(code: string): string {
  return `${code} is fed by SimpleFIN. Stop importing it on Integrations first, then change it here.`;
}

/** An account a loan, an asset or something recurring books to can't go while it does. */
async function registerHolds(db: WorkspaceDb, id: string, code: string): Promise<string | null> {
  const item = await db.item.findFirst({ where: { OR: [{ inventoryAccountId: id }, { cogsAccountId: id }] }, select: { name: true } });
  if (item) return `${code} is where the cost of “${item.name}” is kept under Inventory, so it stays.`;
  const loan = await db.loan.findFirst({ where: { OR: [{ liabilityAccountId: id }, { interestAccountId: id }] }, select: { name: true } });
  if (loan) return `${code} is used by the loan “${loan.name}”. Change or remove the loan on Loans first.`;
  const asset = await db.fixedAsset.findFirst({ where: { OR: [{ assetAccountId: id }, { accumulatedAccountId: id }, { expenseAccountId: id }] }, select: { name: true } });
  if (asset) return `${code} is used by “${asset.name}” on the Assets page, so it stays.`;
  const line = await db.recurringLine.findFirst({ where: { accountId: id }, select: { recurring: { select: { name: true } } } });
  return line ? `${code} is used by “${line.recurring.name}” on the Recurring page. Change or remove that first.` : null;
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

export async function createAccount(db: WorkspaceDb, input: z.infer<typeof CreateAccountInput>): Promise<Result> {
  const { code, name, type, description } = input;
  if (isReservedCode(code)) return { ok: false, error: reservedMessage(code) };
  const range = rangeProblem(code, type);
  if (range) return { ok: false, error: range };
  if (input.bank_account && type !== "ASSET") {
    return { ok: false, error: "Only an asset can be a bank account. A card is a liability." };
  }
  const taxProblem = taxLineProblem(type, input.tax_line);
  if (taxProblem) return { ok: false, error: taxProblem };

  try {
    await db.account.create({
      data: {
        code,
        name,
        type,
        normalBalance: NORMAL_BALANCE[type],
        description: description || null,
        isCash: type === "ASSET" && input.bank_account === true,
        taxLine: input.tax_line ?? null,
      },
    });
  } catch (e) {
    // Anything else is the database's trouble, said as that (lib/result.ts):
    // thrown, a busy database read as "check your connection".
    return isUniqueViolation(e) ? { ok: false, error: await codeTaken(db, code) } : fail(e);
  }
  return { ok: true };
}

// Says whose code it is: an archived account can't be seen on the chart, so
// "already in use" alone sends the founder looking for nothing (S56).
async function codeTaken(db: WorkspaceDb, code: string): Promise<string> {
  const holder = await db.account.findFirst({ where: { code }, select: { name: true, isArchived: true } });
  return holder?.isArchived
    ? `Code ${code} belongs to ${holder.name}, which is archived. Restore it under Archived on the Chart of accounts.`
    : `Code ${code} is already in use.`;
}

/**
 * Type is intentionally not editable — changing an account's type changes its
 * normal-balance side, which would flip the sign of every historical balance.
 * Archive the old account and create a new one if you need to move it. A
 * reserved account keeps its code too; its name and description are free.
 */
export async function updateAccount(db: WorkspaceDb, input: z.infer<typeof UpdateAccountInput>): Promise<Result> {
  const existing = await db.account.findUnique({ where: { id: input.id }, select: { code: true, name: true, type: true } });
  if (!existing) return { ok: false, error: "Account not found." };
  if (existing.code !== input.code) {
    if (isReservedCode(existing.code)) return { ok: false, error: reservedMessage(existing.code) };
    if (isReservedCode(input.code)) return { ok: false, error: reservedMessage(input.code) };
    const held = await feedHolds(db, existing.code);
    if (held) return { ok: false, error: held };
    const range = rangeProblem(input.code, asAccountType(existing.type));
    if (range) return { ok: false, error: range };
  }
  // Mercury's 1070 and 2020 are told from a company's own accounts at those
  // codes by their names (lib/accounts.ts → bankOfAccount): once the feed
  // books there, the name keeps saying so.
  if (
    (existing.code === MERCURY_CHECKING_CODE || existing.code === MERCURY_CARD_CODE) &&
    !/\bmercury\b/i.test(input.name) &&
    (await feedHolds(db, existing.code))
  ) {
    return { ok: false, error: `${existing.code} is where the Mercury feed books, so its name keeps “Mercury”.` };
  }
  if (input.bank_account !== undefined) {
    if (input.bank_account && existing.type !== "ASSET") {
      return { ok: false, error: "Only an asset can be a bank account. A card is a liability." };
    }
    // Ramp's clearing is told from a company's own 1095 by not being a bank
    // (lib/accounts.ts → bankOfAccount): marked one once Ramp books there,
    // its payments would read as the company's own bank (R-L48).
    if (input.bank_account && existing.code === RAMP_CLEARING_CODE && (await feedHolds(db, existing.code))) {
      return { ok: false, error: `${existing.code} is where Ramp's card payments clear, not a bank account.` };
    }
    if (!input.bank_account && isFeedBank(existing, existing.code === MERCURY_CHECKING_CODE ? await mercuryIsLive(db) : true)) {
      return { ok: false, error: `${existing.code} is where a bank feed books, so it stays a bank account.` };
    }
    if (!input.bank_account && (await simplefinFeeds(db, input.id))) return { ok: false, error: simplefinHolds(existing.code) };
  }

  const taxProblem = taxLineProblem(existing.type, input.tax_line);
  if (taxProblem) return { ok: false, error: taxProblem };

  try {
    await db.account.update({
      where: { id: input.id },
      data: {
        code: input.code,
        name: input.name,
        description: input.description || null,
        ...(input.bank_account !== undefined && existing.type === "ASSET" ? { isCash: input.bank_account } : {}),
        // Left out, it stays as it is; null clears it.
        ...(input.tax_line !== undefined ? { taxLine: input.tax_line } : {}),
      },
    });
  } catch (e) {
    return isUniqueViolation(e) ? { ok: false, error: await codeTaken(db, input.code) } : fail(e);
  }
  return { ok: true };
}

/**
 * Hard-deletes an account if it has no journal-line history; otherwise
 * archives it (so balances and audit trail stay intact) and drops any rule
 * that pointed at it, since a rule can't be seen on a picker once its account
 * isn't. Reserved accounts (lib/accounts.ts) can't be removed either way —
 * the next sync would throw on the missing code. Archived accounts still
 * appear on reports; they leave the pickers.
 */
export async function removeAccount(
  db: WorkspaceDb,
  id: string
): Promise<{ ok: true; mode: "deleted" | "archived" } | { ok: false; error: string }> {
  const existing = await db.account.findUnique({ where: { id }, select: { code: true } });
  if (!existing) return { ok: false, error: "Account not found." };
  if (isReservedCode(existing.code)) return { ok: false, error: reservedMessage(existing.code) };
  const held =
    (await feedHolds(db, existing.code)) ??
    ((await simplefinFeeds(db, id)) ? simplefinHolds(existing.code) : null) ??
    (await registerHolds(db, id, existing.code));
  if (held) return { ok: false, error: held };

  const archive = (tx: TenantDb) =>
    Promise.all([
      tx.categoryRule.deleteMany({ where: { accountId: id } }),
      tx.account.update({ where: { id }, data: { isArchived: true } }),
    ]);
  try {
    // Counted inside the transaction, and a sync booking its first line in
    // between (the Restrict FK, P2003) archives instead of failing (S93).
    const mode = await db.$tx(async (tx) => {
      if ((await tx.journalLine.count({ where: { accountId: id }, take: 1 })) === 0) {
        await tx.account.delete({ where: { id } });
        return "deleted" as const;
      }
      await archive(tx);
      return "archived" as const;
    });
    return { ok: true, mode };
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003")) return fail(e);
    try {
      await db.$tx((tx) => archive(tx));
      return { ok: true, mode: "archived" };
    } catch (again) {
      return fail(again);
    }
  }
}

/**
 * Brings an archived account back onto the chart and the pickers (S56). The
 * rules it had were forgotten when it was archived; new ones are learned as
 * before.
 */
export async function restoreAccount(db: WorkspaceDb, id: string): Promise<Result> {
  const existing = await db.account.findUnique({ where: { id }, select: { isArchived: true } });
  if (!existing) return { ok: false, error: "Account not found." };
  if (!existing.isArchived) return { ok: false, error: "That account isn't archived." };
  try {
    await db.account.update({ where: { id }, data: { isArchived: false } });
  } catch (e) {
    return fail(e);
  }
  return { ok: true };
}
