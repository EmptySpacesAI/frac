// SimpleFIN Bridge, held to docs/simplefin/spec.yaml.
//
//   pnpm run verify:simplefin
//
// Three parts. The client and the booking helpers are pure and run in CI's
// `check`, with fetch stubbed. Linking accounts and syncing need a local
// database (CI's db-check has one): a throwaway workspace and a bridge that
// answers from this file. The live part needs a setup token in
// SIMPLEFIN_SETUP_TOKEN (the demo one on the bridge's developer page works,
// once): it claims it, links the first account and syncs, then checks a second
// sync books nothing. Workspaces are deleted afterwards.
import { ledgerBalances, local } from "./kit";
import { simplefin, type SimplefinAccountSet, type SimplefinTxn } from "@/lib/simplefin";
import {
  linkKey,
  linksWith,
  owedAfter,
  owedFloor,
  providerIdOf,
  readLinks,
  simplefinAmountCents,
  simplefinDateOf,
  simplefinDescription,
  simplefinExternalId,
} from "@/lib/syncSimplefin";
import { syncProblem } from "@/lib/syncWorkspace";
import { bankOfSource } from "@/lib/accounts";
import { sourceLabel } from "@/lib/types";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
}

const b64 = (s: string) => Buffer.from(s).toString("base64");
const ACCESS = "https://user1:pass%2Fword@beta-bridge.simplefin.org/simplefin";
const DAY = 86_400;
const at = (day: string) => Date.parse(`${day}T12:00:00Z`) / 1000;
const txn = (id: string, day: string, amount: string, description: string, more: Partial<SimplefinTxn> = {}): SimplefinTxn => ({ id, posted: at(day), amount, description, ...more });

