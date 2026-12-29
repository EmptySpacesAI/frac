// The Ramp booking rules, and — when a database and a sandbox credential are
// at hand — the rest.
//
//   pnpm run verify:ramp
//
// Three parts. The booking rules are pure, like verify:sync, and run in CI's
// `check`. The database part needs a local database (CI's db-check has one)
// and nothing of Ramp's: a stand-in for Ramp's API answers in its documented
// shapes, and a throwaway workspace takes what connecting refuses, a whole
// sync over pages, the paying bank's statement pairing with Ramp's payment,
// the guard on filing a bank row to 2010, payments Ramp later reports as
// returned, and a rebuild. The sandbox part needs a sandbox credential too
// (RAMP_SANDBOX="client_id:secret", or the same in ~/.ramp-sandbox; request
// one from docs.ramp.com): it syncs the sandbox into a throwaway workspace and
// checks the property the whole design rests on: the Ramp Card account ends where Ramp says the
// card balance is, to the cent. Then that a second sync books nothing, that a
// connected bank's payment pairs with Ramp's (and a same-amount wire to
// anyone else doesn't), that a bank row can't be filed to the Ramp card, that
// a payment Ramp later reports as returned comes back out, that a rebuild
// changes nothing, and that one entity of several is all that's booked.
// Workspaces are deleted afterwards.
//
// Run it after touching lib/ramp.ts or lib/syncRamp.ts.
import { local } from "./kit";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeCategorizer } from "@/lib/categorize";
import { directionOf, moneyWentOut } from "@/lib/feedSigns";
import { pickBankLine } from "@/lib/accounts";
import { nextStart, ramp } from "@/lib/ramp";
import {
  bankLabel,
  paymentDescription,
  rampBookingFor,
  rampLinesFor,
  type RampCtx,
  type RampPayload,
} from "@/lib/syncRamp";
import type { RampTransfer, RampTxn } from "@/lib/ramp";
import type { JournalLineInput } from "@/lib/journal";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const byCode = new Map([
  ["1095", "a1095"], ["2010", "a2010"], ["4100", "a4100"], ["4990", "a4990"], ["5000", "a5000"],
  ["5100", "a5100"], ["5500", "a5500"], ["5600", "a5600"], ["6900", "a6900"],
]);
const nameOf = new Map([...byCode].map(([code, id]) => [id, code]));
const categorizer = makeCategorizer(byCode, { rules: new Map([["OUT:figma", "a5000"]]), people: [] });
const ctx: RampCtx = { card: "a2010", clearing: "a1095", categorizer };

const balanced = (lines: JournalLineInput[] | null) =>
  !!lines && lines.reduce((s, l) => s + (l.debitCents ?? 0), 0) === lines.reduce((s, l) => s + (l.creditCents ?? 0), 0);
const debit = (lines: JournalLineInput[] | null, code: string) => lines?.find((l) => nameOf.get(l.accountId) === code && (l.debitCents ?? 0) > 0)?.debitCents;
const credit = (lines: JournalLineInput[] | null, code: string) => lines?.find((l) => nameOf.get(l.accountId) === code && (l.creditCents ?? 0) > 0)?.creditCents;
const show = (lines: JournalLineInput[] | null) => JSON.stringify(lines?.map((l) => [nameOf.get(l.accountId), l.debitCents ?? 0, l.creditCents ?? 0]));

// Shapes as the sandbox returns them (2026-10-14).
const txn = (p: Partial<RampTxn>): RampTxn => ({
  id: "t1", state: "CLEARED", entity_amount: { currency: "USD", value: 44086 }, accounting_date: "2026-09-27T13:20:52+00:00",
  settlement_date: "2026-09-27T13:20:52+00:00", user_transaction_time: "2026-09-26T13:20:52+00:00", merchant_name: "Air Canada",
  sk_category_id: 4, sk_category_name: "Airlines", ...p,
});
const transfer = (p: Partial<RampTransfer>): RampTransfer => ({
  id: "x1", amount: { amount: 480985, currency_code: "USD", minor_unit_conversion_rate: 100 }, status: "COMPLETED",
  created_at: "2026-09-07T13:11:29+00:00", bank_account_id: "b1", payment_id: "W3WP3MJ5EZ", ...p,
});
const charge = (t: RampTxn): RampPayload => ({ kind: "charge", txn: t });
const NY = "America/New_York";

