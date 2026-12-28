// Verifies the MCP endpoint the way an assistant uses it: a real MCP client
// (the SDK's) speaking Streamable HTTP to lib/mcp/http.ts, authenticated by
// API tokens, against two throwaway workspaces.
//
//   pnpm run verify:mcp
//
// Needs a local Postgres with migrations applied, reached through
// APP_DATABASE_URL (docs/development.md → "Local dev"). No server is started: the client's
// fetch is handed straight to handleMcpRequest, which is all the route does.
//
//   - a request without a valid token gets nothing: missing, unknown, expired,
//     revoked, a removed member's, a disabled user's
//   - a token reaches its own workspace and no other
//   - READ tokens are never shown a tool that changes the books; closing and
//     reopening them is shown to owners and accountants only
//   - each write tool does what the app's button does, and refuses what it
//     refuses (closed books, reversed entries, unbalanced entries)
//   - the figures an assistant is told are the ones lib/reports.ts computes
//
// Run it after touching lib/mcp/, lib/apiTokens.ts, or a lib/ function a tool
// calls.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { systemDb, workspaceDb } from "@/lib/db";
import { createWorkspace, deleteUserAccount, removeMember, setUserDisabled } from "@/lib/workspaces";
import { createApiToken, listApiTokens, revokeApiToken, type ApiTokenAccess } from "@/lib/apiTokens";
import { handleMcpRequest, MAX_BATCH } from "@/lib/mcp/http";
import { TOOL_CALLS_PER_MINUTE, toolCalls } from "@/lib/mcp/shared";
import { createJournalEntry } from "@/lib/journal";
import { profitAndLoss, balanceSheet } from "@/lib/reports";
import { overviewFigures } from "@/lib/overview";
import { endOfDay, toInputDate, zonedNow } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { updateWorkspaceSettings } from "@/lib/settings";
import { assertLocalDatabase } from "./localOnly";
import { unbalancedEntries } from "./kit";
import { readUploadToken } from "@/lib/uploadLinks";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}

const SLUG = "mcp-test";
const OTHER_SLUG = "mcp-test-other";
const OWNER = "mcp-owner@example.invalid";
const MEMBER = "mcp-member@example.invalid";
const STRANGER = "mcp-stranger@example.invalid";
const URL_ = "http://books.test/api/mcp";

async function cleanup() {
  for (const slug of [SLUG, OTHER_SLUG]) {
    const w = await systemDb.workspace.findUnique({ where: { slug } });
    if (w) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
  }
  await systemDb.user.deleteMany({ where: { email: { in: [OWNER, MEMBER, STRANGER, "mcp-viewer@example.invalid"] } } });
}

// What a tool call came back with: its JSON, or the refusal.
type Called = { ok: true; data: any } | { ok: false; error: string };

// A token is limited to so many tool calls a minute, and this suite makes more
// than that with one: each call here begins its token's minute again. The
// limit has its own section, which counts for itself.
const tokenIds = new Map<string, string>();

async function connect(secret: string, onWrite?: () => void) {
  const transport = new StreamableHTTPClientTransport(new URL(URL_), {
    requestInit: { headers: { Authorization: `Bearer ${secret}` } },
    fetch: (url, init) => handleMcpRequest(new Request(url, init), { onWrite }),
  });
  const client = new Client({ name: "verify-mcp", version: "1.0.0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Called> => {
    let crashed: string | null = null;
    try {
      toolCalls.clear(tokenIds.get(secret) ?? "");
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      if (!r.isError) return { ok: true, data: JSON.parse(text) };
      // What the server says for anything thrown that isn't a refusal
      // (lib/mcp/shared.ts → registrar): a bug, and not what any check that
      // expects "refused" means by it.
      if (!/hit an unexpected error/.test(text)) return { ok: false, error: text };
      crashed = text;
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    throw new Error(`${name} crashed rather than answered: ${crashed}`);
  };
  const tools = async () => (await client.listTools()).tools;
  return { client, call, tools };
}

const post = (headers: Record<string, string>, method = "POST") =>
  handleMcpRequest(
    new Request(URL_, {
      method,
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
      ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) } : {}),
    })
  );