type Call = { url: string; init?: RequestInit };
async function withFetch<T>(answer: (call: Call) => Response, run: (calls: Call[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

async function pure() {
  console.log("\n— claiming a setup token —");
  await withFetch(
    () => new Response("nope", { status: 500 }),
    async (calls) => {
      const junk = await simplefin.claim("not a token!");
      const elsewhere = await simplefin.claim(b64("https://example.com/simplefin/claim/abc"));
      const plain = await simplefin.claim(b64("http://bridge.simplefin.org/simplefin/claim/abc"));
      const notClaim = await simplefin.claim(b64("https://bridge.simplefin.org/simplefin/accounts"));
      check("words that aren't a token are refused", !junk.ok);
      check("a token for another host is refused: the server posts only to the bridge", !elsewhere.ok && !plain.ok && !notClaim.ok);
      check("…and none of them made a request", calls.length === 0, JSON.stringify(calls.map((c) => c.url)));
    }
  );
  await withFetch(
    () => new Response("Forbidden", { status: 403 }),
    async () => {
      const used = await simplefin.claim(b64("https://bridge.simplefin.org/simplefin/claim/abc"));
      check("a token already claimed says it works once", !used.ok && /already used/.test(used.error), JSON.stringify(used));
    }
  );
  await withFetch(
    () => new Response(`${ACCESS}\n`, { status: 200 }),
    async (calls) => {
      const ok = await simplefin.claim(`  ${b64("https://beta-bridge.simplefin.org/simplefin/claim/abc")}\n`);
      check("a claim returns the access URL", ok.ok && ok.accessUrl === ACCESS, JSON.stringify(ok));
      check("…by an empty POST to the URL inside the token", calls.length === 1 && calls[0].url === "https://beta-bridge.simplefin.org/simplefin/claim/abc" && calls[0].init?.method === "POST");
    }
  );
  await withFetch(
    () => new Response("https://user:pw@evil.example/simplefin", { status: 200 }),
    async () => check("an access URL that isn't the bridge's is refused", !(await simplefin.claim(b64("https://bridge.simplefin.org/simplefin/claim/abc"))).ok)
  );

  console.log("\n— reading /accounts —");
  const body = {
    errlist: [{ code: "con.auth", msg: "Needs attention", conn_id: "c1" }, "odd"],
    connections: [{ conn_id: "c1", name: "First Bank", org_id: "o1", sfin_url: "x" }],
    accounts: [
      {
        id: "Demo Checking",
        name: "Checking",
        conn_id: "c1",
        currency: "USD",
        balance: "100.50",
        "balance-date": at("2026-03-10"),
        transactions: [txn("t1", "2026-03-05", "-12.50", "COFFEE"), { id: "t2", posted: "soon", amount: "1", description: "bad" }],
        holdings: [],
      },
    ],
  };
  await withFetch(
    () => new Response(JSON.stringify(body), { status: 200 }),
    async (calls) => {
      const set = await simplefin.accounts(ACCESS, { start: new Date("2026-03-01T00:00:00Z"), end: new Date("2026-03-11T00:00:00Z") });
      const url = new URL(calls[0].url);
      const headers = new Headers(calls[0].init?.headers);
      check("the request asks for version 2, with the dates as epoch seconds", url.searchParams.get("version") === "2" && url.searchParams.get("start-date") === "1772323200" && url.searchParams.get("end-date") === "1773187200", calls[0].url);
      check("…carries the credentials as Basic auth, not in the URL", url.username === "" && url.password === "" && headers.get("authorization") === `Basic ${b64("user1:pass/word")}`);
      check("…and never asks for pending rows", !url.searchParams.has("pending"));
      check("accounts and rows read; a row that doesn't is named, not booked", set.accounts.length === 1 && set.accounts[0].transactions.length === 1 && set.rejected.length === 1 && /row t2/.test(set.rejected[0]), JSON.stringify(set.rejected));
      check("the bank's name comes from its connection", set.connections.get("c1") === "First Bank");
      check("errors keep their code; one the bridge didn't describe is still an error", set.errors.length === 2 && set.errors[0].code === "con.auth" && set.errors[1].msg === "odd");
    }
  );
  await withFetch(
    () =>
      new Response(
        JSON.stringify({
          errlist: [{ code: "con.auth", msg: "Needs attention", conn_id: "c1", account_id: null }],
          connections: [{ conn_id: "c1", name: null, org_name: "First Bank" }],
          accounts: [{ ...body.accounts[0], transactions: [{ id: "t3", posted: at("2026-03-06"), amount: "5.00", description: "REFUND", payee: null, memo: null, transacted_at: null, pending: null }] }],
        }),
        { status: 200 }
      ),
    async () => {
      const set = await simplefin.accounts(ACCESS);
      check("an optional field sent as null doesn't turn a row, a bank's name or an error's bank away", set.rejected.length === 0 && set.accounts[0].transactions.length === 1 && set.connections.get("c1") === "First Bank" && set.errors[0].conn_id === "c1", JSON.stringify([set.rejected, set.errors]));
    }
  );
  await withFetch(
    () => new Response(JSON.stringify({ errlist: [], connections: [], accounts: [] }), { status: 200 }),
    async (calls) => {
      await simplefin.accounts(ACCESS, { balancesOnly: true });
      check("the account list alone is asked for without rows", new URL(calls[0].url).searchParams.get("balances-only") === "1");
    }
  );
  await withFetch(
    () => new Response(JSON.stringify({ errors: ["Forbidden"], accounts: [] }), { status: 403, statusText: "Forbidden" }),
    async () => {
      const e = await simplefin.accounts(ACCESS).then(
        () => null,
        (x: Error) => x
      );
      check("a 403 reads as refused credentials on the connection's row", !!e && /refused the saved credentials/.test(syncProblem([e.message]) ?? ""), e?.message);
      check("…and its message carries no credential", !!e && !/user1|pass/.test(e.message), e?.message);
    }
  );
  await withFetch(
    () => new Response("", { status: 402, statusText: "Payment Required" }),
    async () => {
      const e = await simplefin.accounts(ACCESS).then(
        () => null,
        (x: Error) => x
      );
      check("a 402 says the subscription needs a payment", !!e && /needs a payment/.test(e.message), e?.message);
    }
  );
  check("an access URL that isn't the bridge's makes no request", await simplefin.accounts("https://u:p@example.com/simplefin").then(() => false, () => true));

  console.log("\n— a row —");
  check("the day is the instant's UTC day", simplefinDateOf(txn("a", "2026-03-05", "1", "x")).toISOString() === "2026-03-05T00:00:00.000Z" && simplefinDateOf({ ...txn("a", "2026-03-05", "1", "x"), posted: Date.parse("2026-03-05T00:00:00Z") / 1000 }).toISOString() === "2026-03-05T00:00:00.000Z");
  check("amounts: positive is money in, in cents", simplefinAmountCents(txn("a", "2026-03-05", "-33293.43", "x")) === -3329343 && simplefinAmountCents(txn("a", "2026-03-05", "100", "x")) === 10000 && simplefinAmountCents(txn("a", "2026-03-05", "0.10", "x")) === 10);
  check("the words are the description, then the payee, then the memo", simplefinDescription(txn("a", "2026-03-05", "1", "  ACME   CO ")) === "ACME CO" && simplefinDescription(txn("a", "2026-03-05", "1", "", { payee: "Acme" })) === "Acme" && simplefinDescription(txn("a", "2026-03-05", "1", "", { memo: "MEMO" })) === "MEMO" && simplefinDescription(txn("a", "2026-03-05", "1", "")) === "SimpleFIN");
  const k1 = linkKey({ conn_id: "c1", id: "Demo Checking" });
  const k2 = linkKey({ conn_id: "c2", id: "Demo Checking" });
  check("an id is the account's and the row's: two banks' rows of one id stay two", simplefinExternalId(k1, txn("1797667200", "2026-03-05", "1", "x")) !== simplefinExternalId(k2, txn("1797667200", "2026-03-05", "1", "x")) && simplefinExternalId(k1, txn("7", "2026-03-05", "1", "x")).startsWith(providerIdOf(k1)));
  check("a SimpleFIN row is SimpleFIN's, by name and by connection", sourceLabel("SIMPLEFIN") === "SimpleFIN" && bankOfSource("SIMPLEFIN") === "simplefin");

  console.log("\n— the links —");
  const set = { accounts: body.accounts.map((a) => ({ ...a, transactions: [] })), connections: new Map([["c1", "First Bank"]]) } as unknown as SimplefinAccountSet;
  const first = linksWith({}, set);
  check("an account the bridge lists starts undecided", first[k1]?.decided === false && first[k1].accountId === null && first[k1].bank === "First Bank" && first[k1].name === "Checking");
  const chosen = { ...first, [k1]: { ...first[k1], accountId: "acct_1", decided: true } };
  const renamed = linksWith(chosen, { ...set, accounts: [{ ...set.accounts[0], name: "Business Checking" }] });
  check("a later listing refreshes its name and keeps the choice", renamed[k1].name === "Business Checking" && renamed[k1].accountId === "acct_1" && renamed[k1].decided);
  check("…and an account the bridge left out this time keeps its link", linksWith(chosen, { ...set, accounts: [] })[k1]?.accountId === "acct_1");
  check("stored links read back, and junk reads as none", readLinks(JSON.parse(JSON.stringify(chosen)))[k1].accountId === "acct_1" && Object.keys(readLinks("x")).length === 0 && Object.keys(readLinks(null)).length === 0);

  console.log("\n— what an account is still owed —");
  const link = (accountId: string | null, owedFrom?: string) => ({ name: "n", bank: "b", currency: "USD", accountId, decided: true, ...(owedFrom ? { owedFrom } : {}) });
  const two = { a: link("acct_a"), b: link("acct_b"), skipped: link(null) };
  const since = "2026-03-01T00:00:00.000Z";
  const missedB = owedAfter(two, { moved: true, from: since, missed: new Set(["b", "skipped"]), settled: new Set() });
  check("a bank that didn't answer is owed from where the pull began, and the others aren't held", missedB.b.owedFrom === since && missedB.a.owedFrom === undefined);
  check("…an account set not to import is owed nothing", missedB.skipped.owedFrom === undefined);
  const later = owedAfter(missedB, { moved: true, from: "2026-03-09T00:00:00.000Z", missed: new Set(["b"]), settled: new Set() });
  check("missed again, it stays owed from the first time", later.b.owedFrom === since);
  check("a pull that leaves the cursor where it was changes nothing", owedAfter(two, { moved: false, from: since, missed: new Set(["b"]), settled: new Set() }) === two);
  const settled = owedAfter(later, { moved: true, from: "2026-03-10T00:00:00.000Z", missed: new Set(), settled: new Set(["b"]) });
  check("once its bank answers and the owed days are booked, the mark goes", settled.b.owedFrom === undefined && settled.b.accountId === "acct_b");
  check("the mark survives a save and a later listing", readLinks(JSON.parse(JSON.stringify(missedB))).b.owedFrom === since && linksWith({ [k1]: { ...first[k1], accountId: "acct_1", decided: true, owedFrom: since } }, set)[k1].owedFrom === since);
  check("how far back to walk: the earliest mark", owedFloor({ a: link("x", since), b: link("y", "2026-02-01T00:00:00.000Z") }, ["a", "b"])?.toISOString() === "2026-02-01T00:00:00.000Z");
  check("…the whole history when one was never pulled, and nothing when none is owed", owedFloor({ a: link("x", since), b: link("y", "start") }, ["a", "b"]) === null && owedFloor(two, ["a", "b"]) === undefined && owedFloor(missedB, ["a"]) === undefined);

  console.log("\n— a saved connection that doesn't read —");
  const malformed = await simplefin.accounts("https://user%:pass@beta-bridge.simplefin.org/simplefin").catch((e: unknown) => e);
  check("credentials that don't decode are the usual 'connect it again', not a bare URIError", malformed instanceof Error && !(malformed instanceof URIError) && /isn't a SimpleFIN Bridge address/.test(malformed.message), String(malformed));
}

const SLUG = "zz-simplefin-verify";
const OWNER = "zz-simplefin-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:simplefin");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { saveSimplefinLinks, syncSimplefin, simplefinFeedSpan } = await import("@/lib/syncSimplefin");
  const { syncOne, syncProvider, reportedWithout, simplefinRest } = await import("@/lib/syncWorkspace");
  // Syncs here follow one another at once; the rest between them has its own check.
  const restMs = simplefinRest.ms;
  simplefinRest.ms = 0;
  const { updateWorkspaceSettings, workspaceSettings } = await import("@/lib/settings");
  const { importStatement } = await import("@/lib/csvImport");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");

  const cleanup = async () => {
    const w = await systemDb.workspace.findUnique({ where: { slug: SLUG } });
    if (w) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  const fresh = async () => {
    await cleanup();
    const ws = await createWorkspace({ slug: SLUG, name: "SimpleFIN Verify Inc", ownerEmail: OWNER });
    return workspaceDb(ws.id);
  };
  const balanced = ledgerBalances;

  // A bridge that answers from here: two banks, three accounts.
  const checking = { conn_id: "c1", id: "chk" };
  const savings = { conn_id: "c1", id: "sav" };
  const euro = { conn_id: "c2", id: "chk" };
  const today = new Date().toISOString().slice(0, 10);
  const daysAgo = (n: number) => new Date(Date.now() - n * DAY * 1000).toISOString().slice(0, 10);
  let ledger: Record<string, SimplefinTxn[]> = {};
  let errlist: SimplefinAccountSet["errors"] = [];
  let requests: Array<{ start?: Date; end?: Date; balancesOnly?: boolean }> = [];
  // The checking account again, as the bridge lists it once its bank was linked a second time.
  const chkAgain = { conn_id: "c9", id: "chk" };
  let relinked = false;
  const real = { ...simplefin };
  Object.assign(simplefin, {
    accounts: async (_url: string, opts: { start?: Date; end?: Date; balancesOnly?: boolean } = {}): Promise<SimplefinAccountSet> => {
      requests.push(opts);
      const within = (t: SimplefinTxn) => (!opts.start || t.posted * 1000 >= opts.start.getTime()) && (!opts.end || t.posted * 1000 < opts.end.getTime());
      const account = (a: { conn_id: string; id: string }, name: string, currency: string, balance: string) => ({
        ...a,
        name,
        currency,
        balance,
        "balance-date": at(today),
        transactions: opts.balancesOnly ? [] : (ledger[linkKey(a)] ?? []).filter(within),
      });
      return {
        accounts: [
          account(checking, "Checking", "USD", "1150.00"),
          account(savings, "Savings", "USD", "9000.00"),
          account(euro, "Konto", "EUR", "10.00"),
          ...(relinked ? [account(chkAgain, "Checking", "USD", "1150.00")] : []),
        ],
        connections: new Map([["c1", "First Bank"], ["c2", "Zweite Bank"], ["c9", "First Bank"]]),
        errors: errlist,
        rejected: [],
      };
    },
  });

  await cleanup();
  try {
    console.log("\n— database: nothing books until someone chooses —");
    let db = await fresh();
    ledger = { [linkKey(checking)]: [txn("t1", daysAgo(3), "-20.00", "AMAZON WEB SERVICES")] };
    await updateWorkspaceSettings(db, { simplefinAccessUrl: ACCESS });
    const listed = await syncOne(db, "simplefin");
    const links0 = readLinks((await workspaceSettings(db)).simplefinAccounts);
    check("the first sync lists the bridge's accounts and books nothing", listed.ok && listed.result.simplefin?.created === 0 && Object.keys(links0).length === 3 && (await db.transaction.count({ where: { source: "SIMPLEFIN" } })) === 0, JSON.stringify(listed));
    check("…with one request, for balances only", requests.length === 1 && requests[0].balancesOnly === true);
    check("…and the cursor stays, so the history is still to pull", (await workspaceSettings(db)).simplefinLastSyncAt === null);

    console.log("\n— database: choosing where an account books —");
    const brex = await db.account.findFirstOrThrow({ where: { code: "1010" } });
    const expense = await db.account.findFirstOrThrow({ where: { code: "5000" } });
    const refusedFeed = await saveSimplefinLinks(db, [{ key: linkKey(checking), choice: { kind: "account", accountId: brex.id } }]);
    check("another connection's bank account is refused", !refusedFeed.ok && /another connection/.test(refusedFeed.error), JSON.stringify(refusedFeed));
    const refusedType = await saveSimplefinLinks(db, [{ key: linkKey(checking), choice: { kind: "account", accountId: expense.id } }]);
    check("so is an account that isn't a bank account", !refusedType.ok && /isn't a bank account/.test(refusedType.error));
    const refusedEur = await saveSimplefinLinks(db, [{ key: linkKey(euro), choice: { kind: "new" } }]);
    check("so is an account that isn't in US dollars", !refusedEur.ok && /EUR/.test(refusedEur.error));
    check("a key the bridge never listed is refused", !(await saveSimplefinLinks(db, [{ key: "nope", choice: { kind: "new" } }])).ok);
    const mercury1070 = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    const refusedMercury = await saveSimplefinLinks(db, [{ key: linkKey(checking), choice: { kind: "account", accountId: mercury1070.id } }]);
    check("Mercury's 1070 is refused before Mercury is connected too: its first sync would book its history onto it", !refusedMercury.ok && /Mercury's own feed/.test(refusedMercury.error), JSON.stringify(refusedMercury));
    const mercuryOwn = await db.account.create({ data: { code: "1160", name: "Mercury Savings", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    await updateWorkspaceSettings(db, { mercuryApiToken: "verify-mercury-token-not-real" });
    const refusedTwice = await saveSimplefinLinks(db, [{ key: linkKey(checking), choice: { kind: "account", accountId: mercuryOwn.id } }]);
    check("with Mercury connected, an account named Mercury is refused: its own feed has the rows", !refusedTwice.ok && /count them twice/.test(refusedTwice.error), JSON.stringify(refusedTwice));
    await updateWorkspaceSettings(db, { mercuryApiToken: null });
    await db.account.delete({ where: { id: mercuryOwn.id } });
    const partial = await saveSimplefinLinks(db, [
      { key: linkKey(savings), choice: { kind: "new" } },
      { key: linkKey(euro), choice: { kind: "new" } },
    ]);
    check(
      "a save that is refused part-way leaves nothing behind: no bank account made for the choice before it",
      !partial.ok && (await db.account.count({ where: { code: { gte: "1100", lte: "1199" } } })) === 0 && !readLinks((await workspaceSettings(db)).simplefinAccounts)[linkKey(savings)].decided,
      JSON.stringify(partial)
    );
    const made = await saveSimplefinLinks(db, [
      { key: linkKey(checking), choice: { kind: "new" } },
      { key: linkKey(euro), choice: { kind: "skip" } },
    ]);
    const links1 = readLinks((await workspaceSettings(db)).simplefinAccounts);
    const bank = await db.account.findFirstOrThrow({ where: { id: links1[linkKey(checking)].accountId! } });
    check("a new bank account is made for it, named as the bank names it", made.ok && made.linked === 1 && bank.code === "1100" && bank.name === "First Bank Checking" && bank.isCash && bank.type === "ASSET", JSON.stringify([made, bank]));
    check("…and an account not to import is decided, with nothing linked", links1[linkKey(euro)].decided && links1[linkKey(euro)].accountId === null && !links1[linkKey(savings)].decided);
    const twice = await saveSimplefinLinks(db, [{ key: linkKey(savings), choice: { kind: "account", accountId: bank.id } }]);
    check("one bank account can't be fed by two SimpleFIN accounts", !twice.ok && /already feeds/.test(twice.error), JSON.stringify(twice));

    console.log("\n— database: the first pull walks back until the history runs out —");
    ledger = {
      [linkKey(checking)]: [
        txn("t1", daysAgo(3), "-20.00", "AMAZON WEB SERVICES"),
        txn("t2", daysAgo(40), "1200.00", "STRIPE TRANSFER"),
        txn("t3", daysAgo(120), "-30.00", "GITHUB"),
        txn("t0", daysAgo(2), "0.00", "ZERO"),
        txn("tp", daysAgo(1), "-5.00", "PENDING COFFEE", { pending: true }),
      ],
      [linkKey(savings)]: [txn("s1", daysAgo(5), "50.00", "INTEREST")],
    };
    requests = [];
    const firstPull = await syncOne(db, "simplefin");
    check("every posted row of the linked account books; a pending or zero one doesn't", firstPull.ok && firstPull.result.simplefin?.created === 3 && firstPull.result.simplefin.errors.length === 0, JSON.stringify(firstPull));
    check("…an unlinked account's rows don't", (await db.transaction.count({ where: { description: "INTEREST" } })) === 0);
    const spans = requests.map((r) => ((r.end?.getTime() ?? Date.now()) - r.start!.getTime()) / (DAY * 1000));
    check("…in windows of 45 days at most, newest first, stopping after two in a row with nothing", requests.length === 5 && spans.every((d) => d <= 45) && requests[0].end === undefined && requests[1].end!.getTime() === requests[0].start!.getTime(), JSON.stringify(spans));
    const held = await db.journalLine.aggregate({ where: { accountId: bank.id }, _sum: { debitCents: true, creditCents: true } });
    check("the bank account moved by exactly those rows", Number(held._sum.debitCents) - Number(held._sum.creditCents) === 115_000);
    const aws = await db.transaction.findFirstOrThrow({ where: { description: "AMAZON WEB SERVICES" }, select: { amountCents: true, source: true, providerAccountId: true, date: true, journalEntry: { select: { lines: { select: { account: { select: { code: true } } } } } } } });
    check("a row is categorised like any feed row, money out negative", Number(aws.amountCents) === -2_000 && aws.source === "SIMPLEFIN" && aws.journalEntry!.lines.some((l) => l.account.code === "5100") && aws.date.toISOString().slice(0, 10) === daysAgo(3), JSON.stringify(aws));
    const after = await workspaceSettings(db);
    const reported = (after.reportedBalances ?? {}) as Record<string, { cents: number }>;
    check("the cursor moved, and the bank's own balance is kept for the linked account only", after.simplefinLastSyncAt !== null && reported[bank.id]?.cents === 115_000 && Object.keys(reported).length === 1, JSON.stringify(reported));

    requests = [];
    simplefinRest.ms = restMs;
    const rested = await syncOne(db, "simplefin");
    simplefinRest.ms = 0;
    check("a sync within the hour of the last clean one asks the bridge nothing, and says so", rested.ok && rested.result.simplefin?.rested === true && requests.length === 0, JSON.stringify(rested));
    const again = await syncOne(db, "simplefin");
    check("a second sync books nothing, in one request from a few days back", again.ok && again.result.simplefin?.created === 0 && requests.length === 1 && !!requests[0].start && Date.now() - requests[0].start.getTime() < 20 * DAY * 1000, JSON.stringify([again, requests]));

    console.log("\n— database: a bank that didn't answer —");
    errlist = [{ code: "con.auth", msg: "Your bank needs you to sign in again.", conn_id: "c1" }];
    const before = (await workspaceSettings(db)).simplefinLastSyncAt;
    const failed = await syncOne(db, "simplefin");
    const s2 = await workspaceSettings(db);
    check("its error is said on the connection, naming the bank and what to do", failed.ok && /First Bank: Your bank needs you to sign in again\. Sign in to that bank again/.test(s2.simplefinLastError ?? ""), s2.simplefinLastError ?? "");
    check("…and the cursor stays where it was", s2.simplefinLastSyncAt?.getTime() === before?.getTime());
    // A note about how the bridge was asked is for us, not the customer.
    errlist = [{ code: "gen.api", msg: "Requested date range exceeds recommended range of 45 days." }];
    await syncOne(db, "simplefin");
    const s3 = await workspaceSettings(db);
    check("the next clean sync clears it, and a note for the developer isn't put on the row or held against the cursor", s3.simplefinLastError === null && (s3.simplefinLastSyncAt?.getTime() ?? 0) > (before?.getTime() ?? 0), s3.simplefinLastError ?? "");
    // Zweite Bank's one account was set not to import: its trouble isn't the books'.
    errlist = [{ code: "con.auth", msg: "Your bank needs you to sign in again.", conn_id: "c2" }];
    await syncOne(db, "simplefin");
    const s3b = await workspaceSettings(db);
    check("an error about a bank whose accounts were all set not to import isn't shown, and doesn't hold the cursor", s3b.simplefinLastError === null && (s3b.simplefinLastSyncAt?.getTime() ?? 0) > (s3.simplefinLastSyncAt?.getTime() ?? Infinity), s3b.simplefinLastError ?? "");
    errlist = [];

    console.log("\n— database: statements for the years before —");
    const span = await simplefinFeedSpan(db, bank.id);
    check("the feed's days on the account are known, and that it still feeds it", span?.from.toISOString().slice(0, 10) === daysAgo(120) && span?.to.toISOString().slice(0, 10) === daysAgo(3) && span.live, JSON.stringify(span));
    // The statement was downloaded today: it reaches past the feed's newest row.
    const file = `Date,Description,Amount\n${daysAgo(200)},OLD RENT,-900.00\n${daysAgo(120)},GITHUB INC,-30.00\n${daysAgo(40)},STRIPE,1200.00\n${daysAgo(1)},CARD FEE,-4.00\n`;
    const imported = await importStatement(db, { accountId: bank.id, text: file });
    check("a statement adds the days before the feed's, and leaves the feed its days and the ones after while it runs", imported.ok && imported.created === 1 && imported.leftToFeed === 3 && imported.alreadyThere === 0, JSON.stringify(imported));
    // t-late posted on a day the feed had already booked, after its last sync.
    ledger[linkKey(checking)].push(txn("t-old", daysAgo(200), "-900.00", "RENT PAYMENT"), txn("t-new", daysAgo(0), "-7.00", "TOLL"), txn("t-fee", daysAgo(1), "-4.00", "CARD FEE"), txn("t-late", daysAgo(3), "-9.00", "LATE POSTING"));
    await updateWorkspaceSettings(db, { simplefinLastSyncAt: null });
    const repull = await syncOne(db, "simplefin");
    check("…and a full pull afterwards leaves the statement's days to the statement", repull.ok && repull.result.simplefin?.created === 3 && (await db.transaction.count({ where: { description: "RENT PAYMENT" } })) === 0, JSON.stringify(repull));
    check("…with no row lost between the two: one that posts late on a day the feed had booked still lands, once", (await db.transaction.count({ where: { description: "LATE POSTING" } })) === 1 && (await db.transaction.count({ where: { description: "CARD FEE" } })) === 1);

    console.log("\n— database: changing a link —");
    const other = await db.account.create({ data: { code: "1150", name: "Other bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const moved = await saveSimplefinLinks(db, [{ key: linkKey(checking), choice: { kind: "account", accountId: other.id } }]);
    check("an account with rows in the books can't be pointed at another", !moved.ok && /another account/.test(moved.error), JSON.stringify(moved));
    const stopped = await saveSimplefinLinks(db, [{ key: linkKey(checking), choice: { kind: "skip" } }]);
    requests = [];
    const quiet = await syncOne(db, "simplefin");
    check("one that is stopped books nothing more", stopped.ok && stopped.linked === 0 && quiet.ok && quiet.result.simplefin?.created === 0 && requests[0]?.balancesOnly === true);
    const stoppedSpan = await simplefinFeedSpan(db, bank.id);
    check("…its days stay the feed's for a later statement, though nothing links to the account", stoppedSpan !== null && !stoppedSpan.live && stoppedSpan.from.toISOString().slice(0, 10) === daysAgo(120), JSON.stringify(stoppedSpan));
    const overlap = await importStatement(db, { accountId: bank.id, text: `Date,Description,Amount\n${daysAgo(40)},STRIPE,1200.00\n` });
    check("…so a statement of them books nothing twice", overlap.ok && overlap.created === 0 && overlap.leftToFeed === 1, JSON.stringify(overlap));
    check("…and the bank's balance for it goes: no sync will refresh it", !(bank.id in (((await workspaceSettings(db)).reportedBalances ?? {}) as object)));
    const resumed = await saveSimplefinLinks(db, [{ key: linkKey(checking), choice: { kind: "account", accountId: bank.id } }]);
    check("…and can be started again on the account its rows are on", resumed.ok && resumed.linked === 1 && (await workspaceSettings(db)).simplefinLastSyncAt === null, JSON.stringify(resumed));
    await db.account.update({ where: { id: bank.id }, data: { isArchived: true } });
    const orphaned = await syncSimplefin(db, ACCESS, readLinks((await workspaceSettings(db)).simplefinAccounts));
    check("a link to an archived account is said, not booked into", orphaned.created === 0 && orphaned.errors.some((e) => /archived or no longer a bank account/.test(e)), JSON.stringify(orphaned.errors));
    await db.account.update({ where: { id: bank.id }, data: { isArchived: false } });

    console.log("\n— database: an account linked while a sync runs —");
    const stale = await workspaceSettings(db);
    const late = await saveSimplefinLinks(db, [{ key: linkKey(savings), choice: { kind: "new" } }]);
    await syncProvider(db, "simplefin", stale);
    const s4 = await workspaceSettings(db);
    check(
      "a sync that began before the link keeps it, and doesn't move the cursor past that account's history",
      late.ok && late.linked === 1 && s4.simplefinLastSyncAt === null && !!readLinks(s4.simplefinAccounts)[linkKey(savings)].accountId && (await db.transaction.count({ where: { description: "INTEREST" } })) === 0,
      JSON.stringify(s4.simplefinAccounts)
    );
    const caught = await syncOne(db, "simplefin");
    check("…and the next one pulls it", caught.ok && (await db.transaction.count({ where: { description: "INTEREST" } })) === 1 && (await workspaceSettings(db)).simplefinLastSyncAt !== null, JSON.stringify(caught));

    console.log("\n— database: a bank linked again at the bridge —");
    relinked = true;
    ledger[linkKey(chkAgain)] = ledger[linkKey(checking)];
    await syncOne(db, "simplefin");
    // In one save, the new one named first: the order they are stored in is the database's.
    const swapped = await saveSimplefinLinks(db, [
      { key: linkKey(chkAgain), choice: { kind: "account", accountId: bank.id } },
      { key: linkKey(checking), choice: { kind: "skip" } },
    ]);
    const rowsBefore = await db.transaction.count({ where: { source: "SIMPLEFIN" } });
    const second = await syncOne(db, "simplefin");
    check(
      "its new id, pointed at the account its old one fed, doesn't book the same rows a second time",
      swapped.ok && swapped.linked === 1 && second.ok && second.result.simplefin?.created === 0 && (await db.transaction.count({ where: { source: "SIMPLEFIN" } })) === rowsBefore,
      JSON.stringify([swapped, second])
    );

    console.log("\n— database: the rest of the books —");
    const rebuilt = await rebuildJournalEntries(db);
    check("a rebuild replays SimpleFIN rows", rebuilt.errors.length === 0 && rebuilt.rebuilt >= 4, JSON.stringify(rebuilt));
    check("the trial balance proves out", await balanced(db));
    const without = await reportedWithout(db, "simplefin");
    check("disconnecting takes the linked account's reported balance with it", "reportedBalances" in without && Object.keys(without.reportedBalances as object).length === 0, JSON.stringify(without));
  } finally {
    Object.assign(simplefin, real);
    simplefinRest.ms = restMs;
    await cleanup();
  }

  const setupToken = process.env.SIMPLEFIN_SETUP_TOKEN;
  if (!setupToken) {
    console.log("\n— live: skipped (no SIMPLEFIN_SETUP_TOKEN) —");
    return;
  }
  console.log("\n— live: the bridge itself —");
  simplefinRest.ms = 0;
  try {
    const db = await fresh();
    const claimed = await simplefin.claim(setupToken);
    check("the setup token claims", claimed.ok, JSON.stringify(claimed.ok ? "ok" : claimed));
    if (!claimed.ok) return;
    check("…and a second claim of it is refused as used", !(await simplefin.claim(setupToken)).ok);
    await updateWorkspaceSettings(db, { simplefinAccessUrl: claimed.accessUrl });
    await syncOne(db, "simplefin");
    const links = readLinks((await workspaceSettings(db)).simplefinAccounts);
    const withRows = Object.entries(links).filter(([, l]) => l.currency === "USD");
    check("the bridge lists accounts", withRows.length > 0, JSON.stringify(links));
    const linked = await saveSimplefinLinks(db, withRows.slice(0, 2).map(([key]) => ({ key, choice: { kind: "new" as const } })));
    const pulled = await syncOne(db, "simplefin");
    check("a first pull books rows, with no errors", linked.ok && pulled.ok && (pulled.result.simplefin?.created ?? 0) > 0 && pulled.result.simplefin?.errors.length === 0, JSON.stringify(pulled));
    const count = await db.transaction.count({ where: { source: "SIMPLEFIN" } });
    const second = await syncOne(db, "simplefin");
    // The demo's rows are made up as it is asked, a few new each hour: none
    // already booked may book again.
    check("a second sync books no row twice", second.ok && (await db.transaction.count({ where: { source: "SIMPLEFIN" } })) - count === (second.result.simplefin?.created ?? -1), JSON.stringify(second));
    check("the trial balance proves out", await balanced(db));
  } finally {
    await cleanup();
  }
}

pure()
  .then(withDatabase)
  .catch((e) => {
    console.error(e);
    fail++;
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (local()) await (await import("@/lib/db")).systemDb.$disconnect().catch(() => {});
    process.exit(fail ? 1 : 0);
  });