async function pure() {
  console.log("\n— charges —");
  let l = rampLinesFor(charge(txn({})), ctx);
  check("a purchase debits its category and credits the Ramp Card", debit(l, "5500") === 44086 && credit(l, "2010") === 44086 && balanced(l), show(l));
  l = rampLinesFor(charge(txn({ entity_amount: { currency: "USD", value: -25949 } })), ctx);
  check("a refund reverses it: DR card / CR the same category", debit(l, "2010") === 25949 && credit(l, "5500") === 25949, show(l));
  const b = rampBookingFor(charge(txn({})), ctx, NY)!;
  check("a purchase is stored negative — money out, like a bank", b.amountCents === -44086 && b.source === "RAMP_CARD");
  check("…which reads as money out without the Brex card's special case", moneyWentOut(b.source, b.amountCents));
  check("a refund is stored positive", rampBookingFor(charge(txn({ entity_amount: { currency: "USD", value: -500 } })), ctx, NY)!.amountCents === 500);
  check("card rows are OUT whatever their sign, so a refund teaches the purchase's rule", directionOf("RAMP_CARD", 500) === "OUT" && directionOf("RAMP_CARD", -500) === "OUT");
  check("dated by Ramp's accounting date, not the swipe, as a day", b.date.toISOString() === "2026-09-27T00:00:00.000Z", b.date.toISOString());
  const nye = rampBookingFor(charge(txn({ accounting_date: "2027-01-01T02:30:00+00:00" })), ctx, NY)!;
  check("…the company's day: 9:30 pm in New York on Dec 31 is Dec 31, not next year", nye.date.toISOString() === "2026-12-31T00:00:00.000Z", nye.date.toISOString());
  check("keyed by Ramp's id", b.externalId === "ramp_txn_t1");
  check("a zero charge books nothing", rampLinesFor(charge(txn({ entity_amount: { currency: "USD", value: 0 } })), ctx) === null);
  let threw = false;
  try { rampLinesFor(charge(txn({ entity_amount: { currency: "CAD", value: 100 } })), ctx); } catch { threw = true; }
  check("a non-USD charge is refused, not booked as dollars", threw);
  threw = false;
  try { rampBookingFor(charge(txn({ accounting_date: null, settlement_date: null, user_transaction_time: null })), ctx, NY); } catch { threw = true; }
  check("a charge with no date is refused, not dated today", threw);

  console.log("\n— Ramp's category is a hint below the vendor table —");
  l = rampLinesFor(charge(txn({ merchant_name: "Zzyzx Cafe", sk_category_id: 19 })), ctx);
  check("an unknown merchant takes Ramp's category (Restaurants → 5600)", debit(l, "5600") === 44086, show(l));
  l = rampLinesFor(charge(txn({ merchant_name: "OpenAI", sk_category_id: 40 })), ctx);
  check("a merchant the vendor table knows keeps the table's account (OpenAI → 5100, not SaaS 5000)", debit(l, "5100") === 44086, show(l));
  l = rampLinesFor(charge(txn({ merchant_name: "Figma", sk_category_id: 4 })), ctx);
  check("a learned rule beats both", debit(l, "5000") === 44086, show(l));
  l = rampLinesFor(charge(txn({ merchant_name: "Zzyzx General", sk_category_id: 13 })), ctx);
  check("a category with no home here stays Uncategorized", debit(l, "6900") === 44086, show(l));

  console.log("\n— payments and cashback —");
  const pay: RampPayload = { kind: "payment", transfer: transfer({}), bank: "Test Bank ••9752" };
  l = rampLinesFor(pay, ctx);
  check("a card payment is DR Ramp Card / CR 1095 clearing", debit(l, "2010") === 480985 && credit(l, "1095") === 480985 && balanced(l), show(l));
  const pb = rampBookingFor(pay, ctx, NY)!;
  check("…stored positive as RAMP_PAYMENT", pb.source === "RAMP_PAYMENT" && pb.amountCents === 480985 && pb.externalId === "ramp_payment_x1");
  check("…and read as money out: the company paying its card, not a receipt", moneyWentOut(pb.source, pb.amountCents) && pb.date.toISOString() === "2026-09-07T00:00:00.000Z");
  check("…its own side is the card, for the transfer matcher", pickBankLine("RAMP_PAYMENT", l!.map((x) => ({ ...x, account: { code: nameOf.get(x.accountId)!, type: nameOf.get(x.accountId) === "2010" ? "LIABILITY" : "ASSET" } })))?.account.code === "2010");
  check("…and names the bank Ramp says paid it", pb.description === "Ramp card payment from Test Bank ••9752");
  check("a payment from an unknown bank still says so", paymentDescription(null) === "Ramp card payment from your bank");
  check("a bank's label is its name and last four", bankLabel({ id: "b", financial_institution_name: "Mercury", account_name: "Checking", account_number_last_four: "1234" }) === "Mercury ••1234");
  const cb: RampPayload = { kind: "cashback", cashback: { id: "c1", amount: { amount: 68546, currency_code: "USD", minor_unit_conversion_rate: 100 }, created_at: "2026-09-07T13:23:01+00:00" } };
  l = rampLinesFor(cb, ctx);
  check("cashback is DR Ramp Card / CR 4100", debit(l, "2010") === 68546 && credit(l, "4100") === 68546, show(l));
  check("…stored positive on the card, not a transfer half", rampBookingFor(cb, ctx, NY)!.source === "RAMP_CARD" && rampBookingFor(cb, ctx, NY)!.amountCents === 68546);

  console.log("\n— paging —");
  check("the cursor is read out of page.next, whatever its host", nextStart("https://demo-api.ramp.com/developer/v1/transactions?page_size=100&start=abc-123") === "abc-123");
  check("no next page ends the walk", nextStart(null) === null && nextStart("https://api.ramp.com/developer/v1/transactions?page_size=100") === null);
  {
    // Ramp says there is a next page, in a form this client can't follow.
    const realFetch = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async () => {
      asked++;
      return Response.json({ data: [], page: { next: "https://api.ramp.com/developer/v1/transactions?page_size=100&cursor=opaque" } });
    }) as typeof fetch;
    try {
      const walked = await ramp.listTransactions("tok");
      check("a next page with no cursor to read is truncated, so the sync holds its cursor rather than skip the rest", walked.truncated && asked === 1, JSON.stringify({ truncated: walked.truncated, asked }));
    } finally {
      globalThis.fetch = realFetch;
    }
  }
}