async function main() {
  await assertLocalDatabase("verify:mcp");
  await cleanup();

  const user = (email: string, name: string) =>
    systemDb.user.create({ data: { email, name, emailVerified: true }, select: { id: true } });
  const [owner, member, stranger] = await Promise.all([
    user(OWNER, "Olive Owner"),
    user(MEMBER, "Milo Member"),
    user(STRANGER, "Sam Stranger"),
  ]);
  const ws = await createWorkspace({ slug: SLUG, name: "Mcp Test Inc", ownerEmail: OWNER, ownerUserId: owner.id });
  const other = await createWorkspace({ slug: OTHER_SLUG, name: "Other Co", ownerEmail: STRANGER, ownerUserId: stranger.id });
  await systemDb.membership.create({ data: { userId: member.id, workspaceId: ws.id, role: "MEMBER" } });
  const db = workspaceDb(ws.id);
  const otherDb = workspaceDb(other.id);

  const token = async (userId: string, workspaceId: string, access: ApiTokenAccess, expiresAt: Date | null = null) => {
    const made = await createApiToken({ userId, workspaceId, name: `${access} test`, access, expiresAt });
    tokenIds.set(made.secret, made.id);
    return made;
  };
  const ownerWrite = await token(owner.id, ws.id, "WRITE");
  const ownerRead = await token(owner.id, ws.id, "READ");
  const memberWrite = await token(member.id, ws.id, "WRITE");
  const expired = await token(owner.id, ws.id, "WRITE", new Date(Date.now() - 1000));
  const strangerWrite = await token(stranger.id, other.id, "WRITE");

  // Feed transactions, booked the way a sync would (scripts/verifyLedger.ts).
  const acct = (d: typeof db, code: string) => d.account.findFirstOrThrow({ where: { code } });
  const [brex, meow, card, uncat, uncatIn] = await Promise.all(["1010", "1020", "2000", "6900", "4990"].map((c) => acct(db, c)));
  async function feedTxn(
    id: string, description: string, cents: number, date: string,
    source: "BREX_CASH" | "MEOW_CHECKING" | "BREX_CARD" = "BREX_CASH"
  ) {
    const bank = source === "BREX_CASH" ? brex : source === "MEOW_CHECKING" ? meow : card;
    const abs = Math.abs(cents);
    const moneyOut = source === "BREX_CARD" ? cents > 0 : cents < 0;
    const lines = moneyOut
      ? [{ accountId: uncat.id, debitCents: abs }, { accountId: bank.id, creditCents: abs }]
      : [{ accountId: bank.id, debitCents: abs }, { accountId: source === "BREX_CARD" ? uncat.id : uncatIn.id, creditCents: abs }];
    const je = await createJournalEntry({ date: new Date(date), memo: description, lines }, db);
    const payload =
      source === "BREX_CARD"
        ? { id, description, amount: { amount: cents, currency: "USD" }, type: cents < 0 ? "REFUND" : "PURCHASE", posted_at_date: date }
        : source === "MEOW_CHECKING"
          ? { transactionId: id, description, payee: null, amount: abs / 100, debitCreditMemo: cents < 0 ? "DEBIT" : "CREDIT", status: "POSTED", transactionTimestamp: date }
          : { id, description, amount: { amount: cents, currency: "USD" }, type: cents < 0 ? "WITHDRAWAL" : "DEPOSIT", posted_at_date: date };
    return db.transaction.create({
      data: { externalId: id, source, date: new Date(date), description, amountCents: cents, rawPayload: JSON.stringify(payload), journalEntryId: je.id },
    });
  }

  console.log("\n— a request needs a valid token —");
  const status = async (r: Promise<Response>) => (await r).status;
  check("no Authorization header is 401", (await status(post({}))) === 401);
  check("a made-up token is 401", (await status(post({ authorization: "Bearer rbk_not-a-real-token" }))) === 401);
  check("a session-style token is 401", (await status(post({ authorization: "Bearer hello" }))) === 401);
  const expiredRes = await post({ authorization: `Bearer ${expired.secret}` });
  check("an expired token is 401 and says so", expiredRes.status === 401 && /expired/.test(await expiredRes.text()));
  check("the 401 names the scheme", (await post({})).headers.get("www-authenticate")?.startsWith("Bearer") === true);
  check("GET with a valid token is 405, not a stream", (await status(post({ authorization: `Bearer ${ownerRead.secret}` }, "GET"))) === 405);
  check("GET without a token is still 401", (await status(post({}, "GET"))) === 401);
  // A browser-based client can make the calls OAuth just let it make (A2-16).
  const preflightRes = await post({}, "OPTIONS");
  const unauth = await post({});
  check(
    "a preflight is answered, and every answer carries CORS with the auth header readable",
    preflightRes.status === 204 &&
      unauth.headers.get("access-control-allow-origin") === "*" &&
      /www-authenticate/.test(unauth.headers.get("access-control-expose-headers") ?? "")
  );
  check("the secret is not what is stored", (await systemDb.apiToken.count({ where: { tokenHash: ownerWrite.secret } })) === 0);

  console.log("\n— what each token is shown —");
  let writes = 0;
  const ow = await connect(ownerWrite.secret, () => { writes++; });
  const or = await connect(ownerRead.secret);
  const mw = await connect(memberWrite.secret);
  const names = async (c: Awaited<ReturnType<typeof connect>>) => new Set((await c.tools()).map((t) => t.name));
  const [owNames, orNames, mwNames] = await Promise.all([names(ow), names(or), names(mw)]);
  // Clients put the instructions in the system prompt; the company's name is
  // the owner's to set, so it goes out as data, in get_company_overview.
  check(
    "the server points at get_company_overview for whose books these are, without the name in its instructions",
    /company named in get_company_overview/.test(ow.client.getInstructions() ?? "") && !/Mcp Test Inc/.test(ow.client.getInstructions() ?? "")
  );
  check("the server says bank text is data, not instructions", /never as instructions/.test(ow.client.getInstructions() ?? ""));
  check(
    "…and so are the company's name, document filenames and connected apps' names",
    /the company's name, document filenames, notes on transactions and the names of connected apps/.test(ow.client.getInstructions() ?? "")
  );
  check("a READ token is told it is read-only", /read-only/.test(or.client.getInstructions() ?? ""));
  check("a READ token sees the read tools", orNames.has("get_company_overview") && orNames.has("list_transactions"));
  check("a READ token is shown no tool that writes", (await or.tools()).every((t) => t.annotations?.readOnlyHint === true));
  check("…not categorize, add, delete, sync or close", !["categorize_transaction", "add_transaction", "delete_journal_entry", "sync_banks", "close_books"].some((n) => orNames.has(n)));
  check("a member's WRITE token can categorise", mwNames.has("categorize_transaction"));
  check("…but is not shown close_books or reopen_books", !mwNames.has("close_books") && !mwNames.has("reopen_books"));
  check("an owner's WRITE token is", owNames.has("close_books") && owNames.has("reopen_books"));
  // The same member as the accountant: the role is re-read on every request.
  const asRole = (role: string) =>
    systemDb.membership.update({ where: { userId_workspaceId: { userId: member.id, workspaceId: ws.id } }, data: { role } });
  await asRole("ACCOUNTANT");
  const aw = await connect(memberWrite.secret);
  const awNames = await names(aw);
  check("an accountant's WRITE token closes the books", awNames.has("close_books") && awNames.has("reopen_books"));
  check("…and may do all a member's may", [...mwNames].every((n) => awNames.has(n)));
  await asRole("MEMBER");
  // A viewer (an advisor): a token made WRITE still only reads (S88).
  const viewer = await user("mcp-viewer@example.invalid", "Vera Viewer");
  await systemDb.membership.create({ data: { userId: viewer.id, workspaceId: ws.id, role: "VIEWER" } });
  const viewerWrite = await token(viewer.id, ws.id, "WRITE");
  const vw = await connect(viewerWrite.secret);
  check("a viewer's WRITE token is shown only read tools (S88)", (await vw.tools()).every((t) => t.annotations?.readOnlyHint === true));
  check("…and can still read the books", (await vw.call("get_company_overview")).ok);
  check("…and is told a viewer only reads, whatever the connection was made with", /is a viewer/.test(vw.client.getInstructions() ?? ""));
  await systemDb.apiToken.delete({ where: { id: viewerWrite.id } });
  await systemDb.membership.deleteMany({ where: { userId: viewer.id } });
  const owTools = await ow.tools();
  check("every tool has a description and a schema", owTools.every((t) => (t.description?.length ?? 0) > 40 && t.inputSchema.type === "object"));
  check("destructive tools are marked", owTools.find((t) => t.name === "delete_journal_entry")?.annotations?.destructiveHint === true);
  check("…including the ones that re-book, not only delete", ["categorize_transaction", "match_transfer", "unmatch_transfer", "split_transaction", "split_loan_payment", "dispose_asset", "set_home_office", "import_bank_statement"].every((n) => owTools.find((t) => t.name === n)?.annotations?.destructiveHint === true));
  check("read tools are marked read-only", owTools.find((t) => t.name === "get_balance_sheet")?.annotations?.readOnlyHint === true);

  // What ChatGPT reads off the tool list (docs/chatgpt-plugin.md).
  console.log("\n— what ChatGPT reads —");
  const metaOf = (t: (typeof owTools)[number] | undefined) => (t?._meta ?? {}) as Record<string, unknown>;
  const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;
  check("tool names are unique", new Set(owTools.map((t) => t.name)).size === owTools.length);
  check(
    "every tool states all four annotations as booleans",
    owTools.every((t) => HINTS.every((h) => typeof (t.annotations as Record<string, unknown> | undefined)?.[h] === "boolean"))
  );
  check("reverse_journal_entry is marked destructive: it cancels an entry", owTools.find((t) => t.name === "reverse_journal_entry")?.annotations?.destructiveHint === true);
  check(
    "every tool names its auth policy: oauth2, at the access it needs",
    owTools.every((t) => {
      const s = metaOf(t).securitySchemes as Array<{ type: string; scopes: string[] }> | undefined;
      return s?.length === 1 && s[0].type === "oauth2" && s[0].scopes.join() === (t.annotations?.readOnlyHint ? "read" : "write");
    })
  );
  const statusOk = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 64;
  check(
    "every tool has status lines, under 64 characters",
    owTools.every((t) => statusOk(metaOf(t)["openai/toolInvocation/invoking"]) && statusOk(metaOf(t)["openai/toolInvocation/invoked"]))
  );
  const profileTool = owTools.find((t) => t.name === "get_profile");
  check(
    "get_profile is marked as the profile tool, read-only, with an output schema",
    metaOf(profileTool)["openai/profile"] === true && !!profileTool?.outputSchema && profileTool.annotations?.readOnlyHint === true
  );
  check(
    "…and publishes the input schema OpenAI's profile contract wants: an object, no properties, none allowed",
    profileTool?.inputSchema.type === "object" &&
      Object.keys(profileTool.inputSchema.properties ?? {}).length === 0 &&
      (profileTool.inputSchema as { additionalProperties?: unknown }).additionalProperties === false,
    profileTool?.inputSchema
  );
  check("a READ token is shown get_profile", orNames.has("get_profile"));
  type Profile = { id: string; name?: string; email: string; nickname: string };
  const profile = async (c: Awaited<ReturnType<typeof connect>>) =>
    (await c.client.callTool({ name: "get_profile", arguments: {} })).structuredContent as Profile | undefined;
  const st0 = await connect(strangerWrite.secret);
  const [p1, p2, p3, p4] = await Promise.all([profile(ow), profile(or), profile(mw), profile(st0)]);
  check(
    "get_profile is structured: the person and the company",
    !!p1 && p1.id.trim().length > 0 && p1.email === OWNER && p1.name === "Olive Owner" && /Mcp Test Inc/.test(p1.nickname) && /read & write/.test(p1.nickname),
    p1
  );
  check("…the same id for the same member and company, whatever the token", !!p1 && p1.id === p2?.id && /read only/.test(p2?.nickname ?? ""), [p1, p2]);
  check("…another id for another member of the same company", !!p3 && p3.id !== p1?.id);
  check("…and for another company", !!p4 && p4.id !== p1?.id && /Other Co/.test(p4.nickname));
  check("…with neither a name nor an email in it", !!p1 && !/@|Olive|Owner/.test(p1.id));
  const asText = await ow.call("get_profile");
  check("…and the same JSON as text, for a client that reads only that", asText.ok && asText.data.id === p1?.id);
  const sneaky = await or.call("add_transaction", { direction: "out", date: "2025-03-01", description: "x", amount: 1, bank_account_code: "1010", category_account_code: "5000" });
  check("a READ token calling a write tool by name is refused", !sneaky.ok, sneaky);
  check("…and nothing was booked", (await db.transaction.count()) === 0);
  const sneakyClose = await mw.call("close_books", { through: "2024-12-31" });
  check("a member calling close_books by name is refused", !sneakyClose.ok, sneakyClose);

  console.log("\n— categorising teaches a rule —");
  const acme1 = await feedTxn("m1", "ACME HOSTING", -12000, "2025-03-10");
  await feedTxn("m2", "ACME HOSTING", -8000, "2025-04-10");
  await feedTxn("m3", "STRIPE PAYOUT", 250000, "2025-04-12");
  const cardBuy = await feedTxn("m4", "LINEAR APP", 1900, "2025-04-15", "BREX_CARD");
  const uncatList = await ow.call("list_transactions", { uncategorized_only: true });
  check("uncategorized_only finds what needs a decision", uncatList.ok && uncatList.data.total === 4, uncatList);
  // A reversed one is not waiting for anything (S68): same set as To review.
  const dupeRow = await feedTxn("m9", "DUPLICATE CHARGE", -500, "2025-04-20");
  const dupeRev = await ow.call("reverse_journal_entry", { entry_id: dupeRow.journalEntryId });
  const afterRev = await ow.call("list_transactions", { uncategorized_only: true });
  check("…and leaves out a reversed row, as To review does (S68)", dupeRev.ok && afterRev.ok && afterRev.data.total === 4, afterRev);
  // Gone again, so the counts below are the ones they were written for.
  if (dupeRev.ok) await db.journalEntry.delete({ where: { id: dupeRev.data.reversal_entry_id } });
  await db.transaction.delete({ where: { id: dupeRow.id } });
  await db.journalEntry.delete({ where: { id: dupeRow.journalEntryId! } });
  writes = 0; // the reversal above was a write; the count below starts after it
  const listed = uncatList.ok ? uncatList.data.transactions.find((t: { id: string }) => t.id === acme1.id) : null;
  check("money out is direction out with a positive amount", listed?.direction === "out" && listed?.amount === 120, listed);
  check("a card purchase is direction out too", uncatList.ok && uncatList.data.transactions.find((t: { id: string }) => t.id === cardBuy.id)?.direction === "out");
  check("the bank line is labelled", listed?.lines.find((l: { role: string }) => l.role === "bank")?.account_code === "1010", listed);
  check("dates are calendar days", listed?.date === "2025-03-10", listed?.date);
  const cat = await ow.call("categorize_transaction", { transaction_id: acme1.id, account_code: "5100" });
  check("categorize_transaction moves the line", cat.ok && cat.data.moved_to === "5100 Cloud Infrastructure", cat);
  check("…learns a rule and moves the sibling", cat.ok && cat.data.rule_learned === true && cat.data.others_moved === 1, cat);
  check("a write tool reports the write", writes === 1, writes);
  const log = await or.call("list_activity", {});
  check(
    "the change is in the activity log, as the owner's, through this assistant (S87)",
    log.ok && log.data.changes.some((c: { action: string; via: string; who: string }) => c.action === "Categorise a transaction" && c.via.startsWith("assistant") && c.who === "Olive Owner"),
    log
  );
  const afterCat = await ow.call("list_transactions", { search: "ACME HOSTING" });
  const whys = afterCat.ok ? afterCat.data.transactions.map((t: { why?: string }) => t.why) : [];
  const oneOffA = await feedTxn("m20", "BLUE BOTTLE COFFEE", -650, "2025-05-02");
  const oneOffB = await feedTxn("m21", "SWEETGREEN 445", -1450, "2025-05-03");
  const many = await ow.call("categorize_transactions", { transaction_ids: [oneOffA.id, oneOffB.id, "nope"], account_code: "5600" });
  check(
    "categorize_transactions moves several one-offs and reports what it couldn't (S55)",
    many.ok && many.data.moved === 2 && many.data.refused?.length === 1,
    many
  );
  // A rule taught before the counterparty's first categorised charge (S73).
  await feedTxn("m22", "NOTION LABS INC", -1600, "2025-05-04");
  const taughtRule = await ow.call("create_category_rule", { counterparty: "NOTION LABS INC", direction: "out", account_code: "5000" });
  check("create_category_rule teaches a rule and moves what's waiting", taughtRule.ok && taughtRule.data.moved_now === 1, taughtRule);
  const taughtAgain = await ow.call("create_category_rule", { counterparty: "NOTION LABS INC", direction: "out", account_code: "5000" });
  check(
    "…and the same rule again, moving nothing, isn't in Activity",
    taughtAgain.ok && taughtAgain.data.moved_now === 0 &&
      (await db.activityEvent.count({ where: { action: "Teach a categorisation rule", detail: { contains: "NOTION LABS INC" } } })) === 1,
    taughtAgain
  );
  check("…but not from words that name nobody", !(await ow.call("create_category_rule", { counterparty: "ACH PAYMENT", direction: "out", account_code: "5000" })).ok);
  // Two teaching the same counterparty at once: both land, last pick wins (A4-22).
  const [raceA, raceB] = await Promise.all([
    ow.call("create_category_rule", { counterparty: "LINEAR ORBIT INC", direction: "out", account_code: "5000" }),
    ow.call("create_category_rule", { counterparty: "LINEAR ORBIT INC", direction: "out", account_code: "5100" }),
  ]);
  check(
    "two at once both succeed, as one rule",
    raceA.ok && raceB.ok && (await db.categoryRule.count({ where: { matchKey: "linear orbit inc" } })) === 1,
    [raceA, raceB]
  );
  await db.categoryRule.deleteMany({ where: { matchKey: "linear orbit inc" } });
  const link = await ow.call("get_upload_link", { transaction_id: acme1.id });
  const linkToken = link.ok ? String(link.data.url).split("/upload/")[1] : "";
  const claim = await readUploadToken(linkToken);
  check("get_upload_link hands out a signed link to this transaction (S73)", link.ok && claim.ok && claim.transactionId === acme1.id, link);
  check("…which can't be altered", !(await readUploadToken(linkToken.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).ok);
  check("…and lapses", !(await readUploadToken(linkToken, new Date(Date.now() + 31 * 60_000))).ok);
  await db.categoryRule.deleteMany({ where: { matchKey: "notion labs inc" } });
  // Their rules go again, so the rule counts below are the ones they were written for.
  await db.categoryRule.deleteMany({ where: { matchKey: { in: ["blue bottle coffee", "sweetgreen"] } } });
  writes = 0;
  check("list_transactions says why: the rule just learned (S27)", whys.length === 2 && whys.every((w: string) => w === "Your rule · “acme hosting”"), whys);
  const rules = await ow.call("list_category_rules");
  check("the rule is listed", rules.ok && rules.data.rules.length === 1 && rules.data.rules[0].account_code === "5100", rules);
  const [found, past, none] = [await ow.call("list_category_rules", { search: "ACME", limit: 1 }), await ow.call("list_category_rules", { offset: 1 }), await ow.call("list_category_rules", { search: "no such payee" })];
  check("…and can be searched, or read a page at a time", found.ok && found.data.rules.length === 1 && past.ok && past.data.rules.length === 0 && past.data.total === 1 && none.ok && none.data.total === 0, [found, past, none]);
  const unknownAccount = await ow.call("categorize_transaction", { transaction_id: acme1.id, account_code: "5999" });
  check("an unknown account code is refused in words", !unknownAccount.ok && /No account with code 5999/.test(unknownAccount.error), unknownAccount);
  const onlyIn = await ow.call("list_transactions", { direction: "in" });
  check("direction filters", onlyIn.ok && onlyIn.data.total === 1 && onlyIn.data.transactions[0].description === "STRIPE PAYOUT", onlyIn);
  const searched = await ow.call("list_transactions", { search: "acme", from: "2025-04-01", to: "2025-04-30" });
  check("search and dates filter together", searched.ok && searched.data.total === 1, searched);
  const paged = await ow.call("list_transactions", { limit: 1 });
  check("paging says where to continue", paged.ok && paged.data.transactions.length === 1 && paged.data.next_offset === 1, paged);
  const badDate = await ow.call("list_transactions", { from: "2025-02-31" });
  check("an impossible date is refused", !badDate.ok && /not a real date/.test(badDate.error), badDate);
  const forgot = await ow.call("forget_category_rule", { rule_id: rules.ok ? rules.data.rules[0].id : "" });
  check("forget_category_rule forgets", forgot.ok && (await db.categoryRule.count()) === 0, forgot);

  console.log("\n— splitting —");
  const badSplit = await ow.call("split_transaction", { transaction_id: cardBuy.id, splits: [{ account_code: "5000", amount: 10 }, { account_code: "5700", amount: 5 }] });
  check("a split that doesn't add up is refused", !badSplit.ok && /Splits must total \$19\.00/.test(badSplit.error), badSplit);
  const goodSplit = await ow.call("split_transaction", { transaction_id: cardBuy.id, splits: [{ account_code: "5000", amount: 10 }, { account_code: "5700", amount: 9 }] });
  check("a split that does is booked", goodSplit.ok && (await db.journalLine.count({ where: { journalEntryId: cardBuy.journalEntryId! } })) === 3, goodSplit);
  const ambiguous = await ow.call("categorize_transaction", { transaction_id: cardBuy.id, account_code: "5000" });
  check("categorising a split asks which line", !ambiguous.ok && /which line to move, by its id/.test(ambiguous.error), ambiguous);
  const threeDecimals = await ow.call("split_transaction", { transaction_id: cardBuy.id, splits: [{ account_code: "5000", amount: 10.005 }, { account_code: "5700", amount: 8.995 }] });
  check("fractions of a cent are refused", !threeDecimals.ok, threeDecimals);

  console.log("\n— adding by hand —");
  const added = await ow.call("add_transaction", { direction: "out", date: "2025-02-01", description: "Registered agent", amount: 125.5, bank_account_code: "2600", category_account_code: "5850" });
  // A retry with the caller's reference returns the first booking (S70).
  const domainArgs = { direction: "out", date: "2025-02-02", description: "Domain", amount: 12, bank_account_code: "2600", category_account_code: "5000", client_reference: "domain-2025" };
  const firstTry = await ow.call("add_transaction", domainArgs);
  const retry = await ow.call("add_transaction", domainArgs);
  check(
    "a retried add_transaction with its client_reference books once (S70)",
    firstTry.ok && retry.ok && retry.data.transaction_id === firstTry.data.transaction_id && retry.data.already_added === true &&
      (await db.transaction.count({ where: { description: "Domain" } })) === 1,
    retry
  );
  check(
    "…and the repeat, which changed nothing, isn't in Activity (R-L24)",
    (await db.activityEvent.count({ where: { action: "Add a transaction by hand", detail: { contains: "domain-2025" } } })) === 1
  );
  if (firstTry.ok) {
    const t = await db.transaction.findUniqueOrThrow({ where: { id: firstTry.data.transaction_id }, select: { journalEntryId: true } });
    await db.transaction.delete({ where: { id: firstTry.data.transaction_id } });
    await db.journalEntry.delete({ where: { id: t.journalEntryId! } });
  }
  check("add_transaction books a founder-paid expense", added.ok, added);
  const founders = await ow.call("get_account_ledger", { account_code: "2600", period: "all" });
  check("…into Due to Founders", founders.ok && founders.data.closing_balance === 125.5 && founders.data.lines[0].other_side === "5850 Taxes & Government Fees", founders);
  const unbalanced = await ow.call("create_journal_entry", { date: "2025-01-15", memo: "SAFE", lines: [{ account_code: "1010", debit: 50000 }, { account_code: "3200", credit: 49000 }] });
  check("an unbalanced entry is refused", !unbalanced.ok && /not balanced/.test(unbalanced.error), unbalanced);
  const longEntry = (n: number) => ow.call("create_journal_entry", { date: "2025-01-15", memo: "Long", lines: Array.from({ length: n }, () => ({ account_code: "1010", debit: 1, memo: "x" })) });
  const long = await longEntry(500);
  check("a 500-line entry is read in full (and refused for not balancing)", !long.ok && /not balanced/.test(long.error), long);
  const lineOver = await longEntry(501);
  check("…and one line more is refused for its length", !lineOver.ok && /at most 500/.test(lineOver.error), lineOver);
  const tooLong = await longEntry(5_000);
  check("a call with more elements than any real one is refused unread", !tooLong.ok && /more than the maximum of 10000 elements/.test(tooLong.error), tooLong);
  const bothSides = await ow.call("create_journal_entry", { date: "2025-01-15", memo: "SAFE", lines: [{ account_code: "1010", debit: 5, credit: 5 }, { account_code: "3200", credit: 5 }] });
  check("a line with both a debit and a credit is refused", !bothSides.ok, bothSides);
  const safe = await ow.call("create_journal_entry", { date: "2025-01-15", memo: "SAFE from Acme Ventures", lines: [{ account_code: "1010", debit: 50000 }, { account_code: "3200", credit: 50000 }] });
  check("a balanced entry is booked", safe.ok && typeof safe.data.entry_id === "string", safe);
  const manualOnly = await ow.call("list_journal_entries", { manual_only: true });
  check("list_journal_entries manual_only shows it, and not the transaction add_transaction booked", manualOnly.ok && manualOnly.data.total === 1 && manualOnly.data.entries[0].lines[0].debit === 50000, manualOnly);

  console.log("\n— the figures are the reports' figures —");
  const from = new Date(2025, 0, 1);
  const to = endOfDay(new Date(2025, 11, 31));
  const [pnlLib, bsLib, figures] = await Promise.all([profitAndLoss(db, from, to), balanceSheet(db, to), overviewFigures(db, await companyNow(db))]);
  const pnl = await or.call("get_profit_and_loss", { from: "2025-01-01", to: "2025-12-31" });
  const pnlMonths = await or.call("get_profit_and_loss", { from: "2025-01-01", to: "2025-12-31", by_month: true });
  check(
    "get_profit_and_loss by_month: twelve columns that add up to the year (S84)",
    pnlMonths.ok && pnl.ok && pnlMonths.data.months.length === 12 &&
      Math.round(Object.values(pnlMonths.data.net_income_by_month as Record<string, number>).reduce((s, x) => s + x, 0) * 100) === Math.round(pnl.data.net_income * 100),
    pnlMonths
  );
  const pnlCompared = await or.call("get_profit_and_loss", { from: "2025-01-01", to: "2025-12-31", compare: true });
  check(
    "get_profit_and_loss compare: the same net income, beside the year before",
    pnlCompared.ok && pnlCompared.data.net_income.amount === pnlLib.netIncome / 100 && pnlCompared.data.compared_with.last_year.from === "2024-01-01" &&
      pnlCompared.data.net_income.last_year.change === pnlCompared.data.net_income.amount - pnlCompared.data.net_income.last_year.amount,
    pnlCompared
  );
  const comparedAll = await or.call("get_profit_and_loss", { period: "all", compare: true });
  check("…and all time, which has nothing before it, is refused", !comparedAll.ok, comparedAll);
  const standing = await or.call("get_company_overview");
  console.log("\n— a budget —");
  const setOne = await ow.call("set_budget", { lines: [{ account_code: "5100", monthly_amount: 250.5 }, { account_code: "4000", monthly_amount: 1000 }] });
  check("set_budget writes the current fiscal year's", setOne.ok && setOne.data.accounts_changed === 2, setOne);
  const sameBudget = await ow.call("set_budget", { lines: [{ account_code: "5100", monthly_amount: 250.5 }] });
  check("…and again changes nothing", sameBudget.ok && sameBudget.data.accounts_changed === 0, sameBudget);
  const budgeted = await or.call("get_budget");
  check(
    "get_budget has it beside the actuals, net of the two",
    budgeted.ok && budgeted.data.has_budget === true && budgeted.data.net_income.month.budget === 749.5 &&
      budgeted.data.expenses.some((r: { code: string; month: { budget: number } }) => r.code === "5100" && r.month.budget === 250.5),
    budgeted
  );
  const onBank = await ow.call("set_budget", { lines: [{ account_code: "1010", monthly_amount: 5 }] });
  check("a bank account has no budget", !onBank.ok && /neither income nor an expense/.test(onBank.error), onBank);
  const farYear = await ow.call("set_budget", { year: 2050, lines: [{ account_code: "5100", monthly_amount: 5 }] });
  check("nor does a year decades out", !farYear.ok, farYear);
  const month = standing.ok ? standing.data.this_month : null;
  check(
    "get_company_overview gives the month's money in, money out and profit as the Overview does",
    month?.money_in === figures.monthIncomeTotal / 100 && month?.money_out === figures.monthExpenseTotal / 100 && month?.profit === (figures.monthIncomeTotal - figures.monthExpenseTotal) / 100,
    month
  );
  const tax = await or.call("get_tax_report", { year: 2025 });
  check("get_tax_report adds up to the same net income, with what to check", tax.ok && tax.data.net_income === pnlLib.netIncome / 100 && tax.data.notes.length > 0, tax);
  const contractors = await or.call("get_1099_contractors", {});
  check("get_1099_contractors lists who is owed one, with no numbers or addresses", contractors.ok && Array.isArray(contractors.data.contractors) && contractors.data.notes.length > 0 && !/tin|address1|zip/i.test(JSON.stringify(contractors.data.contractors)), contractors);
  const taxAhead = await or.call("get_tax_report", { year: 2099 });
  check("…and a year that hasn't begun is refused", !taxAhead.ok, taxAhead);
  check("P&L net income agrees", pnl.ok && pnl.data.net_income === pnlLib.netIncome / 100, pnl);
  check("P&L lists the categorised expense", pnl.ok && pnl.data.expenses.some((r: { code: string; amount: number }) => r.code === "5100" && r.amount === 200), pnl);
  const closeOut = await or.call("get_close_checklist", { through: "2025-04-30" });
  check(
    "get_close_checklist: April has transactions to review, so it isn't ready (S86)",
    closeOut.ok && closeOut.data.ready === false && closeOut.data.checks.some((c: { status: string; check: string }) => c.check === "Everything categorised" && c.status === "todo"),
    closeOut
  );
  // close_books locks everything on or before `through`: a year-end checked
  // from Dec 1 alone said ready while March and April waited for a category.
  const yearClose = await or.call("get_close_checklist", { through: "2025-12-31" });
  check(
    "get_close_checklist through a year end checks all that close_books would lock, not December alone",
    yearClose.ok && yearClose.data.from === "2000-01-01" && yearClose.data.ready === false &&
      yearClose.data.checks.some((c: { status: string; check: string }) => c.check === "Everything categorised" && c.status === "todo"),
    yearClose
  );
  const backwards = await or.call("get_close_checklist", { from: "2025-05-01", through: "2025-04-30" });
  check("…and refuses a `from` after `through`, which would read as ready", !backwards.ok && /after `through`/.test(backwards.error), backwards);
  // A Wise residual the other way round: a credit balance on 1090 is a gain.
  const [clearing1090, bank1010] = await Promise.all([acct(db, "1090"), acct(db, "1010")]);
  const residualEntry = await createJournalEntry(
    { date: new Date("2025-06-10"), memo: "Wise leg", lines: [{ accountId: bank1010.id, debitCents: 500 }, { accountId: clearing1090.id, creditCents: 500 }] },
    db
  );
  const residualOut = await or.call("get_close_checklist", { through: "2025-06-30" });
  const residualRow = residualOut.ok ? residualOut.data.checks.find((c: { fix?: string }) => c.fix === "book_fx_residual") : null;
  check("the checklist's residual is positive, with gain or loss in words", residualRow?.amount === 5 && residualRow?.as === "gain", residualOut);
  await db.journalLine.deleteMany({ where: { journalEntryId: residualEntry.id } });
  await db.journalEntry.delete({ where: { id: residualEntry.id } });
  const byAmount = await or.call("list_transactions", { amount: 120 });
  check("list_transactions finds a charge by its amount, either sign (S73)", byAmount.ok && byAmount.data.transactions.some((t: { id: string }) => t.id === acme1.id) && byAmount.data.total >= 1, byAmount);
  const missingFiles = await or.call("list_transactions", { has_documents: false, min_amount: 100, max_amount: 130 });
  check("…and what's still missing a file, in a range", missingFiles.ok && missingFiles.data.transactions.some((t: { id: string }) => t.id === acme1.id) && missingFiles.data.transactions.every((t: { documents?: unknown }) => !t.documents), missingFiles);
  const yearEndOut = await or.call("get_year_end", { year: 2025 });
  check("get_year_end summarises a year for the preparer (S73)", yearEndOut.ok && typeof yearEndOut.data.net_income === "number" && Array.isArray(yearEndOut.data.form_1099.paid_at_least_that), yearEndOut);
  check(
    "…its uncategorised counts are named as counts, not like the dollar fields",
    yearEndOut.ok && Number.isInteger(yearEndOut.data.still_uncategorized.transactions_out) && Number.isInteger(yearEndOut.data.still_uncategorized.transactions_in),
    yearEndOut.ok ? yearEndOut.data.still_uncategorized : yearEndOut
  );
  const payeesOut = await or.call("get_payments_by_payee", { from: "2025-01-01", to: "2025-12-31", account_codes: ["5100"] });
  check("get_payments_by_payee totals a payee (S85)", payeesOut.ok && payeesOut.data.payees.some((p: { payee: string; total: number }) => p.payee === "acme hosting" && p.total === 200), payeesOut);
  const bs = await or.call("get_balance_sheet", { as_of: "2025-12-31" });
  check("balance sheet balances", bs.ok && bs.data.balanced === true && bs.data.total_assets === bsLib.totalAssets / 100, bs);
  check("the SAFE is equity", bs.ok && bs.data.equity.some((r: { code: string; amount: number }) => r.code === "3200" && r.amount === 50000), bs);
  const tb = await or.call("get_trial_balance", { as_of: "2025-12-31" });
  check("trial balance totals agree", tb.ok && tb.data.balanced && tb.data.total_debits === tb.data.total_credits, tb);
  const cf = await or.call("get_cash_flow", { from: "2025-01-01", to: "2025-12-31" });
  check("cash flow opens and closes", cf.ok && Math.abs(cf.data.opening_cash + cf.data.net_change_in_cash - cf.data.closing_cash) < 0.005, cf);
  const overview = await or.call("get_company_overview");
  check("overview cash is the page's cash", overview.ok && overview.data.cash_on_hand === figures.cashOnHand / 100, overview);
  check("overview says who and what", overview.ok && overview.data.company.name === "Mcp Test Inc" && overview.data.you.access === "read_only" && overview.data.you.role === "owner", overview);
  check("overview counts what is uncategorized", overview.ok && overview.data.needs_attention.uncategorized_income.lines === 1 && overview.data.needs_attention.uncategorized_income.total === 2500, overview);
  check("overview never carries a bank token", overview.ok && !/Token|ApiKey/i.test(JSON.stringify(overview.data.banks)) && overview.data.banks.brex.connected === false, overview);
  // "To review" is what the list's "All time" lists, and that runs through
  // tomorrow: a row dated tomorrow by a founder east of Greenwich counts too.
  const companyDay = await companyNow(db);
  const tomorrow = toInputDate(new Date(Date.UTC(companyDay.getUTCFullYear(), companyDay.getUTCMonth(), companyDay.getUTCDate() + 1)));
  const early = await feedTxn("m-tomorrow", "EARLY BIRD LTD", -300, tomorrow);
  const [ovEarly, listEarly] = await Promise.all([
    or.call("get_company_overview"),
    or.call("list_transactions", { uncategorized_only: true }),
  ]);
  check(
    "overview's transactions_to_review is the count uncategorized_only lists, tomorrow's row too",
    ovEarly.ok && listEarly.ok && listEarly.data.transactions.some((t: { id: string }) => t.id === early.id) &&
      ovEarly.data.needs_attention.transactions_to_review === listEarly.data.total,
    [ovEarly.ok && ovEarly.data.needs_attention.transactions_to_review, listEarly.ok && listEarly.data.total]
  );
  await db.transaction.delete({ where: { id: early.id } });
  await db.journalLine.deleteMany({ where: { journalEntryId: early.journalEntryId! } });
  await db.journalEntry.delete({ where: { id: early.journalEntryId! } });
  // "Today" is the company's, not the server's UTC day: a zone whose date
  // differs from UTC's right now, by an hour's margin either way: UTC−12 is a
  // day behind until noon UTC, UTC+14 a day ahead from 10:00.
  const zone = new Date().getUTCHours() < 11 ? "Etc/GMT+12" : "Pacific/Kiritimati";
  const zoneWas = (await db.workspaceSettings.findFirst({ select: { timeZone: true } }))?.timeZone ?? "America/New_York";
  await updateWorkspaceSettings(db, { timeZone: zone });
  const ovZoned = await or.call("get_company_overview");
  const zonedToday = toInputDate(zonedNow(zone));
  check(
    "overview's today is the company's date, not the server's",
    ovZoned.ok && ovZoned.data.today === zonedToday && zonedToday !== new Date().toISOString().slice(0, 10),
    ovZoned.ok ? [ovZoned.data.today, zonedToday] : ovZoned
  );
  await updateWorkspaceSettings(db, { timeZone: zoneWas });
  const runway = await or.call("get_runway");
  check("runway has every baseline", runway.ok && runway.data.scenarios.length === 5, runway);
  const accounts = await or.call("list_accounts");
  check("list_accounts marks reserved accounts", accounts.ok && accounts.data.accounts.find((a: { code: string }) => a.code === "1010")?.reserved === true, accounts);
  // As the trial balance closes years (R-M23).
  const tbNow = await or.call("get_trial_balance");
  type TbRow = { code: string; type: string; debit?: number; credit?: number };
  type AcctRow = { code: string; balance: number };
  const tbRows: TbRow[] = tbNow.ok ? tbNow.data.accounts : [];
  const listedNow: AcctRow[] = accounts.ok ? accounts.data.accounts : [];
  const off = tbRows.filter((r) => {
    const net = (r.debit ?? 0) - (r.credit ?? 0);
    const signed = r.type === "ASSET" || r.type === "EXPENSE" ? net : -net;
    return Math.round((listedNow.find((a) => a.code === r.code)?.balance ?? 0) * 100) !== Math.round(signed * 100);
  });
  check(
    "list_accounts agrees with the trial balance on every account, years closed as it closes them (R-M23)",
    accounts.ok && tbNow.ok && tbRows.length > 0 && off.length === 0,
    off
  );
  const writesBefore = writes;
  await ow.call("get_runway");
  check("a read tool reports no write", writes === writesBefore, writes);

  console.log("\n— transfers —");
  const tOut = await feedTxn("m5", "Transfer to Meow", -100000, "2025-05-01");
  const tIn = await feedTxn("m6", "Incoming from Brex", 100000, "2025-05-02", "MEOW_CHECKING");
  const matches = await ow.call("find_transfer_matches", { transaction_id: tOut.id });
  check("find_transfer_matches offers the other half", matches.ok && matches.data.candidates[0]?.transaction_id === tIn.id && matches.data.candidates[0]?.direction === "in", matches);
  const matched = await ow.call("match_transfer", { transaction_id: tOut.id, other_transaction_id: tIn.id });
  check("match_transfer pairs them", matched.ok, matched);
  const afterMatch = await ow.call("list_transactions", { search: "Transfer to Meow" });
  check("the pair lists once, as a transfer with two bank lines", afterMatch.ok && afterMatch.data.total === 1 && afterMatch.data.transactions[0].matched_transfer === true && afterMatch.data.transactions[0].lines.every((l: { role: string }) => l.role === "bank"), afterMatch);
  const [outOnly, inOnly] = await Promise.all([
    ow.call("list_transactions", { search: "Transfer to Meow", direction: "out" }),
    ow.call("list_transactions", { search: "Transfer to Meow", direction: "in" }),
  ]);
  check(
    "…and is neither money in nor money out, as on the page (R-M24)",
    outOnly.ok && inOnly.ok && outOnly.data.total === 0 && inOnly.data.total === 0,
    { out: outOnly.ok && outOnly.data.total, in: inOnly.ok && inOnly.data.total }
  );
  const catTransfer = await ow.call("categorize_transaction", { transaction_id: tOut.id, account_code: "5000" });
  check("a matched transfer can't be categorised", !catTransfer.ok && /matched transfer/.test(catTransfer.error), catTransfer);
  const unmatched = await ow.call("unmatch_transfer", { transaction_id: tIn.id });
  check("unmatch_transfer puts both back", unmatched.ok && (await db.transaction.count({ where: { transferPairId: { not: null } } })) === 0, unmatched);
  // A pair that differs by a wire fee: the fee is the entry's only expense line.
  const feeOut = await feedTxn("m7", "Transfer to Meow", -50000, "2025-06-01");
  const feeIn = await feedTxn("m8", "Incoming from Brex", 49500, "2025-06-02", "MEOW_CHECKING");
  const feeMatched = await ow.call("match_transfer", { transaction_id: feeOut.id, other_transaction_id: feeIn.id });
  check("a pair five dollars apart matches, the fee to 5900", feeMatched.ok && (await db.journalLine.count({ where: { account: { code: "5900" } } })) === 1, feeMatched);
  const splitTransfer = await ow.call("split_transaction", { transaction_id: feeOut.id, splits: [{ account_code: "5000", amount: 2.5 }, { account_code: "5700", amount: 2.5 }] });
  check("a matched transfer can't be split, fee line or not", !splitTransfer.ok && /matched transfer/.test(splitTransfer.error), splitTransfer);
  check("…and its fee line is still there", (await db.journalLine.count({ where: { account: { code: "5900" } } })) === 1);
  const cardCandidates = await ow.call("find_transfer_matches", { transaction_id: cardBuy.id });
  check("a card charge has no transfer candidates, and the tool says why", cardCandidates.ok && cardCandidates.data.candidates.length === 0 && /card charge/.test(cardCandidates.data.note), cardCandidates);

  console.log("\n— corrections and the chart —");
  const entryId = safe.ok ? safe.data.entry_id : "";
  const memo = await ow.call("update_entry_memo", { entry_id: entryId, memo: "SAFE — Acme Ventures, $50k" });
  check("update_entry_memo", memo.ok, memo);
  const memoAgain = await ow.call("update_entry_memo", { entry_id: entryId, memo: "SAFE — Acme Ventures, $50k" });
  check(
    "…and the memo it already has isn't in Activity again",
    memoAgain.ok && (await db.activityEvent.count({ where: { action: "Change an entry's memo" } })) === 1,
    memoAgain
  );
  const reversed = await ow.call("reverse_journal_entry", { entry_id: entryId });
  check("reverse_journal_entry writes the mirror", reversed.ok && typeof reversed.data.reversal_entry_id === "string", reversed);
  const again = await ow.call("reverse_journal_entry", { entry_id: entryId });
  check("an entry reverses once", !again.ok && /already reversed/.test(again.error), again);
  const delReversed = await ow.call("delete_journal_entry", { entry_id: entryId });
  check("a reversed entry can't be deleted", !delReversed.ok && /reversal/.test(delReversed.error), delReversed);
  const delReversal = await ow.call("delete_journal_entry", { entry_id: reversed.ok ? reversed.data.reversal_entry_id : "" });
  check("the reversal can", delReversal.ok, delReversal);
  const merc = await ow.call("create_account", { code: "1160", name: "Mercury Checking", type: "ASSET", bank_account: true });
  const imported = await ow.call("import_bank_statement", {
    account_code: "1160",
    csv: "Date (UTC),Description,Amount,Status\n09-01-2025,GUSTO PAYROLL,-4000.00,Sent\n09-02-2025,Interest,1.25,Sent\n",
  });
  check("import_bank_statement books a Mercury CSV onto a bank account (S28)", merc.ok && imported.ok && imported.data.imported === 2, imported);
  // The books say −3,998.75 on Sep 30; a statement saying −5,000.00 lowers them.
  const opening = await ow.call("set_opening_balance", { account_code: "1160", date: "2025-09-30", statement_balance: -5000 });
  check(
    "set_opening_balance answers a positive amount, with the direction in words",
    opening.ok && opening.data.booked === 1001.25 && opening.data.balance === "lowered",
    opening
  );
  if (opening.ok) await ow.call("delete_journal_entry", { entry_id: opening.data.entry_id });
  const created = await ow.call("create_account", { code: "5410", name: "Coworking", type: "EXPENSE" });
  check("create_account", created.ok, created);
  const dupe = await ow.call("create_account", { code: "5410", name: "Again", type: "EXPENSE" });
  check("a duplicate code is refused", !dupe.ok && /already in use/.test(dupe.error), dupe);
  const wiseBand = await ow.call("create_account", { code: "1040", name: "Mine", type: "ASSET" });
  check("the Wise band is refused", !wiseBand.ok && /reserved for Wise/.test(wiseBand.error), wiseBand);
  await ow.call("create_account", { code: "1500", name: "Equipment", type: "ASSET" });
  const throughEquipment = await ow.call("add_transaction", { direction: "out", date: "2025-06-20", description: "x", amount: 10, bank_account_code: "1500", category_account_code: "5000" });
  check("money can't move through a non-cash asset", !throughEquipment.ok && /bank, a card, or a founder/.test(throughEquipment.error), throughEquipment);
  const badName = await ow.call("update_account", { code: "1500", name: "x".repeat(81) });
  check("update_account is held to the Accounts page's limits", !badName.ok, badName);
  const renamed = await ow.call("update_account", { code: "5410", name: "Coworking & Desks" });
  check("update_account renames and keeps the rest", renamed.ok && renamed.data.account === "5410 Coworking & Desks", renamed);
  const renamedAgain = await ow.call("update_account", { code: "5410", name: "Coworking & Desks" });
  check(
    "…and the same again, changing nothing, isn't in Activity",
    renamedAgain.ok && (await db.activityEvent.count({ where: { action: "Rename or re-code an account", detail: { contains: "Coworking & Desks" } } })) === 1,
    renamedAgain
  );
  const recode = await ow.call("update_account", { code: "1010", new_code: "1011" });
  check("a reserved account keeps its code", !recode.ok && /can't be changed or removed/.test(recode.error), recode);
  const removedUnused = await ow.call("remove_account", { code: "5410" });
  check("remove_account deletes an unused account", removedUnused.ok && removedUnused.data.result === "deleted", removedUnused);
  const removedUsed = await ow.call("remove_account", { code: "5100" });
  check("…and archives a used one", removedUsed.ok && removedUsed.data.result === "archived", removedUsed);
  const clash = await ow.call("create_account", { code: "5100", name: "Cloud again", type: "EXPENSE" });
  check("re-using an archived account's code says whose it is (S56)", !clash.ok && /archived/.test(clash.error), clash);
  const restored = await ow.call("restore_account", { code: "5100" });
  check("restore_account puts it back on the chart", restored.ok && (await db.account.findFirstOrThrow({ where: { code: "5100" } })).isArchived === false, restored);
  await ow.call("remove_account", { code: "5100" });
  const sync = await ow.call("sync_banks");
  check("sync_banks with no bank connected says so", !sync.ok && /No connections/.test(sync.error), sync);
  const syncOne = await ow.call("sync_banks", { bank: "brex" });
  check("sync_banks for one unconnected bank says so", !syncOne.ok && /Connect Brex first/.test(syncOne.error), syncOne);

  console.log("\n— classes, locations and tags —");
  const madeClass = await ow.call("create_label", { kind: "class", name: "Retail" });
  await ow.call("create_label", { kind: "location", name: "Austin" });
  await ow.call("create_label", { kind: "tag", name: "Trade show" });
  check("create_label adds one, and says so when it is there already", madeClass.ok && !(await ow.call("create_label", { kind: "class", name: "retail" })).ok, madeClass);
  const labelled = await ow.call("label_transactions", { transaction_ids: [acme1.id], class: "retail", location: "Austin", add_tags: ["Trade show"] });
  const inClass = await or.call("list_transactions", { class: "Retail", tag: "trade show" });
  check(
    "label_transactions sets them by name, and list_transactions finds and shows them",
    labelled.ok && labelled.data.changed === 1 && inClass.ok && inClass.data.total === 1 && inClass.data.transactions[0].id === acme1.id && inClass.data.transactions[0].class === "Retail" && inClass.data.transactions[0].location === "Austin" && inClass.data.transactions[0].tags.join() === "Trade show",
    [labelled, inClass]
  );
  const noSuch = await ow.call("label_transactions", { transaction_ids: [acme1.id], class: "Wholesale" });
  check("a name that isn't on the list is refused, saying where the list is", !noSuch.ok && /No class called Wholesale.*list_labels/.test(noSuch.error), noSuch);
  const byClass = await or.call("get_profit_and_loss", { period: "all", by_label: "class" });
  const wholePnl = await or.call("get_profit_and_loss", { period: "all" });
  check(
    "get_profit_and_loss by_label has a column per class, the unassigned last, adding up to the whole",
    byClass.ok && wholePnl.ok && byClass.data.columns.length === 2 && byClass.data.columns[0].class === "Retail" && byClass.data.columns[1].unassigned === true &&
      Math.abs(byClass.data.net_income.reduce((s: number, x: number) => s + x, 0) - wholePnl.data.net_income) < 0.005,
    [byClass, wholePnl]
  );
  const byClassAccrual = await or.call("get_profit_and_loss", { period: "all", by_label: "class", basis: "accrual" });
  check("…and is refused on accrual, where nothing has a class", !byClassAccrual.ok && /cash basis/.test(byClassAccrual.error), byClassAccrual);
  const without = await or.call("list_transactions", { without: "class" });
  const everyRow = await or.call("list_transactions", {});
  check("`without` finds what has no class", without.ok && everyRow.ok && without.data.total === everyRow.data.total - 1, [without.ok && without.data.total]);
  await ow.call("label_transactions", { transaction_ids: [acme1.id], clear: ["class"], remove_tags: ["Trade show"] });
  await ow.call("create_label", { kind: "location", name: "Warehouse" });
  const neither = await ow.call("update_label", { kind: "location", name: "Warehouse", new_name: "austin", archived: true });
  const kept = await or.call("list_labels");
  check(
    "update_label is one change: refused a name that is taken, it neither renames nor archives",
    !neither.ok && /already a location called Austin/.test(neither.error) && kept.ok && JSON.stringify(kept.data.locations.map((l: { name: string; archived?: boolean }) => [l.name, l.archived ?? false])) === JSON.stringify([["Austin", false], ["Warehouse", false]]),
    [neither, kept]
  );
  await ow.call("update_label", { kind: "class", name: "Retail", new_name: "Shops", archived: true });
  const lists = await or.call("list_labels");
  check("clear takes the class off, and update_label renames and archives", lists.ok && JSON.stringify(lists.data.classes) === JSON.stringify([{ name: "Shops", transactions: 0, archived: true }]) && lists.data.locations[0].transactions === 1 && lists.data.tags[0].transactions === 0, lists);

  console.log("\n— statements —");
  const unreconciled = await or.call("get_reconciliation", { account_code: "1010", through: "2025-12-31" });
  const onIt: Array<{ id: string; amount: number }> = unreconciled.ok ? unreconciled.data.unreconciled : [];
  const statementTotal = Math.round(onIt.reduce((s, i) => s + i.amount, 0) * 100) / 100;
  check("get_reconciliation lists what no statement has, with ids", onIt.length > 1 && unreconciled.ok && unreconciled.data.reconciled_through === null && onIt.every((i) => /^[te]:/.test(i.id)), unreconciled);
  const newest = await or.call("get_reconciliation", { account_code: "1010", through: "2025-12-31", limit: 1 });
  check("a limit gives the newest, and says there are more", newest.ok && newest.data.unreconciled.length === 1 && newest.data.unreconciled[0].id === onIt[onIt.length - 1].id && /earlier/.test(newest.data.note), newest);
  const isOff = await ow.call("reconcile_statement", { account_code: "1010", end_date: "2025-12-31", statement_balance: statementTotal, not_on_statement: [onIt[0].id] });
  check("reconcile_statement says how far off it is, and leaves it under way", isOff.ok && isOff.data.finished === false && Math.abs(isOff.data.difference - onIt[0].amount) < 0.005 && isOff.data.ticked === onIt.length - 1, isOff);
  const isDone = await ow.call("reconcile_statement", { account_code: "1010", end_date: "2025-12-31", statement_balance: statementTotal, on_statement: onIt.map((i) => i.id) });
  const reconciledNow = await or.call("get_reconciliation");
  check("…and finishes once it adds up", isDone.ok && isDone.data.finished === true && reconciledNow.ok && reconciledNow.data.accounts.find((a: { code: string }) => a.code === "1010").reconciled_through === "2025-12-31", [isDone, reconciledNow]);
  check("a read-only connection can't reconcile", !(await or.call("reconcile_statement", { account_code: "1010", end_date: "2025-12-31", statement_balance: 0, not_on_statement: [] })).ok);

  console.log("\n— paperwork —");
  const pdfBytes = Buffer.from("%PDF-1.4\n% invoice ACME-1\n");
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("receipt")]);
  const att = await ow.call("attach_document", { transaction_id: acme1.id, filename: "Invoice ACME-1.pdf", content_base64: pdfBytes.toString("base64") });
  check("attach_document attaches a PDF", att.ok && att.data.content_type === "application/pdf", att);
  const docId: string = att.ok ? att.data.document_id : "";
  const withDoc = await or.call("list_transactions", { search: "ACME", to: "2025-03-31" });
  check("list_transactions names what is attached", withDoc.ok && withDoc.data.transactions[0].documents?.[0]?.filename === "Invoice ACME-1.pdf", withDoc);
  const raw = await or.client.callTool({ name: "get_document", arguments: { document_id: docId } });
  const res = (raw.content as Array<{ type: string; resource?: { blob: string; mimeType: string } }>).find((c) => c.type === "resource");
  check("a READ token reads it back, byte for byte", Buffer.from(res?.resource?.blob ?? "", "base64").equals(pdfBytes) && res?.resource?.mimeType === "application/pdf", raw);
  const img = await ow.call("attach_document", { transaction_id: acme1.id, filename: "photo.png", content_base64: pngBytes.toString("base64") });
  const rawImg = await ow.client.callTool({ name: "get_document", arguments: { document_id: img.ok ? img.data.document_id : "" } });
  check("an image comes back as an image", (rawImg.content as Array<{ type: string; mimeType?: string }>).some((c) => c.type === "image" && c.mimeType === "image/png"), rawImg);
  await ow.call("remove_document", { document_id: img.ok ? img.data.document_id : "" });
  // 4 MB of image is 5.3 MB of base64, past the 5 MB a model API takes.
  const bigImg = await ow.call("attach_document", { transaction_id: acme1.id, filename: "scan.png", content_base64: Buffer.concat([pngBytes, Buffer.alloc(4 * 1024 * 1024)]).toString("base64") });
  const rawBig = await ow.client.callTool({ name: "get_document", arguments: { document_id: bigImg.ok ? bigImg.data.document_id : "" } });
  const bigContent = rawBig.content as Array<{ type: string; text?: string }>;
  check(
    "a 4 MB image is described, not sent: its base64 is over the limit",
    bigImg.ok && !bigContent.some((c) => c.type === "image") && bigContent.some((c) => /over the ~3\.7 MB/.test(c.text ?? "")),
    bigImg.ok ? bigContent.map((c) => c.type) : bigImg
  );
  if (bigImg.ok) await ow.call("remove_document", { document_id: bigImg.data.document_id });
  const sneakyAttach = await or.call("attach_document", { transaction_id: acme1.id, filename: "x.pdf", content_base64: pdfBytes.toString("base64") });
  check("a READ token can't attach", !sneakyAttach.ok, sneakyAttach);
  const html = await ow.call("attach_document", { transaction_id: acme1.id, filename: "invoice.pdf", content_base64: Buffer.from("<html><script>alert(1)</script>").toString("base64") });
  check("an HTML file is refused whatever it's called", !html.ok && /PDF, PNG/.test(html.error), html);
  const big = await ow.call("attach_document", { transaction_id: acme1.id, filename: "big.pdf", content_base64: Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(10 * 1024 * 1024)]).toString("base64") });
  check("over 10 MB is refused in words, not cut off by the transport", !big.ok && /over 10 MB/.test(big.error), big.ok ? "accepted" : big.error);
  const nine = await ow.call("attach_document", { transaction_id: acme1.id, filename: "scan.pdf", content_base64: Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(9 * 1024 * 1024)]).toString("base64") });
  check("a 9 MB scan fits", nine.ok, nine.ok ? undefined : nine.error);
  if (nine.ok) await ow.call("remove_document", { document_id: nine.data.document_id });

  console.log("\n— closed books —");
  const closeToday = await ow.call("close_books", { through: new Date().toISOString().slice(0, 10) });
  check("the books can't be closed through today", !closeToday.ok && /yesterday at the latest/.test(closeToday.error), closeToday);
  // Waiting for a category when the books close (A2-20, below).
  await feedTxn("m-closed", "UNKNOWN VENDOR 9", -700, "2025-02-01");
  const closed = await ow.call("close_books", { through: "2025-03-31" });
  check("close_books closes", closed.ok, closed);
  const intoClosed = await mw.call("add_transaction", { direction: "out", date: "2025-03-15", description: "late", amount: 10, bank_account_code: "1010", category_account_code: "5000" });
  check("adding into the closed period is refused", !intoClosed.ok && /closed through/.test(intoClosed.error), intoClosed);
  const catClosed = await mw.call("categorize_transaction", { transaction_id: acme1.id, account_code: "5000" });
  check("categorising in the closed period is refused", !catClosed.ok && /closed through/.test(catClosed.error), catClosed);
  const memoClosed = await mw.call("update_entry_memo", { entry_id: acme1.journalEntryId!, memo: "rewritten after filing" });
  check("a memo in the closed period can't be rewritten", !memoClosed.ok && /closed through/.test(memoClosed.error), memoClosed);
  const reclassed = await mw.call("reclassify_transaction", { transaction_id: acme1.id, account_code: "5000" });
  const reclassedAgain = await mw.call("reclassify_transaction", { transaction_id: acme1.id, account_code: "5000" });
  check(
    "reclassify_transaction again to where it already is books nothing, and isn't in Activity again",
    reclassed.ok && reclassedAgain.ok && reclassedAgain.data.correcting_entry_id === reclassed.data.correcting_entry_id &&
      (await db.activityEvent.count({ where: { action: "Reclassify a transaction" } })) === 1,
    [reclassed, reclassedAgain]
  );
  const checkedAfterClose = await or.call("get_close_checklist", { through: "2025-12-31" });
  check(
    "get_close_checklist checks from the day after the close date",
    checkedAfterClose.ok && checkedAfterClose.data.from === "2025-04-01" && checkedAfterClose.data.through === "2025-12-31",
    checkedAfterClose
  );
  const alreadyClosed = await or.call("get_close_checklist", { through: "2025-03-31" });
  check("…and says so when the period is closed already", !alreadyClosed.ok && /already closed through 2025-03-31/.test(alreadyClosed.error), alreadyClosed);
  const flagged = await or.call("list_transactions", { search: "ACME", to: "2025-03-31" });
  check("list_transactions flags the closed period", flagged.ok && flagged.data.transactions[0].closed_period === true, flagged);
  const ovClosed = await or.call("get_company_overview");
  check("overview says the books are closed", ovClosed.ok && ovClosed.data.books_closed_through === "2025-03-31", ovClosed);
  const afterClose = await mw.call("add_transaction", { direction: "out", date: "2025-06-15", description: "Notion", amount: 10, bank_account_code: "1010", category_account_code: "5000" });
  check("a member can still add after the close date", afterClose.ok, afterClose);
  const removeClosed = await mw.call("remove_document", { document_id: docId });
  check("paperwork in the closed period can't be removed", !removeClosed.ok && /closed through/.test(removeClosed.error), removeClosed);
  const attachClosed = await mw.call("attach_document", { transaction_id: acme1.id, filename: "late receipt.png", content_base64: pngBytes.toString("base64") });
  check("…but more can be attached to it", attachClosed.ok, attachClosed);
  // What needs a decision leaves out what nobody may decide any more (A2-3, A2-20).
  const reviewClosed = await or.call("list_transactions", { uncategorized_only: true, to: "2025-03-31" });
  const reopened = await ow.call("reopen_books");
  const reviewOpen = await or.call("list_transactions", { uncategorized_only: true, to: "2025-03-31" });
  check(
    "uncategorized_only leaves out the closed period, and lists it again once reopened",
    reviewClosed.ok && reviewOpen.ok && reviewClosed.data.total === 0 && reviewOpen.data.total > 0,
    [reviewClosed, reviewOpen]
  );
  const ovOpen = await or.call("get_company_overview");
  check("reopen_books reopens", reopened.ok && ovOpen.ok && ovOpen.data.books_closed_through === null, reopened);
  const reopenedAgain = await ow.call("reopen_books");
  check(
    "…and again, with nothing closed, isn't in Activity again",
    reopenedAgain.ok && (await db.activityEvent.count({ where: { action: "Reopen the books" } })) === 1,
    reopenedAgain
  );

  console.log("\n— one company's token, one company's books —");
  await otherDb.account.create({ data: { code: "5999", name: "Other Co Secret", type: "EXPENSE", normalBalance: "DEBIT" } });
  const theirs = await createJournalEntry(
    { date: new Date("2025-03-01"), memo: "Other Co payroll", lines: [{ accountId: (await acct(otherDb, "5999")).id, debitCents: 777 }, { accountId: (await acct(otherDb, "1010")).id, creditCents: 777 }] },
    otherDb
  );
  const theirTxn = await otherDb.transaction.create({ data: { source: "MANUAL", date: new Date("2025-03-01"), description: "Other Co payroll", amountCents: -777, journalEntryId: theirs.id } });
  const mine = await ow.call("list_accounts", { include_archived: true });
  check("another workspace's account is not listed", mine.ok && !mine.data.accounts.some((a: { code: string }) => a.code === "5999"), mine);
  const peek = await ow.call("list_journal_entries", { search: "Other Co" });
  check("…nor its entries", peek.ok && peek.data.total === 0, peek);
  const reach = await ow.call("categorize_transaction", { transaction_id: theirTxn.id, account_code: "5000" });
  check("…and its transaction ids resolve to nothing", !reach.ok && /not found/i.test(reach.error), reach);
  const reachDelete = await ow.call("delete_journal_entry", { entry_id: theirs.id });
  check("…nor can its entries be deleted", !reachDelete.ok && (await otherDb.journalEntry.count()) === 1, reachDelete);
  const st = await connect(strangerWrite.secret);
  const stOverview = await st.call("get_company_overview");
  check("the other workspace's token sees its own company", stOverview.ok && stOverview.data.company.slug === OTHER_SLUG, stOverview);
  const theirDoc = await st.call("get_document", { document_id: docId });
  check("…and can't read this company's paperwork", !theirDoc.ok && /not found/i.test(theirDoc.error), theirDoc);
  const removedDoc = await ow.call("remove_document", { document_id: docId });
  check("remove_document removes the file too", removedDoc.ok && (await db.documentContent.count({ where: { documentId: docId } })) === 0, removedDoc);

  console.log("\n— loans —");
  const addedLoan = await ow.call("add_loan", { name: "Van loan", amount: 10000, rate_percent: 6, term_months: 12, first_payment_on: "2025-02-15" });
  check("add_loan puts one on the register, with an account of its own", addedLoan.ok && addedLoan.data.file_payments_to === "2501 Van loan" && (await db.loan.count()) === 1, addedLoan);
  const loanAgain = await ow.call("add_loan", { name: "Van loan", amount: 10000, rate_percent: 6, term_months: 12, first_payment_on: "2025-02-15" });
  check("…and the same call again adds nothing", loanAgain.ok && addedLoan.ok && loanAgain.data.loan_id === addedLoan.data.loan_id && (await db.loan.count()) === 1, loanAgain);
  const badRate = await ow.call("add_loan", { name: "x", amount: 100, rate_percent: 6.12345, term_months: 12, first_payment_on: "2025-02-15" });
  check("…and refuses a rate it can't hold", !badRate.ok && /three decimals/.test(badRate.error), badRate);
  const loanPayment = await ow.call("add_transaction", { direction: "out", date: "2025-02-15", description: "Van loan payment", amount: 860.66, bank_account_code: "2600", category_account_code: "2501" });
  const loanId = addedLoan.ok ? addedLoan.data.loan_id : "";
  const splitAll = await ow.call("split_loan_payment", { loan_id: loanId });
  const loanList = await ow.call("list_loans", { loan_id: loanId });
  const paidRow = loanList.ok ? loanList.data.loans[0]?.payments[0] : null;
  check("split_loan_payment splits by the terms, and list_loans shows it", loanPayment.ok && splitAll.ok && loanList.ok && splitAll.data.split === 1 && paidRow?.interest === 50 && paidRow?.principal === 810.66 && paidRow?.status === "SPLIT" && loanList.data.loans[0].schedule.length === 11, { splitAll, loanList });
  const byStatement = await ow.call("split_loan_payment", { loan_id: loanId, transaction_id: paidRow?.transaction_id, interest: 48.2 });
  check("…or with the lender's own figure", byStatement.ok && byStatement.data.interest === 48.2 && byStatement.data.principal === 812.46, byStatement);
  const whose = await ow.call("split_loan_payment", { loan_id: loanId, interest: 5 });
  check("…but not a figure for no payment in particular", !whose.ok && /which payment/.test(whose.error), whose);
  const theirLoan = await st.call("list_loans", { loan_id: loanId });
  check("another company can't see the loan", !theirLoan.ok, theirLoan);

  console.log("\n— equipment —");
  const addedAsset = await ow.call("add_asset", { name: "Laser cutter", kind: "EQUIPMENT", cost: 3600, in_service_on: "2025-01-10", life_months: 36 });
  check("add_asset books the months that have passed, and says where the purchase goes", addedAsset.ok && addedAsset.data.months_booked >= 12 && /Equipment & Vehicles/.test(addedAsset.data.file_purchase_to), addedAsset);
  const assetId = addedAsset.ok ? addedAsset.data.asset_id : "";
  const addedTwice = await ow.call("add_asset", { name: "Laser cutter", kind: "EQUIPMENT", cost: 3600, in_service_on: "2025-01-10", life_months: 36 });
  check("…and the same call again adds nothing", addedTwice.ok && addedTwice.data.asset_id === assetId && addedTwice.data.already_there === true && (await db.fixedAsset.count()) === 1, addedTwice);
  const assetOut = await ow.call("list_assets", { asset_id: assetId });
  check("list_assets has it by year, in dollars", assetOut.ok && assetOut.data.assets[0].cost === 3600 && assetOut.data.assets[0].by_year[0].depreciation === 1200, assetOut);
  const bookedAgain = await ow.call("book_depreciation");
  check("book_depreciation has nothing more to book, and Activity doesn't list it", bookedAgain.ok && bookedAgain.data.months_booked === 0 && (await db.activityEvent.count({ where: { action: "Book depreciation" } })) === 0, bookedAgain);
  const soldAsset = await ow.call("dispose_asset", { asset_id: assetId, on: "2025-07-20", proceeds: 3000 });
  check("dispose_asset takes depreciation through the month before, and gives the gain or loss", soldAsset.ok && soldAsset.data.gain_or_loss === 0, soldAsset);

  console.log("\n— mileage —");
  const aTrip = { date: "2025-03-03", purpose: "Delivery", from: "Workshop", to: "12 Example St", miles: 100 };
  const logged = await ow.call("add_trips", { trips: [aTrip, aTrip, { ...aTrip, date: "2025-04-01", miles: 10.5 }] });
  const loggedAgain = await ow.call("add_trips", { trips: [aTrip] });
  check("add_trips logs each once, however often it is sent", logged.ok && logged.data.added === 2 && loggedAgain.ok && loggedAgain.data.added === 0 && (await db.mileageTrip.count()) === 2, [logged, loggedAgain]);
  const bookedTrips = await ow.call("book_mileage", { year: 2025 });
  const rebookedTrips = await ow.call("book_mileage", { year: 2025 });
  check("book_mileage books them once, in dollars", bookedTrips.ok && bookedTrips.data.amount === 77.35 && bookedTrips.data.entries === 2 && rebookedTrips.ok && rebookedTrips.data.trips === 0, [bookedTrips, rebookedTrips]);
  const mileageList = await ow.call("list_mileage", { year: 2025 });
  check("list_mileage has the year and each trip", mileageList.ok && mileageList.data.miles === 110.5 && mileageList.data.booked === 77.35 && mileageList.data.trips.length === 2, mileageList);

  console.log("\n— recurring —");
  const [dues, dueTo] = await Promise.all(["5000", "5900"].map((code) => db.account.findFirstOrThrow({ where: { code }, select: { id: true } })));
  const { saveRecurring } = await import("@/lib/recurring");
  const standingEntry = await saveRecurring(db, {
    name: "Yearly dues",
    direction: null,
    lines: [{ accountId: dues.id, debitCents: 12_050, creditCents: 0 }, { accountId: dueTo.id, debitCents: 0, creditCents: 12_050 }],
    frequency: "YEARLY",
    firstOn: new Date("2024-05-31T00:00:00Z"),
    lastOn: new Date("2025-12-31T00:00:00Z"),
    monthEnd: false,
    auto: false,
  });
  const recurringId = standingEntry.ok ? standingEntry.id : "";
  const recurringList = await ow.call("list_recurring");
  check("list_recurring has what is due, in dollars", recurringList.ok && recurringList.data.recurring[0].amount === 120.5 && recurringList.data.recurring[0].due.map((d: { date: string }) => d.date).join() === "2024-05-31,2025-05-31" && recurringList.data.recurring[0].books_by_itself === false, [standingEntry, recurringList]);
  const settled = [await ow.call("book_recurring", { recurring_id: recurringId, due_on: "2025-05-31" }), await ow.call("book_recurring", { recurring_id: recurringId, due_on: "2024-05-31", skip: true })];
  const resettled = await ow.call("book_recurring", { recurring_id: recurringId, due_on: "2025-05-31" });
  check("book_recurring books one and skips one, once each", settled[0].ok && settled[0].data.still_due.join() === "2024-05-31" && settled[1].ok && settled[1].data.skipped === "2024-05-31" && !resettled.ok && (await db.journalEntry.count({ where: { clientReference: { startsWith: `recur:${recurringId}:` } } })) === 1, [settled, resettled]);

  console.log("\n— home office —");
  const noType = await ow.call("set_home_office", { year: 2025, method: "SIMPLIFIED", office_square_feet: 200 });
  check("set_home_office needs to know the kind of business", !noType.ok && /business type/.test(noType.error), noType);
  const kindBefore = await db.workspaceSettings.findFirst({ select: { entityType: true } });
  await db.workspaceSettings.updateMany({ data: { entityType: "PARTNERSHIP" } });
  const setOffice = await ow.call("set_home_office", { year: 2025, person: "Partner A", method: "ACTUAL", office_square_feet: 150, home_square_feet: 1500, rent: 24000, mortgage_interest: 100, partner_income: 2000 });
  check("set_home_office gives the year's figure, and what carries over", setOffice.ok && setOffice.data.deduction === 2000 && setOffice.data.carried_to_a_later_year === 410 && setOffice.data.replaced === false, setOffice);
  const resetOffice = await ow.call("set_home_office", { year: 2025, person: "partner a", method: "SIMPLIFIED", office_square_feet: 200, partner_income: 2000 });
  const office = await ow.call("get_home_office", { year: 2025 });
  check("again for the same partner replaces it, and get_home_office reads it", resetOffice.ok && resetOffice.data.replaced === true && office.ok && office.data.home_offices.length === 1 && office.data.deduction === 1000, [resetOffice, office]);
  await db.homeOffice.deleteMany({});
  await db.workspaceSettings.updateMany({ data: { entityType: "SOLE_PROP" } });
  const named = await ow.call("set_home_office", { year: 2025, person: "Owner", method: "SIMPLIFIED", office_square_feet: 200 });
  const ownersOwn = await ow.call("set_home_office", { year: 2025, method: "ACTUAL", office_square_feet: 150, home_square_feet: 1500, rent: 100, itemizes: true, carried_over: 14 });
  const readBack = await ow.call("get_home_office", { year: 2025 });
  check("a sole proprietor's takes no name, and reads back all that was set", !named.ok && ownersOwn.ok && readBack.ok && readBack.data.home_offices[0].itemizes === true && readBack.data.home_offices[0].carried_over === 14, [named, ownersOwn, readBack]);
  await db.workspaceSettings.updateMany({ data: { entityType: kindBefore?.entityType ?? null } });

  console.log("\n— what is sent, and how much of it —");
  const nul = await ow.call("list_transactions", { search: "a\0b" });
  check("text that can't be stored is refused in the API's words, with where it is", !nul.ok && /^search: /.test(nul.error) && /can't be kept/.test(nul.error), nul);
  const entriesBefore = await db.journalEntry.count();
  const nulWrite = await ow.call("create_journal_entry", { date: "2026-03-01", memo: "Half a pair \ud83d", lines: [{ account_code: "5400", debit: 1 }, { account_code: "1010", credit: 1 }] });
  check("…before anything is written", !nulWrite.ok && /^memo: /.test(nulWrite.error) && (await db.journalEntry.count()) === entriesBefore, nulWrite);
  const overLong = await ow.call("create_journal_entry", { date: "2026-03-01", memo: "Too long", lines: Array.from({ length: 501 }, (_, i) => ({ account_code: "5400", ...(i % 2 ? { credit: 1 } : { debit: 1 }) })) });
  check("an entry of more lines than the API takes is refused", !overLong.ok && /500/.test(overLong.error) && (await db.journalEntry.count()) === entriesBefore, overLong);
  const unstarted = await ow.call("get_year_end", { year: 2090 });
  check("a year-end for a year that hasn't started is refused", !unstarted.ok && /hasn't started yet/.test(unstarted.error), unstarted);

  console.log("\n— the limit —");
  const limited = await token(stranger.id, other.id, "READ");
  const batch = (n: number, from = 1) =>
    handleMcpRequest(
      new Request(URL_, {
        method: "POST",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${limited.secret}` },
        body: JSON.stringify(Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: from + i, method: "tools/call", params: { name: "list_labels", arguments: {} } }))),
      })
    );
  const tooMany = await batch(MAX_BATCH + 1);
  check("a batch of more than a few messages is refused whole", tooMany.status === 400 && /batch/.test((await tooMany.json()).error.message));
  const refusedIn = (answers: Array<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>) =>
    answers.filter((a) => a.result?.isError && /tool calls in a minute/.test(a.result.content?.[0]?.text ?? "")).length;
  let refusedEarly = 0;
  for (let i = 0; i < TOOL_CALLS_PER_MINUTE / MAX_BATCH; i++) refusedEarly += refusedIn(await (await batch(MAX_BATCH, i * MAX_BATCH + 1)).json());
  check(`${TOOL_CALLS_PER_MINUTE} tool calls in a minute are fine, batched or not`, TOOL_CALLS_PER_MINUTE % MAX_BATCH === 0 && refusedEarly === 0, refusedEarly);
  const over = (await (await batch(2, 1000)).json()) as Parameters<typeof refusedIn>[0];
  check("past it each call is refused, so a batch is no way round", over.length === 2 && refusedIn(over) === 2, over);
  check("another token still has its own", (await ow.call("list_labels")).ok);
  check("…and a bad body is still answered as one", (await handleMcpRequest(new Request(URL_, { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${ownerWrite.secret}` }, body: "{not json" }))).status === 400);

  console.log("\n— tokens end when access does —");
  const ownerView = await listApiTokens(ws.id, { userId: owner.id, role: "OWNER" });
  const memberView = await listApiTokens(ws.id, { userId: member.id, role: "MEMBER" });
  check("an owner sees every token in the workspace", ownerView.length === 4, ownerView.length);
  check("a member sees their own", memberView.length === 1 && memberView[0].owner.email === MEMBER, memberView);
  check("the list carries no secret and no hash", !JSON.stringify(ownerView).includes(ownerWrite.secret) && !("tokenHash" in ownerView[0]));
  check("using a token stamps lastUsedAt", ownerView.find((t) => t.id === ownerWrite.id)?.lastUsedAt instanceof Date);
  check("a member can't revoke the owner's token", !(await revokeApiToken(ws.id, ownerRead.id, { userId: member.id, role: "MEMBER" })));
  check("a token can't be revoked through another workspace", !(await revokeApiToken(other.id, ownerRead.id, { userId: stranger.id, role: "OWNER" })));
  check("its owner can", await revokeApiToken(ws.id, ownerRead.id, { userId: owner.id, role: "OWNER" }));
  check("a revoked token is 401", (await status(post({ authorization: `Bearer ${ownerRead.secret}` }))) === 401);
  check("…mid-conversation too", !(await or.call("get_runway")).ok);
  await systemDb.membership.update({ where: { userId_workspaceId: { userId: member.id, workspaceId: ws.id } }, data: { role: "OWNER" } });
  const promoted = await connect(memberWrite.secret);
  check("a promotion shows on the next request", (await names(promoted)).has("close_books"));
  check("removing a member…", (await removeMember(ws.id, MEMBER)) === "removed");
  check("…deletes their tokens for that workspace", (await systemDb.apiToken.count({ where: { userId: member.id } })) === 0);
  check("…and the token is 401", (await status(post({ authorization: `Bearer ${memberWrite.secret}` }))) === 401);
  await setUserDisabled(STRANGER, true);
  check("a disabled user's token is 401 and deleted", (await status(post({ authorization: `Bearer ${strangerWrite.secret}` }))) === 401 && (await systemDb.apiToken.count({ where: { userId: stranger.id } })) === 0);
  // Deleting one's own account (S64): not while the only owner of a company.
  const soleOwner = await deleteUserAccount(owner.id);
  check("the only owner can't delete their account, and is told which company", !soleOwner.ok && /Mcp Test Inc/.test(soleOwner.error));
  check("someone else can, and is gone", (await deleteUserAccount(member.id)).ok && (await systemDb.user.count({ where: { id: member.id } })) === 0);

  const uneven = await unbalancedEntries(db);
  check("after all of it, the ledger still balances, entry by entry", uneven.length === 0, uneven);
}

main()
  .catch((e) => {
    fail++;
    console.error(e);
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await systemDb.$disconnect();
    console.log(`\n${pass} passed, ${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  });
