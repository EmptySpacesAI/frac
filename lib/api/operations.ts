import type { Prisma } from "@prisma/client";
import { z } from "zod/v4";
import { ApiError } from "@/lib/api/errors";
import { afterCursor, afterName, DEFAULT_LIMIT, keysetPage, listPage, namePage, NEWEST_FIRST } from "@/lib/api/paging";
import * as S from "@/lib/api/schemas";
import type { ApiTokenContext } from "@/lib/apiTokens";
import { isCashAccount, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { basisOf } from "@/lib/accrual";
import { billPayments, listBills } from "@/lib/bills";
import { companyNow } from "@/lib/companyClock";
import type { TenantDb } from "@/lib/db";
import { shownFilename } from "@/lib/documents";
import type { DocumentState } from "@/lib/documentMath";
import { moneyWentOut } from "@/lib/feedSigns";
import { invoicePayments, listInvoices } from "@/lib/invoices";
import { categorizeTransaction } from "@/lib/journalEdits";
import { likeText } from "@/lib/likeText";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { addTransaction, createManualEntry } from "@/lib/manual";
import { LINE_ORDER, LINE_SELECT, parseDay, periodOf, periodOut, TRANSACTION_SELECT, unchanged } from "@/lib/mcp/shared";
import { endOfDay, toInputDate, type PresetId } from "@/lib/period";
import { balanceSheet, cashFlow, chartBalances, profitAndLoss, trialBalance, type ReportRow } from "@/lib/reports";
import { BUSY_MESSAGE, Refused, UNEXPECTED_MESSAGE } from "@/lib/result";
import { fiscalStartMonth } from "@/lib/settings";
import { bankLineIds, transactionFilter } from "@/lib/transactions";
import { asAccountType } from "@/lib/types";

// The REST API's operations. One list: lib/api/http.ts serves it and
// lib/api/openapi.ts describes it. None of them holds a rule of the books:
// every figure and every refusal comes from the lib/ function the matching
// page and MCP tool use, so what a program is told is what the screen says.

export type Operation = {
  method: "GET" | "POST";
  /** Under /api/v1, with {name} for a path parameter. */
  path: string;
  id: string;
  tag: string;
  summary: string;
  description?: string;
  access: "read" | "write";
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodObject;
  response: z.ZodType;
  /** 201 for something made. A repeat made nothing, and answers 200. */
  status?: 201;
  /** What Activity calls it, for a write. */
  activity?: string;
  run(ctx: ApiTokenContext, input: { params: never; query: never; body: never }): Promise<unknown>;
};

type In<T> = T extends z.ZodType ? z.output<T> : undefined;
/** An operation with `run` held to its own schemas. */
function op<P extends z.ZodObject | undefined, Q extends z.ZodObject | undefined, B extends z.ZodObject | undefined, R extends z.ZodType>(
  def: Omit<Operation, "params" | "query" | "body" | "response" | "run"> & {
    params?: P;
    query?: Q;
    body?: B;
    response: R;
    run(ctx: ApiTokenContext, input: { params: In<P>; query: In<Q>; body: In<B> }): Promise<z.output<R>>;
  }
): Operation {
  return def as unknown as Operation;
}

/** A lib/ result's value, or its refusal as the API says it. */
function unwrap<T extends { ok: true }>(r: T | { ok: false; error: string }): T {
  if (r.ok) return r;
  // Not rules saying no, but the server saying not now, or not expected: a
  // caller may send the same again.
  if (r.error === BUSY_MESSAGE) throw new ApiError("unavailable", r.error);
  if (r.error === UNEXPECTED_MESSAGE) throw new ApiError("internal", r.error);
  throw new Refused(r.error);
}

// ── Rows ─────────────────────────────────────────────────────────────────────

const day = toInputDate;

type LineRow = Prisma.JournalLineGetPayload<{ select: typeof LINE_SELECT }>;
type Cents<T> = { [K in keyof T]: T[K] extends bigint ? number : T[K] extends bigint | null ? number | null : T[K] };

const lineOut = (l: Cents<LineRow>) => ({
  id: l.id,
  accountCode: l.account.code,
  accountName: l.account.name,
  debitCents: l.debitCents,
  creditCents: l.creditCents,
  memo: l.memo,
  nativeCurrency: l.nativeCurrency,
  nativeAmountMinor: l.nativeCurrency ? l.nativeDebitCents || l.nativeCreditCents || 0 : null,
});

const TXN = { ...TRANSACTION_SELECT, createdAt: true } as const;
const findTransactions = (db: TenantDb, args: { where: Prisma.TransactionWhereInput; take: number }) =>
  db.transaction.findMany({ ...args, orderBy: NEWEST_FIRST, select: TXN });

function transactionOut(t: Awaited<ReturnType<typeof findTransactions>>[number], lockedThrough: Date | null): z.output<typeof S.Transaction> {
  const lines = t.journalEntry?.lines ?? [];
  const banks = bankLineIds(t);
  const isReversed = !!t.journalEntry?.reversedBy;
  const isClosed = isLocked(t.date, lockedThrough);
  return {
    id: t.id,
    date: day(t.date),
    description: t.description,
    direction: moneyWentOut(t.source, t.amountCents) ? "out" : "in",
    amountCents: Math.abs(t.amountCents),
    source: t.source,
    // As needsReview has it (lib/transactions.ts).
    isUncategorized: !isReversed && !isClosed && lines.some((l) => !banks.has(l.id) && UNCATEGORIZED_CODES.has(l.account.code)),
    isTransfer: t.transferPairId !== null,
    isPending: t.isPending,
    isReversed,
    isClosed,
    documents: t.documents.map((d) => ({ id: d.id, filename: shownFilename(d), contentType: d.contentType })),
    journalEntryId: t.journalEntry?.id ?? null,
    lines: lines.map((l) => ({ ...lineOut(l), role: banks.has(l.id) ? ("bank" as const) : ("category" as const) })),
  };
}

const ENTRY = {
  id: true,
  date: true,
  createdAt: true,
  memo: true,
  reversesId: true,
  reversedBy: { select: { id: true } },
  transaction: { select: { id: true } },
  lines: { select: LINE_SELECT, orderBy: LINE_ORDER },
} as const;
const findEntries = (db: TenantDb, args: { where: Prisma.JournalEntryWhereInput; take: number }) =>
  db.journalEntry.findMany({ ...args, orderBy: NEWEST_FIRST, select: ENTRY });

const entryOut = (e: Awaited<ReturnType<typeof findEntries>>[number], lockedThrough: Date | null): z.output<typeof S.JournalEntry> => ({
  id: e.id,
  date: day(e.date),
  memo: e.memo,
  transactionId: e.transaction?.id ?? null,
  reversesEntryId: e.reversesId,
  reversedByEntryId: e.reversedBy?.id ?? null,
  isClosed: isLocked(e.date, lockedThrough),
  lines: e.lines.map(lineOut),
});

// What only the accrual view has carries no code (lib/accrual.ts).
const reportLine = (r: ReportRow) => ({ accountCode: r.code || null, accountName: r.name, amountCents: r.amountCents });

const status = <T extends DocumentState>(s: DocumentState) => s as T;
const invoiceOut = (r: Awaited<ReturnType<typeof listInvoices>>[number]): z.output<typeof S.InvoiceSummary> => ({
  id: r.id,
  number: r.number,
  customerId: r.customerId,
  customerName: r.customer,
  date: day(r.date),
  dueDate: day(r.dueDate),
  status: r.state,
  totalCents: r.totalCents,
  paidCents: r.paidCents,
  owedCents: r.openCents,
});
const billOut = (r: Awaited<ReturnType<typeof listBills>>[number]): z.output<typeof S.BillSummary> => ({
  id: r.id,
  vendor: r.vendorName,
  number: r.number,
  date: day(r.date),
  dueDate: day(r.dueDate),
  // A bill is never a draft.
  status: status<Exclude<DocumentState, "draft">>(r.state),
  totalCents: r.totalCents,
  paidCents: r.paidCents,
  owedCents: r.openCents,
});
const hasStatus = (r: { state: DocumentState; openCents: number }, wanted: DocumentState | "owed" | undefined) =>
  !wanted || (wanted === "owed" ? r.openCents > 0 : r.state === wanted);

// ── What was asked for ───────────────────────────────────────────────────────

/** from/to as the company's calendar has them, or everything, or the fiscal year so far. */
const periodAsked = async (db: TenantDb, q: { from?: string; to?: string }, otherwise: PresetId) =>
  periodOf(q, otherwise, await companyNow(db), await fiscalStartMonth(db));
const asOfAsked = async (db: TenantDb, asOf: string | undefined) => endOfDay(asOf ? parseDay(asOf) : await companyNow(db));

/** Accounts by code; a code nobody has is the caller's field to fix. */
async function accountIds(db: TenantDb, asked: Array<{ code: string; param: string }>): Promise<(code: string) => string> {
  const found = await db.account.findMany({ where: { code: { in: asked.map((a) => a.code) } }, select: { id: true, code: true } });
  const ids = new Map(found.map((a) => [a.code, a.id]));
  const missing = asked.find((a) => !ids.has(a.code));
  if (missing) throw new ApiError("invalid_request", `No account has the code ${missing.code}. GET /accounts lists them.`, missing.param);
  return (code) => ids.get(code)!;
}

const missing = (what: string) => new ApiError("not_found", `No ${what} with that id.`);

// ── The operations ───────────────────────────────────────────────────────────

export const OPERATIONS: Operation[] = [
  op({
    method: "GET",
    path: "/company",
    id: "getCompany",
    tag: "Company",
    summary: "The company this token is for",
    access: "read",
    response: S.Company,
    run: async ({ db, workspace, access }) => {
      const [now, fiscalYearStartMonth, settings, lock] = await Promise.all([
        companyNow(db),
        fiscalStartMonth(db),
        db.workspaceSettings.findFirst({ select: { entityType: true } }),
        booksLockedThrough(db, { view: true }),
      ]);
      return {
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug,
        currency: "USD" as const,
        today: day(now),
        fiscalYearStartMonth,
        businessType: settings?.entityType ?? null,
        booksClosedThrough: lock ? day(lock) : null,
        access: access === "WRITE" ? ("write" as const) : ("read" as const),
      };
    },
  }),

  op({
    method: "GET",
    path: "/accounts",
    id: "listAccounts",
    tag: "Accounts",
    summary: "The chart of accounts, with balances",
    description: "The books close at each year end: an income or expense account's balance is this fiscal year's, and 3900 Retained Earnings carries every earlier year's net income.",
    access: "read",
    query: S.AccountsQuery,
    response: S.Accounts,
    run: async ({ db }, { query }) => {
      const asOf = await asOfAsked(db, query.asOf);
      const balances = await chartBalances(db, asOf);
      return {
        asOf: day(asOf),
        data: balances
          .filter((b) => query.includeArchived || !b.isArchived)
          .map((b) => ({
            code: b.code,
            name: b.name,
            type: asAccountType(b.type),
            description: b.description || null,
            balanceCents: b.balanceCents,
            currency: b.currency || "USD",
            isBank: b.type === "ASSET" && isCashAccount(b),
            isArchived: b.isArchived,
          })),
      };
    },
  }),

  op({
    method: "GET",
    path: "/transactions",
    id: "listTransactions",
    tag: "Transactions",
    summary: "Transactions, newest first",
    description: "What the banks and cards brought in and what was added by hand, each with the entry it is booked as.",
    access: "read",
    query: S.TransactionsQuery,
    response: S.Transactions,
    run: async ({ db }, { query }) => {
      const { cursor, limit = DEFAULT_LIMIT, from: _from, to: _to, ...filter } = query;
      const [period, lockedThrough] = await Promise.all([periodAsked(db, query, "all"), booksLockedThrough(db, { view: true })]);
      const where = { AND: [transactionFilter({ ...filter, from: period.from, to: period.to }, lockedThrough), afterCursor(cursor)] };
      const { rows, nextCursor } = keysetPage(await findTransactions(db, { where, take: limit + 1 }), limit);
      return { data: rows.map((t) => transactionOut(t, lockedThrough)), nextCursor };
    },
  }),
  op({
    method: "GET",
    path: "/transactions/{id}",
    id: "getTransaction",
    tag: "Transactions",
    summary: "One transaction",
    access: "read",
    params: S.Id,
    response: S.Transaction,
    run: async ({ db }, { params }) => {
      const [[t], lockedThrough] = await Promise.all([
        findTransactions(db, { where: { id: params.id, isIgnored: false }, take: 1 }),
        booksLockedThrough(db, { view: true }),
      ]);
      if (!t) throw missing("transaction");
      return transactionOut(t, lockedThrough);
    },
  }),
  op({
    method: "POST",
    path: "/transactions",
    id: "addTransaction",
    tag: "Transactions",
    summary: "Add a transaction",
    description:
      "Money out or in that no connected bank shows. Books the double entry for you. What a connected bank will bring in itself must not be added here: it would be counted twice.",
    access: "write",
    activity: "Added a transaction",
    body: S.NewTransaction,
    response: S.AddedTransaction,
    status: 201,
    run: async ({ db }, { body }) => {
      const id = await accountIds(db, [
        { code: body.bankAccountCode, param: "bankAccountCode" },
        { code: body.categoryAccountCode, param: "categoryAccountCode" },
      ]);
      const r = unwrap(
        await addTransaction(db, {
          direction: body.direction === "out" ? "OUT" : "IN",
          date: parseDay(body.date),
          description: body.description,
          amountCents: body.amountCents,
          fundsAccountId: id(body.bankAccountCode),
          categoryAccountId: id(body.categoryAccountCode),
          clientReference: body.clientReference,
        })
      );
      return r.repeated ? unchanged({ id: r.id, repeated: true }) : { id: r.id, repeated: false };
    },
  }),
  op({
    method: "POST",
    path: "/transactions/{id}/categorize",
    id: "categorizeTransaction",
    tag: "Transactions",
    summary: "Say what a transaction was for",
    description:
      "Moves its category line to another account. For a bank's transaction this also teaches a rule, as picking a category in the app does: the same counterparty's other uncategorized transactions in the same direction move too, and its next ones are booked there. Moving it back to 6900 or 4990 forgets the rule.",
    access: "write",
    activity: "Categorized a transaction",
    params: S.Id,
    body: S.NewCategory,
    response: S.Categorized,
    run: async ({ db }, { params, body }) => {
      const exists = await db.transaction.findFirst({ where: { id: params.id, isIgnored: false }, select: { id: true } });
      if (!exists) throw missing("transaction");
      const id = await accountIds(db, [{ code: body.accountCode, param: "accountCode" }]);
      const accountId = id(body.accountCode);
      const r = unwrap(
        await categorizeTransaction(db, { transactionId: params.id, accountId, lineId: body.lineId, clientReference: body.clientReference })
      );
      const out = { accountCode: body.accountCode, ruleLearned: r.learned, othersMoved: r.siblingsFixed, repeated: !!r.repeated };
      return r.repeated || (r.from === accountId && r.siblingsFixed === 0) ? unchanged(out) : out;
    },
  }),

  op({
    method: "GET",
    path: "/journal-entries",
    id: "listJournalEntries",
    tag: "Journal",
    summary: "Journal entries, newest first",
    description: "Every entry as its debits and credits. A transaction is booked as one, so it is here too.",
    access: "read",
    query: S.JournalEntriesQuery,
    response: S.JournalEntries,
    run: async ({ db }, { query }) => {
      const limit = query.limit ?? DEFAULT_LIMIT;
      const [period, lockedThrough] = await Promise.all([periodAsked(db, query, "all"), booksLockedThrough(db, { view: true })]);
      const where: Prisma.JournalEntryWhereInput = {
        AND: [
          { date: { gte: period.from, lte: period.to } },
          query.search ? { memo: { contains: likeText(query.search), mode: "insensitive" } } : {},
          query.manualOnly ? { transaction: null } : {},
          afterCursor(query.cursor),
        ],
      };
      const { rows, nextCursor } = keysetPage(await findEntries(db, { where, take: limit + 1 }), limit);
      return { data: rows.map((e) => entryOut(e, lockedThrough)), nextCursor };
    },
  }),
  op({
    method: "GET",
    path: "/journal-entries/{id}",
    id: "getJournalEntry",
    tag: "Journal",
    summary: "One journal entry",
    access: "read",
    params: S.Id,
    response: S.JournalEntry,
    run: async ({ db }, { params }) => {
      const [[e], lockedThrough] = await Promise.all([findEntries(db, { where: { id: params.id }, take: 1 }), booksLockedThrough(db, { view: true })]);
      if (!e) throw missing("journal entry");
      return entryOut(e, lockedThrough);
    },
  }),
  op({
    method: "POST",
    path: "/journal-entries",
    id: "createJournalEntry",
    tag: "Journal",
    summary: "Write a journal entry",
    description: "For what a transaction can't say: opening balances, an accrual, a correction. Assets and expenses grow with debits; liabilities, equity and income with credits.",
    access: "write",
    activity: "Wrote a journal entry",
    body: S.NewJournalEntry,
    response: S.AddedJournalEntry,
    status: 201,
    run: async ({ db }, { body }) => {
      const id = await accountIds(db, body.lines.map((l, i) => ({ code: l.accountCode, param: `lines.${i}.accountCode` })));
      const r = unwrap(
        await createManualEntry(db, {
          date: parseDay(body.date),
          memo: body.memo,
          clientReference: body.clientReference,
          lines: body.lines.map((l) => ({
            accountId: id(l.accountCode),
            debitCents: l.debitCents ?? 0,
            creditCents: l.creditCents ?? 0,
            memo: l.memo || null,
          })),
        })
      );
      return r.repeated ? unchanged({ id: r.id, repeated: true }) : { id: r.id, repeated: false };
    },
  }),

  op({
    method: "GET",
    path: "/reports/profit-and-loss",
    id: "getProfitAndLoss",
    tag: "Reports",
    summary: "Profit and loss for a period",
    description: "The fiscal year to date unless from or to is given.",
    access: "read",
    query: S.PeriodBasisQuery,
    response: S.ProfitAndLoss,
    run: async ({ db }, { query }) => {
      const period = await periodAsked(db, query, "ytd");
      const basis = basisOf(query.basis);
      const r = await profitAndLoss(db, period.from, period.to, basis);
      return {
        period: periodOut(period),
        basis,
        income: r.income.map(reportLine),
        totalIncomeCents: r.totalIncome,
        expenses: r.expense.map(reportLine),
        totalExpensesCents: r.totalExpense,
        netIncomeCents: r.netIncome,
      };
    },
  }),
  op({
    method: "GET",
    path: "/reports/balance-sheet",
    id: "getBalanceSheet",
    tag: "Reports",
    summary: "Balance sheet at the end of a day",
    access: "read",
    query: S.AsOfBasisQuery,
    response: S.BalanceSheet,
    run: async ({ db }, { query }) => {
      const asOf = await asOfAsked(db, query.asOf);
      const basis = basisOf(query.basis);
      const r = await balanceSheet(db, asOf, basis);
      return {
        asOf: day(asOf),
        basis,
        assets: r.assets.map(reportLine),
        totalAssetsCents: r.totalAssets,
        currentLiabilities: r.currentLiabilities.map(reportLine),
        longTermLiabilities: r.longTermLiabilities.map(reportLine),
        totalLiabilitiesCents: r.totalLiabilities,
        equity: r.equity.map(reportLine),
        retainedEarningsCents: r.retainedEarningsCents,
        currentYearEarningsCents: r.currentYearEarningsCents,
        totalEquityCents: r.totalEquity,
      };
    },
  }),
  op({
    method: "GET",
    path: "/reports/trial-balance",
    id: "getTrialBalance",
    tag: "Reports",
    summary: "Trial balance at the end of a day",
    access: "read",
    query: S.AsOfBasisQuery,
    response: S.TrialBalance,
    run: async ({ db }, { query }) => {
      const asOf = await asOfAsked(db, query.asOf);
      const basis = basisOf(query.basis);
      const r = await trialBalance(db, asOf, basis);
      return {
        asOf: day(asOf),
        basis,
        accounts: r.sections.flatMap((s) =>
          s.rows.map((a) => ({ accountCode: a.code || null, accountName: a.name, type: a.type, debitCents: a.debitBal, creditCents: a.creditBal }))
        ),
        totalDebitCents: r.totalDebit,
        totalCreditCents: r.totalCredit,
      };
    },
  }),
  op({
    method: "GET",
    path: "/reports/cash-flow",
    id: "getCashFlow",
    tag: "Reports",
    summary: "Cash flow for a period",
    description: "How cash moved, by what it moved for. The fiscal year to date unless from or to is given.",
    access: "read",
    query: S.PeriodQuery,
    response: S.CashFlow,
    run: async ({ db }, { query }) => {
      const period = await periodAsked(db, query, "ytd");
      const r = await cashFlow(db, period.from, period.to);
      const section = (s: "operating" | "investing" | "financing") => ({ lines: r.rows[s].map(reportLine), totalCents: r.totals[s] });
      return {
        period: periodOut(period),
        operating: section("operating"),
        investing: section("investing"),
        financing: section("financing"),
        openingCashCents: r.openingCash,
        netChangeCents: r.netChange,
        closingCashCents: r.closingCash,
      };
    },
  }),

  op({
    method: "GET",
    path: "/invoices",
    id: "listInvoices",
    tag: "Invoices and bills",
    summary: "Invoices, newest first",
    access: "read",
    query: S.InvoicesQuery,
    response: S.Invoices,
    run: async ({ db }, { query }) => {
      const all = await listInvoices(db, query.customerId ? { customerId: query.customerId } : {});
      const { rows, nextCursor } = listPage(all.filter((r) => hasStatus(r, query.status)), query.cursor, query.limit ?? DEFAULT_LIMIT);
      return { data: rows.map(invoiceOut), nextCursor };
    },
  }),
  op({
    method: "GET",
    path: "/invoices/{id}",
    id: "getInvoice",
    tag: "Invoices and bills",
    summary: "One invoice, with its lines and payments",
    // Its notes and the company's own details are free text that can hold a tax
    // number or bank details, so they are left to the invoice itself.
    description: "The notes on it and the company's details at its head are not here: they are on the invoice itself, in the app.",
    access: "read",
    params: S.Id,
    response: S.Invoice,
    run: async ({ db }, { params }) => {
      const [[row], detail, payments] = await Promise.all([
        listInvoices(db, { id: params.id }),
        db.invoice.findUnique({
          where: { id: params.id },
          select: {
            subtotalCents: true,
            taxCents: true,
            lines: {
              orderBy: { position: "asc" },
              select: { description: true, quantityMilli: true, unitPriceCents: true, amountCents: true, taxable: true, account: { select: { code: true } } },
            },
          },
        }),
        invoicePayments(db, params.id),
      ]);
      if (!row || !detail) throw missing("invoice");
      return {
        ...invoiceOut(row),
        subtotalCents: detail.subtotalCents,
        taxCents: detail.taxCents,
        lines: detail.lines.map((l) => ({
          description: l.description,
          quantityThousandths: l.quantityMilli,
          unitPriceCents: l.unitPriceCents,
          amountCents: l.amountCents,
          isTaxable: l.taxable,
          accountCode: l.account.code,
        })),
        payments: payments.map((p) => ({ transactionId: p.transactionId, date: day(p.date), amountCents: p.amountCents })),
      };
    },
  }),
  op({
    method: "GET",
    path: "/bills",
    id: "listBills",
    tag: "Invoices and bills",
    summary: "Bills, newest first",
    access: "read",
    query: S.BillsQuery,
    response: S.Bills,
    run: async ({ db }, { query }) => {
      const all = await listBills(db, query.vendor ? { vendorName: { contains: likeText(query.vendor), mode: "insensitive" } } : {});
      const { rows, nextCursor } = listPage(all.filter((r) => hasStatus(r, query.status)), query.cursor, query.limit ?? DEFAULT_LIMIT);
      return { data: rows.map(billOut), nextCursor };
    },
  }),
  op({
    method: "GET",
    path: "/bills/{id}",
    id: "getBill",
    tag: "Invoices and bills",
    summary: "One bill, with its lines and payments",
    access: "read",
    params: S.Id,
    response: S.Bill,
    run: async ({ db }, { params }) => {
      const [[row], lines, payments] = await Promise.all([
        listBills(db, { id: params.id }),
        db.billLine.findMany({
          where: { billId: params.id },
          orderBy: { position: "asc" },
          select: { description: true, amountCents: true, account: { select: { code: true } } },
        }),
        billPayments(db, params.id),
      ]);
      if (!row) throw missing("bill");
      return {
        ...billOut(row),
        lines: lines.map((l) => ({ description: l.description, amountCents: l.amountCents, accountCode: l.account.code })),
        payments: payments.map((p) => ({ transactionId: p.transactionId, date: day(p.date), amountCents: p.amountCents })),
      };
    },
  }),
  op({
    method: "GET",
    path: "/customers",
    id: "listCustomers",
    tag: "Invoices and bills",
    summary: "Customers, by name",
    access: "read",
    query: S.CustomersQuery,
    response: S.Customers,
    run: async ({ db }, { query }) => {
      const limit = query.limit ?? DEFAULT_LIMIT;
      const found = await db.customer.findMany({
        where: {
          ...(query.includeArchived ? {} : { isArchived: false }),
          ...(query.search ? { name: { contains: likeText(query.search), mode: "insensitive" } } : {}),
          ...afterName(query.cursor),
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: limit + 1,
        select: { id: true, name: true, email: true, address: true, isArchived: true },
      });
      const { rows, nextCursor } = namePage(found, limit);
      return { data: rows, nextCursor };
    },
  }),
];