// ── With a local database ────────────────────────────────────────────────────

const SLUG = "zz-ramp-verify";
const OWNER = "zz-ramp-verify@example.invalid";

async function cleanup() {
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const w = await systemDb.workspace.findUnique({ where: { slug: SLUG } });
  if (w) {
    await workspaceDb(w.id).journalLine.deleteMany({});
    await systemDb.workspace.delete({ where: { id: w.id } });
  }
  await systemDb.user.deleteMany({ where: { email: OWNER } });
}

async function fresh() {
  const { workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  await cleanup();
  const ws = await createWorkspace({ slug: SLUG, name: "Ramp Verify Inc", ownerEmail: OWNER });
  return workspaceDb(ws.id);
}

// A Ramp developer API for the database half, answering in the shapes of
// docs.ramp.com's developer-api.json as the sandbox returns them (2026-10-14):
// a token from client credentials, pages of `data` with `page.next` a whole URL
// on the sandbox's host, errors in `error_v2`. It ignores every filter but the
// cursor, as Ramp ignores a query parameter it doesn't know, so the entity and
// state filters must hold on our side. Two rows a page, so the walk follows
// the cursor.
const FAKE_BASE = "https://ramp.verify.invalid";
const SECRET = "secret-0000000000";
type FakeApp = {
  entities: unknown[];
  txns?: unknown[];
  transfers?: unknown[];
  cashbacks?: unknown[];
  banks?: unknown[];
  /** The token grants nothing: Ramp then leaves `scope` out. */
  noScope?: boolean;
  /** An endpoint the app's scopes don't reach. */
  forbidden?: string;
};

function fakeRamp(apps: Record<string, FakeApp>): typeof fetch {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (url.pathname === "/developer/v1/token") {
      const [id, secret] = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString().split(":");
      const app = apps[id];
      if (!app || secret !== SECRET) return json(401, { error: "invalid_client" });
      const { RAMP_SCOPES } = await import("@/lib/ramp");
      return json(200, { access_token: `tok-${id}`, token_type: "Bearer", expires_in: 864000, ...(app.noScope ? {} : { scope: RAMP_SCOPES.join(" ") }) });
    }
    const app = apps[auth.replace(/^Bearer tok-/, "")];
    if (!app) return json(404, { error_v2: { error_code: "DEVELOPER_7002", message: "Access token with given access_token not found" } });
    const path = url.pathname.replace(/^\/developer\/v1/, "");
    if (app.forbidden === path) {
      return json(403, { error_v2: { error_code: "DEVELOPER_7100", message: `Missing scope for ${path}` } });
    }
    const rows = ({ "/entities": app.entities, "/transactions": app.txns, "/transfers": app.transfers, "/cashbacks": app.cashbacks, "/bank-accounts": app.banks } as Record<string, unknown[] | undefined>)[path] ?? [];
    const start = Number(url.searchParams.get("start") ?? 0);
    const next = start + 2 < rows.length ? `https://demo-api.ramp.com/developer/v1${path}?page_size=100&start=${start + 2}` : null;
    return json(200, { data: rows.slice(start, start + 2), page: { next } });
  };
}

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:ramp");
  const { syncOne } = await import("@/lib/syncWorkspace");
  const { connectRamp, syncRamp, rampAccountsProblem } = await import("@/lib/syncRamp");
  const { updateWorkspaceSettings, workspaceSettings } = await import("@/lib/settings");
  const { accountBalances } = await import("@/lib/balances");
  const { importStatement } = await import("@/lib/csvImport");
  const { recategorizeLine, reverseEntry } = await import("@/lib/journalEdits");
  const { teachRule } = await import("@/lib/categorize/rules");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");
  const { finishSync } = await import("@/lib/syncWorkspace");
  const { createJournalEntry } = await import("@/lib/journal");

  // What one Ramp business holds: entity e-1 is these books; e-2 is a
  // subsidiary whose rows the server hands back all the same.
  const e = (id: string, currency = "USD", primary = false) => ({ id, entity_name: `Entity ${id}`, currency, is_primary: primary });
  const charges = [
    txn({ id: "c-air", entity_id: "e-1", entity_amount: { currency: "USD", value: 44086 } }),
    txn({ id: "c-aws", entity_id: "e-1", merchant_name: "Amazon Web Services", sk_category_id: 40, entity_amount: { currency: "USD", value: 620000 }, accounting_date: "2026-09-12T10:00:00+00:00" }),
    txn({ id: "c-refund", entity_id: "e-1", entity_amount: { currency: "USD", value: -25949 }, accounting_date: "2026-09-29T10:00:00+00:00" }),
    txn({ id: "c-declined", entity_id: "e-1", state: "DECLINED", entity_amount: { currency: "USD", value: 77777 } }),
    txn({ id: "c-sub", entity_id: "e-2", entity_amount: { currency: "USD", value: 9999 } }),
  ];
  const payments = [
    transfer({ id: "p-done", entity_id: "e-1", status: "COMPLETED" }),
    transfer({ id: "p-moving", entity_id: "e-1", status: "PROCESSING_BY_ODFI", amount: { amount: 50000, currency_code: "USD", minor_unit_conversion_rate: 100 }, created_at: "2026-09-20T15:00:00+00:00" }),
    transfer({ id: "p-cancelled", entity_id: "e-1", status: "CANCELED", amount: { amount: 5000, currency_code: "USD", minor_unit_conversion_rate: 100 } }),
    transfer({ id: "p-unacked", entity_id: "e-1", status: "NOT_ACKED", amount: { amount: 7000, currency_code: "USD", minor_unit_conversion_rate: 100 } }),
  ];
  const cashbacks = [{ id: "cb-1", entity_id: "e-1", amount: { amount: 6854, currency_code: "USD", minor_unit_conversion_rate: 100 }, created_at: "2026-09-30T13:23:01+00:00" }];
  const banks = [{ id: "b1", financial_institution_name: "Mercury", account_name: "Checking", account_number_last_four: "9752" }];
  const apps: Record<string, FakeApp> = {
    "client-acme": { entities: [e("e-1", "USD", true), e("e-2")], txns: charges, transfers: payments, cashbacks, banks },
    "client-eur": { entities: [e("e-eur", "EUR")] },
    "client-noscope": { entities: [], noScope: true },
    "client-nocash": { entities: [e("e-1")], forbidden: "/cashbacks" },
  };
  const acme = { clientId: "client-acme", clientSecret: SECRET };

  const realFetch = globalThis.fetch;
  const fake = fakeRamp(apps);
  globalThis.fetch = ((input, init) =>
    String(input instanceof Request ? input.url : input).startsWith(FAKE_BASE) ? fake(input, init) : realFetch(input, init)) as typeof fetch;
  const realBase = process.env.RAMP_API_BASE;
  process.env.RAMP_API_BASE = FAKE_BASE;

  await cleanup();
  try {
    console.log("\n— database: connecting (R-M34) —");
    let db = await fresh();
    const said = (r: { ok: true } | { ok: false; error: string }) => (r.ok ? "" : r.error);
    const wrong = await connectRamp(db, { clientId: "client-acme", clientSecret: "secret-wrong-00000" });
    check("a wrong secret is refused, saying what to copy", /client ID and secret/.test(said(wrong)), JSON.stringify(wrong));
    const noScope = await connectRamp(db, { clientId: "client-noscope", clientSecret: SECRET });
    check("a token that grants nothing is refused, naming the scopes", /none of the scopes.*cashbacks:read/.test(said(noScope)), JSON.stringify(noScope));
    const noCash = await connectRamp(db, { clientId: "client-nocash", clientSecret: SECRET });
    check("a scope the app lacks is found by the check, not the first sync", /missing a scope/.test(said(noCash)), JSON.stringify(noCash));
    const eur = await connectRamp(db, { clientId: "client-eur", clientSecret: SECRET });
    check("an entity that keeps its books in another currency is refused", /USD only/.test(said(eur)), JSON.stringify(eur));
    const two = await connectRamp(db, acme);
    check("several entities and none named is refused, listing them", /e-1.*e-2/.test(said(two)), JSON.stringify(two));
    const nope = await connectRamp(db, { ...acme, entityId: "e-9" });
    check("an entity the business doesn't have is refused", /no entity e-9/.test(said(nope)), JSON.stringify(nope));
    check("…and nothing is saved meanwhile", !(await workspaceSettings(db)).rampClientSecret);

    const card = await db.account.findFirstOrThrow({ where: { code: "2010" } });
    const travel = await db.account.findFirstOrThrow({ where: { code: "5500" } });
    await db.$tx((tx) =>
      createJournalEntry({ date: new Date("2026-01-05"), memo: "flights", lines: [{ accountId: travel.id, debitCents: 50000 }, { accountId: card.id, creditCents: 50000 }] }, tx)
    );
    check("the seeded Ramp Card with entries filed by hand is still Ramp's", (await rampAccountsProblem(db)) === null);
    await db.account.update({ where: { id: card.id }, data: { isArchived: true } });
    check("…but not while it's archived: the feed would book into a hidden account (R-L31)", /archived/.test((await rampAccountsProblem(db)) ?? ""));
    await db.account.update({ where: { id: card.id }, data: { isArchived: false, name: "Amex Card" } });
    const clash = await connectRamp(db, { ...acme, entityId: "e-1" });
    check("a company's own card at 2010 stops connecting, and says why", /Amex Card/.test(said(clash)), JSON.stringify(clash));
    const clearing = await db.account.findFirstOrThrow({ where: { code: "1095" } });
    await db.account.update({ where: { id: card.id }, data: { name: "Ramp Card" } });
    await db.account.update({ where: { id: clearing.id }, data: { name: "Petty Cash", isCash: true } });
    check("…as does a bank of its own at 1095", /an account of your own/.test((await rampAccountsProblem(db)) ?? ""));
    await updateWorkspaceSettings(db, { rampClientId: acme.clientId, rampClientSecret: SECRET, rampEntityId: "e-1" });
    const refused = await syncRamp(db, { ...acme, entityId: "e-1" });
    check("…and a sync books nothing into it, and holds the cursor", refused.created === 0 && /Petty Cash/.test(refused.errors[0] ?? "") && !refused.fetchedThrough, JSON.stringify(refused));

    db = await fresh();
    await updateWorkspaceSettings(db, { rampLastSyncAt: new Date("2026-09-01") });
    const named = await connectRamp(db, { ...acme, entityId: "e-1" });
    const saved = await workspaceSettings(db);
    check("the named entity is saved, and a new app resets the cursor", named.ok && saved.rampEntityId === "e-1" && saved.rampLastSyncAt === null, JSON.stringify({ named, entity: saved.rampEntityId, cursor: saved.rampLastSyncAt }));

    console.log("\n— database: a whole sync —");
    const owed = async () => {
      const b = await accountBalances(db, {});
      return { card: b.find((x) => x.code === "2010")?.signedCents ?? 0, clearing: b.find((x) => x.code === "1095")?.signedCents ?? 0 };
    };
    const first = await syncOne(db, "ramp");
    const r1 = first.ok ? first.result.ramp! : null;
    check("the first sync books e-1's cleared charges, moving payments and cashback, over pages", r1?.created === 6 && r1.payments === 2 && r1.errors.length === 0, JSON.stringify(first));
    check("…not the decline, nor the subsidiary's charge, though the server sent both", (await db.transaction.count({ where: { externalId: { in: ["ramp_txn_c-declined", "ramp_txn_c-sub"] } } })) === 0);
    check("…nor a cancelled or unacknowledged payment", (await db.transaction.count({ where: { externalId: { in: ["ramp_payment_p-cancelled", "ramp_payment_p-unacked"] } } })) === 0);
    // 440.86 + 6,200.00 − 259.49 charged; 4,809.85 + 500.00 paid; 68.54 back.
    const after1 = await owed();
    check("the Ramp Card owes what Ramp would say, to the cent", after1.card === 100298 && after1.clearing === -530985, JSON.stringify(after1));
    check("…and the cursor moved", !!(await workspaceSettings(db)).rampLastSyncAt);
    const paidRow = await db.transaction.findUniqueOrThrow({ where: { workspaceId_externalId: { workspaceId: db.workspaceId, externalId: "ramp_payment_p-done" } } });
    check("a payment names the bank Ramp says paid it", paidRow.description === "Ramp card payment from Mercury ••9752", paidRow.description);
    const second = await syncOne(db, "ramp");
    check("a second sync books nothing new, with no errors", second.ok && second.result.ramp!.created === 0 && second.result.ramp!.errors.length === 0, JSON.stringify(second));

    console.log("\n— database: the paying bank's statement pairs with Ramp's payment —");
    const svb = await db.account.create({ data: { code: "1100", name: "SVB Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    // Three days on: Ramp dates the ACH pull, the bank its posting. And a
    // wire of the same amount as the other payment, a day after it, that says
    // "transfer" but not Ramp.
    const imported = await importStatement(db, {
      accountId: svb.id,
      text: "Date,Description,Amount\n2026-09-10,RAMP PAYMENT,-4809.85\n2026-09-21,CONTRACTOR WIRE TRANSFER,-500.00\n",
    });
    check("the statement imports", imported.ok && imported.created === 2, JSON.stringify(imported));
    const rowOf = (description: string) => db.transaction.findFirstOrThrow({ where: { source: "CSV", description } });
    const [bankPaid, wire, rampPaid] = await Promise.all([rowOf("RAMP PAYMENT"), rowOf("CONTRACTOR WIRE TRANSFER"), db.transaction.findUniqueOrThrow({ where: { id: paidRow.id } })]);
    check("the bank's Ramp payment pairs with Ramp's", !!bankPaid.transferPairId && bankPaid.transferPairId === rampPaid.transferPairId);
    check("…and a same-amount wire that doesn't name Ramp is left alone", !wire.transferPairId);
    const after2 = await owed();
    check("…the card unchanged, the clearing taking the bank's side", after2.card === after1.card && after2.clearing === after1.clearing + 480985, JSON.stringify({ after1, after2 }));

    const card2 = await db.account.findFirstOrThrow({ where: { code: "2010" } });
    const wireLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: wire.journalEntryId!, accountId: { not: svb.id } } });
    const refiled = await recategorizeLine(db, wireLine.id, card2.id);
    check("a bank row can't be filed to the Ramp card while Ramp books its own payments", !refiled.ok && /Match transfer/.test(refiled.ok ? "" : refiled.error), JSON.stringify(refiled));
    const taught = await db.$tx((tx) => teachRule(tx, { counterparty: "RAMP BUSINESS CORP", direction: "OUT", accountId: card2.id }, null));
    check("…nor taught as a rule", !taught.ok, JSON.stringify(taught));

    console.log("\n— database: payments Ramp later reports as returned —");
    for (const p of payments) if (p.id === "p-moving" || p.id === "p-done") p.status = "RETURNED_BY_RDFI";
    const third = await syncOne(db, "ramp");
    const r3 = third.ok ? third.result.ramp! : null;
    const moving = await db.transaction.findUniqueOrThrow({ where: { workspaceId_externalId: { workspaceId: db.workspaceId, externalId: "ramp_payment_p-moving" } } });
    check("an unmatched one is tombstoned, so the dedupe keeps it out", r3?.paymentsRemoved === 1 && moving.isIgnored && !moving.journalEntryId, JSON.stringify(r3));
    const after3 = await owed();
    check("…and the card owes that much again", after3.card === after2.card + 50000, JSON.stringify({ after2, after3 }));
    check("a matched one is left for a person, and said so", !!r3 && r3.errors.length === 1 && /p-done.*matched to a bank transaction/.test(r3.errors[0]), JSON.stringify(r3?.errors));
    const transferEntry = await db.journalEntry.findFirstOrThrow({ where: { transaction: { transferPairId: bankPaid.transferPairId } } });
    const reversed = await reverseEntry(db, transferEntry.id);
    const fourth = await syncOne(db, "ramp");
    check("…and once the transfer is reversed, it is settled", reversed.ok && fourth.ok && fourth.result.ramp!.errors.length === 0 && fourth.result.ramp!.paymentsRemoved === 0, JSON.stringify({ reversed, fourth }));

    console.log("\n— database: a rebuild replays Ramp from the stored payloads —");
    const before = await owed();
    const rb = await rebuildJournalEntries(db);
    await finishSync(db);
    const after4 = await owed();
    check("every row re-books, to the same card and clearing balances", rb.errors.length === 0 && rb.rebuilt > 0 && after4.card === before.card && after4.clearing === before.clearing, JSON.stringify({ rb, before, after4 }));

    await db.account.update({ where: { id: card2.id }, data: { name: "Amex Card" } });
    check("once Ramp rows exist, 2010 and 1095 are Ramp's whatever they're called", (await rampAccountsProblem(db)) === null);
  } finally {
    globalThis.fetch = realFetch;
    if (realBase === undefined) delete process.env.RAMP_API_BASE;
    else process.env.RAMP_API_BASE = realBase;
    await cleanup().catch((err) => console.error("cleanup failed:", err));
  }
}

// ── Live, against the sandbox ────────────────────────────────────────────────

function sandboxCredential(): { clientId: string; clientSecret: string } | null {
  const file = join(homedir(), ".ramp-sandbox");
  const raw = process.env.RAMP_SANDBOX ?? (existsSync(file) ? readFileSync(file, "utf8") : "");
  const [clientId, clientSecret] = raw.trim().split(":");
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

async function live() {
  const cred = sandboxCredential();
  if (!cred || !local()) {
    console.log(`\n— sandbox: skipped (${!cred ? "no RAMP_SANDBOX or ~/.ramp-sandbox" : "APP_DATABASE_URL isn't local"}) —`);
    return;
  }
  // The URL names localhost; the server is asked too, as every suite that
  // creates workspaces does (S79).
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:ramp");
  // Must be set before lib/ramp is loaded for the live calls.
  process.env.RAMP_API_BASE = "https://demo-api.ramp.com";
  const { workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { updateWorkspaceSettings } = await import("@/lib/settings");
  const { syncOne, syncProvider, finishSync } = await import("@/lib/syncWorkspace");
  const { workspaceSettings } = await import("@/lib/settings");
  const { mintToken, ramp } = await import("@/lib/ramp");
  const { removeFailedPayments } = await import("@/lib/syncRamp");
  const { bookFeedTransaction } = await import("@/lib/feedBooking");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");
  const { accountBalances } = await import("@/lib/balances");
  const { recategorizeLine, reverseEntry } = await import("@/lib/journalEdits");
  const { teachRule } = await import("@/lib/categorize/rules");
  const { buildCategorizer } = await import("@/lib/categorize");
  const { merchantKey } = await import("@/lib/categorize/normalize");

  await cleanup();
  try {
    console.log("\n— sandbox: connect check —");
    const checked = await ramp.check(cred.clientId, cred.clientSecret);
    check("the sandbox credential passes the connect check", checked.ok, checked.ok ? undefined : checked.error);
    const bad = await ramp.check(cred.clientId, `${cred.clientSecret.slice(0, -3)}xyz`);
    check("a wrong secret is refused with what to do", !bad.ok && /client ID and secret/.test(bad.ok ? "" : bad.error), bad.ok ? "" : bad.error);

    // What Ramp says the card owes, read with a scope the sync itself doesn't ask for.
    const balanceToken = await (async () => {
      const r = await fetch("https://demo-api.ramp.com/developer/v1/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${cred.clientId}:${cred.clientSecret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials&scope=business:read",
      });
      return ((await r.json()) as { access_token: string }).access_token;
    })();
    const bal = (await (await fetch("https://demo-api.ramp.com/developer/v1/business/balance", {
      headers: { Authorization: `Bearer ${balanceToken}` },
    })).json()) as { card_balance_excluding_pending_amount: { amount: number } };
    const rampOwes = bal.card_balance_excluding_pending_amount.amount;

    console.log("\n— sandbox: a whole sync, every entity —");
    const ws = await createWorkspace({ slug: SLUG, name: "Ramp Verify Inc", ownerEmail: OWNER });
    const db = workspaceDb(ws.id);
    await updateWorkspaceSettings(db, { rampClientId: cred.clientId, rampClientSecret: cred.clientSecret });
    const first = await syncOne(db, "ramp");
    check("the first sync runs", first.ok, first.ok ? undefined : first.error);
    const r1 = first.ok ? first.result.ramp! : null;
    check("…books the history with no errors", !!r1 && r1.created > 1000 && r1.errors.length === 0, JSON.stringify(r1?.errors.slice(0, 3)));
    check("…and advances the cursor", !!(await workspaceSettings(db)).rampLastSyncAt);

    const owed = async () => {
      const b = await accountBalances(db, {});
      return { card: b.find((x) => x.code === "2010")?.signedCents ?? 0, clearing: b.find((x) => x.code === "1095")?.signedCents ?? 0 };
    };
    const after1 = await owed();
    check("the Ramp Card ends where Ramp says the card balance is, to the cent", after1.card === rampOwes, `${after1.card} vs Ramp ${rampOwes}`);

    const second = await syncOne(db, "ramp");
    check(
      "a second sync — the incremental pull, the one that sends from_date — books nothing new, with no errors",
      second.ok && second.result.ramp!.created === 0 && second.result.ramp!.errors.length === 0 && !!second.result.ramp!.fetchedThrough,
      JSON.stringify(second.ok ? second.result.ramp : second)
    );

    console.log("\n— sandbox: the paying bank, once connected, pairs with Ramp's payment —");
    const [payment, other] = await db.transaction.findMany({ where: { source: "RAMP_PAYMENT" }, orderBy: { date: "asc" }, take: 2 });
    const meow = await db.account.findFirstOrThrow({ where: { code: "1020" } });
    const uncat = await db.account.findFirstOrThrow({ where: { code: "6900" } });
    // A real Meow row's shape, so the rebuild below can replay it.
    const meowOut = (id: string, description: string, cents: number, on: Date) =>
      bookFeedTransaction(db, {
        externalId: `meow_${id}`,
        source: "MEOW_CHECKING",
        date: on,
        description,
        amountCents: -cents,
        rawPayload: {
          transactionId: id, transactionTimestamp: on.toISOString(), postedTimestamp: on.toISOString(), description,
          debitCreditMemo: "DEBIT", status: "POSTED", amount: cents / 100, payee: null,
        },
        lines: [{ accountId: uncat.id, debitCents: cents }, { accountId: meow.id, creditCents: cents }],
      });
    const DAY = 24 * 60 * 60 * 1000;
    const cents = Number(payment.amountCents);
    // Five days on: Ramp dates the payment when the ACH pull starts, the bank when it posts.
    await meowOut("zz_ramp_payment", "RAMP PAYMENT", cents, new Date(payment.date.getTime() + 5 * DAY));
    // Same amount, two days the other side of Ramp's payment, and not to Ramp: no rival for it.
    await meowOut("zz_rival", "GUSTO PAYROLL", cents, new Date(payment.date.getTime() - 2 * DAY));
    // Same amount as another Ramp payment, a day later, saying "transfer" — but not to Ramp.
    const wire = await meowOut("zz_contractor", "CONTRACTOR WIRE TRANSFER", Number(other.amountCents), new Date(other.date.getTime() + DAY));
    const done = await finishSync(db);
    check("the post-sync pass pairs the bank's Ramp payment, five days on, past a same-amount outflow to someone else", done.transfersPaired === 1, JSON.stringify(done));
    const after2 = await owed();
    check("…the card is unchanged and the clearing takes the bank's side", after2.card === after1.card && after2.clearing === after1.clearing + cents, JSON.stringify({ after1, after2, cents }));
    check("a same-amount wire that doesn't name Ramp is left alone", !(await db.transaction.findUniqueOrThrow({ where: { id: wire } })).transferPairId);
    const wireLine = await db.journalLine.findFirstOrThrow({ where: { journalEntry: { transaction: { id: wire } }, accountId: uncat.id } });
    const card2010 = await db.account.findFirstOrThrow({ where: { code: "2010" } });
    const refiled = await recategorizeLine(db, wireLine.id, card2010.id);
    check("a bank row can't be filed to the Ramp card while Ramp books its own payments", !refiled.ok && /Match transfer/.test(refiled.ok ? "" : refiled.error), JSON.stringify(refiled));
    const taught = await db.$tx((tx) => teachRule(tx, { counterparty: "RAMP BUSINESS CORP", direction: "OUT", accountId: card2010.id }, null));
    check("…nor taught as a rule", !taught.ok, JSON.stringify(taught));
    // One taught before Ramp was connected, while its payments were filed by hand.
    await db.categoryRule.create({ data: { matchKey: merchantKey("RAMP BUSINESS CORP"), direction: "OUT", accountId: card2010.id } });
    const knows = await buildCategorizer(db);
    check("…and one taught before Ramp was connected is ignored", knows.outflow("RAMP BUSINESS CORP") !== card2010.id);

    console.log("\n— sandbox: a payment Ramp later reports as returned comes back out —");
    const another = await db.transaction.findFirstOrThrow({
      where: { source: "RAMP_PAYMENT", transferPairId: null, journalEntryId: { not: null } },
      orderBy: { date: "desc" },
    });
    const raw = JSON.parse(another.rawPayload!) as { transfer: RampTransfer };
    const res = { created: 0, payments: 0, paymentsRemoved: 0, skipped: 0, errors: [] as string[], fetchedThrough: null };
    await removeFailedPayments(db, [{ ...raw.transfer, status: "RETURNED_BY_RDFI" }], res);
    const gone = await db.transaction.findUniqueOrThrow({ where: { id: another.id } });
    check("it is tombstoned, so the dedupe keeps it out", res.paymentsRemoved === 1 && gone.isIgnored && !gone.journalEntryId, JSON.stringify(res));
    const after3 = await owed();
    check("…and the card owes that much again", after3.card === after2.card + Number(another.amountCents), JSON.stringify({ after2, after3 }));
    const pairedRaw = await db.transaction.findFirstOrThrow({ where: { id: payment.id } });
    const res2 = { ...res, paymentsRemoved: 0, errors: [] as string[] };
    await removeFailedPayments(db, [{ ...(JSON.parse(pairedRaw.rawPayload!) as { transfer: RampTransfer }).transfer, status: "RETURNED_BY_RDFI" }], res2);
    check("a matched one is left for a person, and said so", res2.paymentsRemoved === 0 && /matched to a bank transaction/.test(res2.errors[0] ?? ""), JSON.stringify(res2));
    const transferEntry = await db.journalEntry.findFirstOrThrow({ where: { transaction: { transferPairId: pairedRaw.transferPairId } } });
    const revTransfer = await reverseEntry(db, transferEntry.id);
    const res4 = { ...res, paymentsRemoved: 0, errors: [] as string[] };
    await removeFailedPayments(db, [{ ...(JSON.parse(pairedRaw.rawPayload!) as { transfer: RampTransfer }).transfer, status: "RETURNED_BY_RDFI" }], res4);
    check("…and once the transfer is reversed, it is settled", revTransfer.ok && res4.errors.length === 0, JSON.stringify({ revTransfer, res4 }));
    const reversed = await db.transaction.findFirstOrThrow({
      where: { source: "RAMP_PAYMENT", transferPairId: null, isIgnored: false, journalEntryId: { not: null } },
    });
    const rev = await reverseEntry(db, reversed.journalEntryId!);
    const res3 = { ...res, paymentsRemoved: 0, errors: [] as string[] };
    await removeFailedPayments(db, [{ ...(JSON.parse(reversed.rawPayload!) as { transfer: RampTransfer }).transfer, status: "RETURNED_BY_RDFI" }], res3);
    check("one a person already reversed is settled: left alone, nothing said", rev.ok && res3.paymentsRemoved === 0 && res3.errors.length === 0, JSON.stringify({ rev, res3 }));

    console.log("\n— sandbox: a rebuild replays Ramp from the stored payloads —");
    const before = await owed();
    const rb = await rebuildJournalEntries(db);
    check("every row re-books", rb.errors.length === 0, JSON.stringify(rb.errors.slice(0, 3)));
    // The rebuild resets feed↔feed pairings; the next post-sync pass re-pairs.
    await finishSync(db);
    const after4 = await owed();
    check("…to the same card and clearing balances", after4.card === before.card && after4.clearing === before.clearing, JSON.stringify({ before, after4 }));

    console.log("\n— sandbox: one entity of several —");
    const entities = checked.ok ? checked.entities : [];
    const primary = entities.find((e) => e.is_primary) ?? entities[0];
    if (entities.length > 1 && primary) {
      await cleanup();
      const ws2 = await createWorkspace({ slug: SLUG, name: "Ramp Verify Inc", ownerEmail: OWNER });
      const db2 = workspaceDb(ws2.id);
      await updateWorkspaceSettings(db2, { rampClientId: cred.clientId, rampClientSecret: cred.clientSecret, rampEntityId: primary.id });
      const one = await syncProvider(db2, "ramp", await workspaceSettings(db2));
      const token = await mintToken(cred.clientId, cred.clientSecret);
      const theirs = await ramp.listTransactions(token, { entityId: primary.id });
      const booked = await db2.transaction.count({ where: { source: "RAMP_CARD", externalId: { startsWith: "ramp_txn_" } } });
      check("only that entity's charges are booked", !!one?.ramp && booked === theirs.items.length && booked < (r1?.created ?? 0), `${booked} vs ${theirs.items.length}`);
    } else {
      console.log("  (the sandbox has one entity; skipped)");
    }
  } finally {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
  }
}

pure()
  .then(withDatabase)
  .then(live)
  .catch((e) => {
    console.error(e);
    fail++;
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (local()) await (await import("@/lib/db")).systemDb.$disconnect().catch(() => {});
    process.exit(fail ? 1 : 0);
  });
