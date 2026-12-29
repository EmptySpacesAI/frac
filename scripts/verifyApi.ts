// The REST API as a program uses it: requests handed to lib/api/http.ts, which
// is all its route does, with real tokens against throwaway companies.
// docs/api.md.
//
//   pnpm run verify:api
//
// That the document describes what is served, and that docs/api.md names it
// all, is pure and runs in CI's `check`. The rest needs a local database (CI's
// db-check has one); companies are deleted afterwards.
//
// Every answer here is held to the schema the OpenAPI document gives it, and
// strictly: a field nobody described fails, so nothing slips out unnoticed.
import { local } from "./kit";
import { readFileSync } from "node:fs";
import type { z } from "zod/v4";
import { openApiDocument } from "@/lib/api/openapi";
import { OPERATIONS } from "@/lib/api/operations";
import { ERROR_CODES, type ErrorCode } from "@/lib/api/errors";
import { ErrorBody } from "@/lib/api/schemas";
import { afterName, namePage } from "@/lib/api/paging";
import { MAX_ENTRY_LINES, unstorableAt } from "@/lib/api/input";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PartlyDone, registrar, TOOL_CALLS_PER_MINUTE, type McpContext } from "@/lib/mcp/shared";
import { Refused } from "@/lib/result";
import { account, ago, bankRow, checker } from "./documentsKit";

delete process.env.RESEND_API_KEY;
const { counts, check } = checker();

type Doc = {
  openapi: string;
  paths: Record<string, Record<string, { operationId: string; parameters: Array<{ name: string; in: string }>; responses: Record<string, unknown>; requestBody?: unknown }>>;
  components: { schemas: Record<string, unknown> };
};

type ToolAnswer = { isError?: boolean; content: Array<{ text?: string }> };

/** The MCP tools' own half of what both refuse: tools declared on a stand-in server, and called as it would call them. */
async function toolsRefuse() {
  console.log("\n— what the assistant's tools refuse before they run —");
  let refreshed = 0;
  const calls = new Map<string, (args: unknown) => Promise<ToolAnswer>>();
  const server = { registerTool: (name: string, _def: unknown, run: (args: unknown) => Promise<ToolAnswer>) => calls.set(name, run) } as unknown as McpServer;
  const as = (tokenId?: string) =>
    registrar(server, { userId: "u1", email: "someone@example.invalid", workspace: { id: "w1", name: "Alder & Co", slug: "alder" }, role: "OWNER", access: "WRITE", db: {} as McpContext["db"], tokenId, onWrite: () => { refreshed++; } });
  const status = ["Looking…", "Looked"] as const;
  let ran = 0;
  const declare = (tokenId?: string) => {
    as(tokenId)("look", { title: "Look", description: "", input: {}, kind: "read", status }, async () => ({ n: ++ran }));
    as(tokenId)("two_steps", { title: "Two steps", description: "", input: {}, kind: "write", status, logged: false }, async (a: { how?: string }) => {
      if (a.how === "partly") throw new PartlyDone("It was renamed to North.", new Refused("That one is gone. Reload the page."));
      throw new Refused("Nothing was done.");
    });
  };
  const call = async (name: string, args: unknown = {}) => {
    const r = await calls.get(name)!(args);
    return { error: r.isError === true, text: r.content[0]?.text ?? "" };
  };

  declare("token-a");
  const bad = await call("look", { q: { deep: "a\0b" } });
  check("a tool is not run on text that can't be stored, and says where it is", bad.error && bad.text.startsWith("q.deep: ") && /can't be kept/.test(bad.text) && ran === 0, bad);
  const refused = await call("two_steps");
  check("a write refused whole refreshes nothing", refused.error && refused.text === "Nothing was done." && refreshed === 0, refused);
  const partly = await call("two_steps", { how: "partly" });
  check("one stopped part way says what stands, then why, and the pages refresh", partly.error && partly.text === "It was renamed to North. Then it stopped: That one is gone. Reload the page." && refreshed === 1, [partly, refreshed]);

  declare("token-b");
  let fine = 0;
  for (let i = 0; i < TOOL_CALLS_PER_MINUTE; i++) if (!(await call("look")).error) fine++;
  const over = await call("look");
  check(`a token's tool calls are counted one by one: ${TOOL_CALLS_PER_MINUTE} in a minute, then refused`, fine === TOOL_CALLS_PER_MINUTE && over.error && /tool calls in a minute/.test(over.text), [fine, over]);
  declare("token-c");
  check("…each token for itself", !(await call("look")).error);
  declare(undefined);
  let unlimited = 0;
  for (let i = 0; i < TOOL_CALLS_PER_MINUTE + 5; i++) if (!(await call("look")).error) unlimited++;
  check("the in-app chat, which has no token, is bounded by its own lookups and not by this", unlimited === TOOL_CALLS_PER_MINUTE + 5);
}

function pure() {
  console.log("\n— the document —");
  const doc = openApiDocument("https://frac.test/api/v1") as Doc;
  const text = JSON.stringify(doc);
  check("OpenAPI 3.1", doc.openapi === "3.1.0");
  const described = Object.entries(doc.paths).flatMap(([path, methods]) => Object.entries(methods).map(([m, o]) => ({ path, method: m.toUpperCase(), ...o })));
  check("it describes every operation served, and no other", described.length === OPERATIONS.length && OPERATIONS.every((op) => described.some((d) => d.path === op.path && d.method === op.method && d.operationId === op.id)));
  check("each by a name of its own", new Set(OPERATIONS.map((o) => o.id)).size === OPERATIONS.length);
  const refs = [...text.matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]);
  check("every reference in it leads somewhere", refs.length > 0 && refs.every((r) => r.startsWith("#/components/schemas/") && r.slice(21) in doc.components.schemas), refs.filter((r) => !(r.slice(21) in doc.components.schemas)));
  check(
    "it names every query parameter and path parameter taken",
    OPERATIONS.every((op) => {
      const want = [...Object.keys(op.params?.shape ?? {}).map((n) => `path ${n}`), ...Object.keys(op.query?.shape ?? {}).map((n) => `query ${n}`)].sort();
      return want.join() === doc.paths[op.path][op.method.toLowerCase()].parameters.map((p) => `${p.in} ${p.name}`).sort().join();
    })
  );
  check("a path's {names} are its parameters", OPERATIONS.every((op) => [...op.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).join() === Object.keys(op.params?.shape ?? {}).join()));
  check("a write takes a body, and a read none", OPERATIONS.every((op) => (op.access === "write") === !!op.body && (op.method === "POST") === (op.access === "write") && (op.access === "read" || !!op.activity)));
  check("every write takes a clientReference", OPERATIONS.filter((o) => o.access === "write").every((o) => "clientReference" in o.body!.shape));

  // Money is whole cents, and says so: a number field is an amount in cents or one of these.
  const COUNTS = new Set(["fiscalYearStartMonth", "othersMoved", "quantityThousandths", "nativeAmountMinor", "limit"]);
  const odd: string[] = [];
  const walk = (name: string, v: unknown): void => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (o.type === "number") odd.push(`${name} is a number`);
    if (o.type === "integer" && !name.endsWith("Cents") && !COUNTS.has(name)) odd.push(name);
    for (const [k, x] of Object.entries(o)) {
      if (k === "headers") continue;
      if (k === "properties") for (const [field, f] of Object.entries(x as object)) walk(field, f);
      else walk(typeof o.name === "string" && k === "schema" ? o.name : name, x);
    }
  };
  walk("", doc);
  check("no amount in it is anything but whole cents, by name", odd.length === 0, odd);

  console.log("\n— a list paged by name —");
  const people = [{ name: "Alder", id: "c1" }, { name: "Alder", id: "c2" }, { name: "Birch", id: "c0" }];
  const first = namePage(people, 2);
  check("a page of limit + 1 rows is the page, and where the next begins", first.rows.length === 2 && first.nextCursor !== null && namePage(people, 3).nextCursor === null);
  check("…which is after the last name seen, or the same name and a later id", JSON.stringify(afterName(first.nextCursor ?? undefined)) === JSON.stringify({ OR: [{ name: { gt: "Alder" } }, { name: "Alder", id: { gt: "c2" } }] }) && JSON.stringify(afterName(undefined)) === "{}");
  const refused = (cursor: string) => { try { afterName(cursor); return false; } catch { return true; } };
  check("a cursor it never gave is refused", ["nonsense", Buffer.from(JSON.stringify(["c1", 3])).toString("base64url"), Buffer.from(JSON.stringify(["a\0", "c1"])).toString("base64url")].every(refused));

  console.log("\n— what both the API and the assistant's tools refuse —");
  check("text that can't be stored is found, with where it is", unstorableAt({ memo: "fine", lines: [{ memo: "a\0b" }] })?.join(".") === "lines.0.memo" && unstorableAt({ q: "\ud800" })?.join() === "q" && unstorableAt({ memo: "fine 😀", n: 3, deep: [null, { ok: "é" }] }) === null);
  check("an entry's lines have one ceiling, and the API's schema is held to it", MAX_ENTRY_LINES === 500 && JSON.stringify(doc).includes(`"maxItems":${MAX_ENTRY_LINES}`));

  const page = readFileSync("docs/api.md", "utf8");
  const left = OPERATIONS.filter((op) => !page.includes(`\`${op.method} ${op.path}\``)).map((o) => `${o.method} ${o.path}`);
  check("docs/api.md names every operation", left.length === 0, left);
  const gone = [...page.matchAll(/`(GET|POST|PUT|PATCH|DELETE) (\/[^`?]*)`/g)].filter((m) => m[2] !== "/api/v1/openapi.json" && !OPERATIONS.some((op) => op.method === m[1] && op.path === m[2]));
  check("…and none that isn't there", gone.length === 0, gone.map((m) => m[0]));
  const codes = (Object.keys(ERROR_CODES) as ErrorCode[]).filter((c) => !page.includes(`\`${c}\``));
  check("…and every error code", codes.length === 0, codes);
}

const SLUGS = ["zz-api-a", "zz-api-b"];
const [OWNER, VIEWER] = ["zz-api-owner@example.invalid", "zz-api-viewer@example.invalid"];
const BASE = "http://frac.test/api/v1";

type Said = { status: number; body: any; headers: Headers };

async function withDatabase() {
  if (!local()) return console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:api");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace, removeMember } = await import("@/lib/workspaces");
  const { createApiToken, revokeApiToken } = await import("@/lib/apiTokens");
  const { handleApiRequest, REQUESTS_PER_MINUTE } = await import("@/lib/api/http");
  const { profitAndLoss, balanceSheet, trialBalance, cashFlow } = await import("@/lib/reports");
  const { endOfDay, toInputDate } = await import("@/lib/period");
  const { companyToday } = await import("@/lib/companyClock");
  const { recategorizeLine, reverseEntry } = await import("@/lib/journalEdits");
  const { closeBooks, setBooksLock } = await import("@/lib/lock");
  const { saveCustomer, saveInvoice, saveInvoiceDefaults } = await import("@/lib/invoices");
  const { saveBill, recordPayment } = await import("@/lib/bills");
  const { attachDocument } = await import("@/lib/documents");

  const clean = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { in: SLUGS } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: { in: [OWNER, VIEWER] } } });
  };
  await clean();
  try {
    await systemDb.user.createMany({ data: [{ email: OWNER, name: "Olive Owner" }, { email: VIEWER, name: "Vera Viewer" }].map((u) => ({ ...u, emailVerified: true, lastLoginAt: new Date() })) });
    const owner = await systemDb.user.findFirstOrThrow({ where: { email: OWNER } });
    const [a, b] = [await createWorkspace({ slug: SLUGS[0], name: "Alder & Co", ownerEmail: OWNER }), await createWorkspace({ slug: SLUGS[1], name: "Birch Ltd", ownerEmail: OWNER })];
    await systemDb.membership.createMany({ data: [a, b].map((w) => ({ userId: owner.id, workspaceId: w.id, role: "OWNER" })), skipDuplicates: true });
    const [db, other] = [workspaceDb(a.id), workspaceDb(b.id)];
    // The fixtures are dated by the UTC day (documentsKit's `ago`), and the API's
    // default "as of" is the company's own day: in New York, the default zone,
    // the two differ every evening, and today's rows would be tomorrow's.
    for (const w of [db, other]) await w.workspaceSettings.updateMany({ data: { timeZone: "UTC" } });
        const token = async (workspaceId: string, access: "READ" | "WRITE", userId = owner.id, expiresAt: Date | null = null) =>
      createApiToken({ userId, workspaceId, name: `Sales site ${access}`, access, expiresAt });
    let writes = 0;
    // A token is limited to so many requests a minute, and this suite makes
    // more than that with W: past a hundred, another just like it stands in.
    let [writer, used] = ["", 0];
    const call = async (as: string | null, method: string, path: string, body?: unknown): Promise<Said> => {
      if (as === W && ++used % 100 === 0) writer = (await token(a.id, "WRITE")).secret;
      const secret = as === W ? writer : as;
      const req = new Request(`${BASE}${path}`, {
        method,
        headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
      });
      const res = await handleApiRequest(req, { onWrite: () => void writes++ });
      return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
    };
    const schemaFor = (method: string, path: string) => {
      const p = path.split("?")[0].split("/");
      return OPERATIONS.find((o) => o.method === method && o.path.split("/").length === p.length && o.path.split("/").every((x, i) => x.startsWith("{") || x === p[i]));
    };
    const seen = new Set<string>();
    /** A call that should work, its answer held to the document. */
    const good = async (secret: string, method: string, path: string, body?: unknown) => {
      const r = await call(secret, method, path, body);
      const op = schemaFor(method, path);
      const parsed = (op?.response as z.ZodType | undefined)?.safeParse(r.body);
      if (r.status >= 300 || !parsed?.success) check(`${method} ${path} answers as the document says`, false, { status: r.status, body: r.body, issues: parsed?.error?.issues });
      else seen.add(op!.id);
      return r.body;
    };
    const no = (name: string, r: Said, code: ErrorCode, more: (e: { code: string; message: string; param?: string }) => boolean = () => true) =>
      check(name, r.status === ERROR_CODES[code] && ErrorBody.safeParse(r.body).success && r.body.error.code === code && more(r.body.error), { status: r.status, body: r.body });

    const W = (await token(a.id, "WRITE")).secret;
    writer = W;
    const R = (await token(a.id, "READ")).secret;

    console.log("\n— who may —");
    const none = await call(null, "GET", "/company");
    no("without a token: 401, and what to send", none, "unauthorized");
    check("…which says it wants a bearer token", /^Bearer/.test(none.headers.get("www-authenticate") ?? ""));
    no("a path that isn't there says the same to someone with no token", await call(null, "GET", "/nothing"), "unauthorized");
    no("a made-up token", await call("rbk_nope", "GET", "/company"), "unauthorized");
    no("a token that isn't one of ours", await call("sk-123", "GET", "/company"), "unauthorized");
    no("an expired one", await call((await token(a.id, "READ", owner.id, new Date(Date.now() - 1000))).secret, "GET", "/company"), "unauthorized", (e) => /expired/.test(e.message));
    const gone = await token(a.id, "READ");
    check("one that works…", (await call(gone.secret, "GET", "/company")).status === 200);
    await revokeApiToken(a.id, gone.id, { userId: owner.id, role: "OWNER" });
    no("…stops when it is revoked", await call(gone.secret, "GET", "/company"), "unauthorized");
    const basic = await handleApiRequest(new Request(`${BASE}/company`, { headers: { authorization: `Basic ${W}`, cookie: "rbk_demo=1" } }));
    check("only as a bearer token, and no cookie opens it", basic.status === 401);
    const viewer = await systemDb.user.findFirstOrThrow({ where: { email: VIEWER } });
    await systemDb.membership.create({ data: { userId: viewer.id, workspaceId: a.id, role: "VIEWER" } });
    const V = (await token(a.id, "WRITE", viewer.id)).secret;
    check("a viewer's token reads", (await good(V, "GET", "/company")).access === "read");
    no("…and never writes, whatever it was made with", await call(V, "POST", "/transactions", {}), "read_only");
    no("a read-only token can't write, and is told that before what is wrong with the body", await call(R, "POST", "/journal-entries", "not json"), "read_only");
    for (const op of OPERATIONS.filter((o) => o.access === "write")) no(`…nor ${op.method} ${op.path}`, await call(R, op.method, op.path.replace("{id}", "x"), {}), "read_only");
    await removeMember(a.id, VIEWER);
    no("someone taken off the team", await call(V, "GET", "/company"), "unauthorized");

    console.log("\n— the company and its accounts —");
    const bank = await db.account.create({ data: { code: "1015", name: "Local Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    await other.account.create({ data: { code: "1015", name: "Birch's Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const today = toInputDate(await companyToday(db));
    const company = await good(W, "GET", "/company");
    check("the token's own", company.id === a.id && company.name === "Alder & Co" && company.access === "write" && company.today === today && company.booksClosedThrough === null, company);
    const day = (n: number) => toInputDate(ago(n));

    console.log("\n— adding —");
    const sale = { direction: "in", date: day(3), description: "Order 1001", amountCents: 12345, bankAccountCode: "1015", categoryAccountCode: "4000", clientReference: "order-1001" };
    const wrote = writes;
    const added = await call(W, "POST", "/transactions", sale);
    check("a transaction: 201, its id", added.status === 201 && added.body.repeated === false && !!added.body.id, added);
    check("…the pages are told once", writes === wrote + 1);
    const t1 = await good(W, "GET", `/transactions/${added.body.id}`);
    check(
      "…and it reads back in whole cents, with both its lines",
      t1.amountCents === 12345 && t1.direction === "in" && t1.source === "MANUAL" && t1.lines.length === 2 &&
        t1.lines.find((l: any) => l.role === "bank").debitCents === 12345 && t1.lines.find((l: any) => l.role === "category").accountCode === "4000",
      t1
    );
    const again = await call(W, "POST", "/transactions", sale);
    check("sent again with its clientReference: 200, the same one, nothing added", again.status === 200 && again.body.id === added.body.id && again.body.repeated === true && (await db.transaction.count()) === 1 && writes === wrote + 1, again);
    const raced = await Promise.all([1, 2, 3].map(() => call(W, "POST", "/transactions", { ...sale, description: "Order 1002", clientReference: "order-1002" })));
    check("three at once with one reference book one", new Set(raced.map((r) => r.body.id)).size === 1 && (await db.transaction.count()) === 2 && raced.filter((r) => r.status === 201).length === 1, raced.map((r) => [r.status, r.body]));
    const entry = await call(W, "POST", "/journal-entries", {
      date: day(2), memo: "Owner's laptop", clientReference: "laptop",
      lines: [{ accountCode: "5000", debitCents: 90_000, memo: "Laptop" }, { accountCode: "2600", creditCents: 90_000 }],
    });
    check("a journal entry", entry.status === 201, entry);
    const entry2 = await good(W, "POST", "/journal-entries", { date: day(2), memo: "Owner's laptop", clientReference: "laptop", lines: [{ accountCode: "5000", debitCents: 90_000, memo: "Laptop" }, { accountCode: "2600", creditCents: 90_000 }] });
    check("…once", entry2.repeated && entry2.id === entry.body.id, entry2);
    no("…and its reference sent with other amounts is refused, not answered as done", await call(W, "POST", "/journal-entries", { date: day(2), memo: "Owner's laptop", clientReference: "laptop", lines: [{ accountCode: "5000", debitCents: 1 }, { accountCode: "2600", creditCents: 1 }] }), "refused");
    const e1 = await good(W, "GET", `/journal-entries/${entry.body.id}`);
    check("…as its debits and credits", e1.lines[0].debitCents === 90_000 && e1.lines[0].memo === "Laptop" && e1.lines[1].creditCents === 90_000 && e1.transactionId === null, e1);

    console.log("\n— saying what one was for —");
    const uncategorized = await account(db, "6900");
    const software = await account(db, "5000");
    const meals = await db.account.create({ data: { code: "5999", name: "Team meals", type: "EXPENSE", normalBalance: "DEBIT" } });
    const [z1, z2, z3] = [await bankRow(db, bank.id, ago(9), -2_000, [[uncategorized.id, 2_000]], "ZEPHYR HOSTING"), await bankRow(db, bank.id, ago(8), -2_100, [[uncategorized.id, 2_100]], "ZEPHYR HOSTING"), await bankRow(db, bank.id, ago(7), -700, [[uncategorized.id, 700]], "CORNER CAFE")];
    const waiting = await good(W, "GET", "/transactions?uncategorizedOnly=true");
    check("what still needs a category", waiting.data.length === 3 && waiting.data.every((t: any) => t.isUncategorized), waiting.data.length);
    const filed = await good(W, "POST", `/transactions/${z1}/categorize`, { accountCode: "5000", clientReference: "file-1" });
    check("one categorized teaches its rule, and the counterparty's others go too", filed.ruleLearned && filed.othersMoved === 1 && !filed.repeated, filed);
    check("…as the books have it", (await good(W, "GET", `/transactions/${z2}`)).lines.some((l: any) => l.accountCode === "5000"));
    // A person changes their mind, and then the program's retry arrives.
    const line = (await db.transaction.findUniqueOrThrow({ where: { id: z1 }, select: { journalEntry: { select: { lines: true } } } })).journalEntry!.lines.find((l) => l.accountId === software.id)!;
    await recategorizeLine(db, line.id, meals.id, { learn: false });
    const late = await good(W, "POST", `/transactions/${z1}/categorize`, { accountCode: "5000", clientReference: "file-1" });
    check("a retry gets its answer and moves nothing, though a person has moved it since", late.repeated && late.ruleLearned && late.othersMoved === 1 && (await db.journalLine.findUniqueOrThrow({ where: { id: line.id } })).accountId === meals.id, late);
    no("the reference can't be used for another", await call(W, "POST", `/transactions/${z3}/categorize`, { accountCode: "5000", clientReference: "file-1" }), "refused", (e) => /already used/.test(e.message));
    const both = await Promise.all([1, 2, 3].map(() => call(W, "POST", `/transactions/${z3}/categorize`, { accountCode: "5999", clientReference: "file-2" })));
    check("three at once move it once", both.every((r) => r.status === 200) && both.filter((r) => !r.body.repeated).length === 1, both.map((r) => [r.status, r.body]));
    no("a category that isn't on the chart names the field", await call(W, "POST", `/transactions/${z3}/categorize`, { accountCode: "9999" }), "invalid_request", (e) => e.param === "accountCode");
    no("the bank side stays the bank's", await call(W, "POST", `/transactions/${z3}/categorize`, { accountCode: "5000", lineId: (await good(W, "GET", `/transactions/${z3}`)).lines.find((l: any) => l.role === "bank").id }), "refused");

    console.log("\n— what is refused —");
    const bad = async (name: string, body: unknown, param?: string, code: ErrorCode = "invalid_request") => no(name, await call(W, "POST", "/transactions", body), code, (e) => param === undefined || e.param === param);
    await bad("dollars with a decimal point", { ...sale, clientReference: "x1", amountCents: 12.5 }, "amountCents");
    await bad("an amount as text", { ...sale, clientReference: "x1", amountCents: "1250" }, "amountCents");
    await bad("nothing, or less", { ...sale, clientReference: "x1", amountCents: -5 }, "amountCents");
    await bad("a day that doesn't exist", { ...sale, clientReference: "x1", date: "2026-02-30" }, "date");
    await bad("a field nobody has heard of, by its name", { ...sale, clientReference: "x1", amount: 5 }, "amount");
    await bad("a missing one", { direction: "in" });
    await bad("an account that isn't there", { ...sale, clientReference: "x1", categoryAccountCode: "9999" }, "categoryAccountCode");
    await bad("a NUL, which Postgres can't keep", { ...sale, clientReference: "x1", description: "a\0b" }, "description");
    await bad("half an emoji", { ...sale, clientReference: "x1", description: "a\ud83d" }, "description");
    await bad("a reference the app keeps for itself", { ...sale, clientReference: "invpay:1" }, undefined, "refused");
    await bad("a day still to come", { ...sale, clientReference: "x1", date: day(-30) }, undefined, "refused");
    await bad("money that moves through no bank", { ...sale, clientReference: "x1", bankAccountCode: "5000" }, undefined, "refused");
    no("a body that isn't JSON: 400", await call(W, "POST", "/transactions", "{nope"), "invalid_json");
    no("a list, or nothing at all", await call(W, "POST", "/transactions", []), "invalid_request");
    no("a body past the limit: 413", await call(W, "POST", "/transactions", JSON.stringify({ description: "x".repeat(600_000) })), "too_large");
    const entryOf = (lines: unknown[]) => ({ date: day(1), memo: "x", lines });
    no("debits that don't equal the credits", await call(W, "POST", "/journal-entries", entryOf([{ accountCode: "5000", debitCents: 5 }, { accountCode: "2600", creditCents: 6 }])), "refused");
    no("a line that is both", await call(W, "POST", "/journal-entries", entryOf([{ accountCode: "5000", debitCents: 5, creditCents: 5 }, { accountCode: "2600", creditCents: 5 }])), "invalid_request", (e) => e.param === "lines.0");
    no("an account on a line that isn't there, by which line", await call(W, "POST", "/journal-entries", entryOf([{ accountCode: "5000", debitCents: 5 }, { accountCode: "9999", creditCents: 5 }])), "invalid_request", (e) => e.param === "lines.1.accountCode");
    check("none of that left anything behind", (await db.journalEntry.count()) === 6);

    console.log("\n— the wrong address —");
    no("nothing there: 404", await call(W, "GET", "/nothing"), "not_found");
    no("…nor at a path with a broken escape", await call(W, "GET", "/transactions/%E0%A4%A"), "not_found");
    const put = await call(W, "PUT", "/transactions", {});
    no("a method it doesn't take: 405", put, "method_not_allowed");
    check("…saying which it does", put.headers.get("allow") === "GET, POST", put.headers.get("allow"));
    no("an id that is nobody's", await call(W, "GET", "/transactions/nope"), "not_found");
    no("an id with a NUL in it", await call(W, "GET", "/transactions/a%00b"), "invalid_request");
    no("a filter misspelled is refused, not ignored", await call(W, "GET", "/transactions?form=2026-01-01"), "invalid_request", (e) => e.param === "form");
    no("a filter given twice", await call(W, "GET", "/transactions?limit=1&limit=2"), "invalid_request", (e) => e.param === "limit");
    for (const [q, param] of [["limit=0", "limit"], ["limit=201", "limit"], ["limit=ten", "limit"], ["from=2026-13-01", "from"], ["uncategorizedOnly=yes", "uncategorizedOnly"], ["source=VENMO", "source"], ["search=%00", "search"], ["cursor=abc", "cursor"], ["cursor=WzEsMiwzXQ", "cursor"], ["cursor=WzFlOTksMSwiYSJd", "cursor"]] as const)
      no(`?${q}`, await call(W, "GET", `/transactions?${q}`), "invalid_request", (e) => e.param === param);
    no("from after to", await call(W, "GET", "/reports/profit-and-loss?from=2026-02-01&to=2026-01-01"), "refused");
    no("a parameter where there are none", await call(W, "GET", "/company?x=1"), "invalid_request", (e) => e.param === "x");
    // The ends of the calendar, in a filter and in a cursor somebody made up: an answer or a 422, and never a server error.
    const place = (ms: number) => Buffer.from(JSON.stringify([ms, ms, "x"])).toString("base64url");
    const edges = ["/transactions?from=0000-01-01", "/transactions?to=9999-12-31", "/reports/profit-and-loss?from=0001-01-01&to=9999-12-31", "/reports/balance-sheet?asOf=0000-12-31", "/reports/balance-sheet?asOf=9999-12-31", "/accounts?asOf=0001-01-01", "/reports/cash-flow?from=0000-01-01&to=0000-01-02", `/transactions?cursor=${place(8.64e15)}`, `/journal-entries?cursor=${place(-8.64e15)}`, `/transactions?cursor=${place(-62_000_000_000_000)}`];
    const broke: unknown[] = [];
    for (const path of edges) {
      const r = await call(W, "GET", path);
      if (r.status !== 200 && r.status !== 422) broke.push([path, r.status]);
    }
    check("no day, however far off, breaks it", broke.length === 0, broke);
    check("HEAD is a GET", (await handleApiRequest(new Request(`${BASE}/company`, { method: "HEAD", headers: { authorization: `Bearer ${R}` } }))).status === 200);

    console.log("\n— another company's anything —");
    const birch = (await token(b.id, "WRITE")).secret;
    check("the other token is the other company's", (await good(birch, "GET", "/company")).id === b.id);
    no("its ids are nobody's here: a transaction", await call(birch, "GET", `/transactions/${added.body.id}`), "not_found");
    no("…categorizing it", await call(birch, "POST", `/transactions/${z1}/categorize`, { accountCode: "5000" }), "not_found");
    no("…even by the reference that did it there", await call(birch, "POST", `/transactions/${z1}/categorize`, { accountCode: "5000", clientReference: "file-1" }), "not_found");
    no("…an entry", await call(birch, "GET", `/journal-entries/${entry.body.id}`), "not_found");
    check("its lists are its own", (await good(birch, "GET", "/transactions")).data.length === 0 && (await good(birch, "GET", "/journal-entries")).data.length === 0);
    const theirs = await good(birch, "POST", "/transactions", sale);
    check("the same reference there is another transaction", theirs.repeated === false && theirs.id !== added.body.id && (await db.transaction.count()) === 5);
    const cursorA = (await good(W, "GET", "/transactions?limit=1")).nextCursor;
    const withOurs = await good(birch, "GET", `/transactions?cursor=${cursorA}`);
    check("our cursor opens nothing of ours there", withOurs.data.every((t: any) => t.id === theirs.id), withOurs);

    console.log("\n— pages and filters —");
    for (let i = 0; i < 7; i++) await bankRow(db, bank.id, ago(20), -100 - i, [[software.id, 100 + i]], `TIED ${i}`);
    const walk = async (path: string, meanwhile?: () => Promise<unknown>) => {
      const ids: string[] = [];
      for (let cursor: string | null = "", n = 0; cursor !== null && n < 40; n++) {
        const page: any = await good(W, "GET", `${path}${path.includes("?") ? "&" : "?"}limit=3${cursor ? `&cursor=${cursor}` : ""}`);
        ids.push(...page.data.map((r: any) => r.id));
        cursor = page.nextCursor;
        if (n === 0) await meanwhile?.();
      }
      return ids;
    };
    const whole = (await good(W, "GET", "/transactions?limit=200")).data.map((t: any) => t.id);
    check("pages are the whole list, each once and in order, a tied day included", (await walk("/transactions")).join() === whole.join() && whole.length === 12, whole.length);
    const during = await walk("/transactions", () => call(W, "POST", "/transactions", { ...sale, date: day(0), description: "Meanwhile", clientReference: "meanwhile" }));
    check("one that arrives between two pages neither repeats a row nor hides one", during.join() === whole.join());
    const entries = (await good(W, "GET", "/journal-entries?limit=200")).data.map((t: any) => t.id);
    check("the journal's pages too", (await walk("/journal-entries")).join() === entries.join() && entries.length === 14, entries.length);
    const ids = async (q: string) => (await good(W, "GET", `/transactions?${q}`)).data.map((t: any) => t.description);
    check("by text, % and _ as typed", (await ids("search=zephyr")).length === 2 && (await ids("search=%25")).length === 0 && (await ids("search=_")).length === 0);
    check("by amount, either way", (await ids("minAmountCents=2000&maxAmountCents=2100")).length === 2);
    check("by account, direction and source", (await ids("accountCode=5999")).length === 2 && (await ids("direction=in")).length === 3 && (await ids("source=MANUAL")).length === 3);
    check("by day, both ends in", (await ids(`from=${day(9)}&to=${day(8)}`)).length === 2);
    check("only entries with no transaction", (await good(W, "GET", "/journal-entries?manualOnly=true")).data.length === 1);

    console.log("\n— the statements, as the pages have them —");
    const [from, to] = [ago(30), endOfDay(ago(0))];
    const range = `from=${toInputDate(from)}&to=${toInputDate(ago(0))}`;
    const [pnl, pl] = [await profitAndLoss(db, from, to), await good(W, "GET", `/reports/profit-and-loss?${range}`)];
    check("profit and loss", pl.netIncomeCents === pnl.netIncome && pl.totalIncomeCents === pnl.totalIncome && pl.expenses.length === pnl.expense.length && pnl.netIncome !== 0, pl);
    const [bs, sheet] = [await balanceSheet(db, to), await good(W, "GET", "/reports/balance-sheet")];
    check("balance sheet, and it balances", sheet.totalAssetsCents === bs.totalAssets && sheet.totalAssetsCents === sheet.totalLiabilitiesCents + sheet.totalEquityCents && sheet.asOf === today, sheet);
    const [tb, trial] = [await trialBalance(db, to), await good(W, "GET", "/reports/trial-balance")];
    check("trial balance", trial.totalDebitCents === tb.totalDebit && trial.totalDebitCents === trial.totalCreditCents && trial.totalDebitCents > 0, trial);
    const [cf, flow] = [await cashFlow(db, from, to), await good(W, "GET", `/reports/cash-flow?${range}`)];
    check("cash flow", flow.netChangeCents === cf.netChange && flow.openingCashCents + flow.netChangeCents === flow.closingCashCents && flow.netChangeCents !== 0, flow);
    const accounts = await good(W, "GET", "/accounts");
    check("accounts, with the bank's balance", accounts.data.find((x: any) => x.code === "1015").balanceCents === cf.closingCash && accounts.data.find((x: any) => x.code === "1015").isBank, accounts.asOf);
    await db.account.update({ where: { id: meals.id }, data: { isArchived: true } });
    const has = (r: any) => r.data.some((x: any) => x.code === "5999");
    check("an archived account only when asked for", !has(await good(W, "GET", "/accounts")) && has(await good(W, "GET", "/accounts?includeArchived=true")));

    console.log("\n— invoices, bills and customers —");
    const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
      if (!r.ok) throw new Error(`refused: ${(r as unknown as { error: string }).error}`);
      return r as Extract<T, { ok: true }>;
    };
    // Made-up numbers in the places a real one could be typed.
    const SECRET = "TAXNUMBER-98-7654321";
    ok(await saveInvoiceDefaults(db, { prefix: "INV-", nextNumber: 1, termsDays: 30, fromDetails: `1 Elm St, ${SECRET}`, notes: `Pay to ${SECRET}`, paymentUrl: null, taxName: null, taxRateMilli: 0 }));
    const sales = await account(db, "4000");
    const cust = ok(await saveCustomer(db, { name: "Maple Bakery", email: "ap@maple.example", address: "2 Oak St" })).id;
    const oldOne = await db.customer.create({ data: { name: "Old Mill", isArchived: true } });
    const invoiceIds: string[] = [];
    for (const [i, due] of [[1, -20], [2, 5], [3, 6], [4, 7]] as const)
      invoiceIds.push(ok(await saveInvoice(db, { customerId: cust, date: ago(30 + i), dueDate: ago(due), notes: `Pay to ${SECRET}`, paymentUrl: null, taxName: null, taxRateMilli: 0, clientReference: `i${i}`, lines: [{ description: "Bread", quantityMilli: 1500, unitPriceCents: 1000, accountId: sales.id, taxable: false }] }, { issue: i !== 4 })).id);
    const invoices = await good(W, "GET", "/invoices");
    check("every invoice, a draft too", invoices.data.length === 4 && invoices.data.filter((i: any) => i.status === "draft").length === 1, invoices);
    check("what is owed, and what is late", (await good(W, "GET", "/invoices?status=owed")).data.length === 3 && (await good(W, "GET", "/invoices?status=overdue")).data.length === 2);
    check("their pages", (await walk("/invoices")).join() === invoices.data.map((i: any) => i.id).join());
    const invoice = await good(W, "GET", `/invoices/${invoiceIds[0]}`);
    check("one, with its lines", invoice.lines[0].quantityThousandths === 1500 && invoice.lines[0].amountCents === 1500 && invoice.totalCents === 1500 && invoice.customerName === "Maple Bakery", invoice);
    const bill = ok(await saveBill(db, { vendorName: "Oak Supply", number: "77", date: ago(12), dueDate: ago(2), notes: `Wire to ${SECRET}`, lines: [{ description: "Boxes", amountCents: 4_000, accountId: software.id }] })).id;
    ok(await recordPayment(db, { billId: bill, fundsAccountId: bank.id, date: ago(1), amountCents: 1_500, clientReference: "p1" }));
    const bills = await good(W, "GET", "/bills?vendor=oak");
    check("a bill paid in part", bills.data.length === 1 && bills.data[0].paidCents === 1_500 && bills.data[0].owedCents === 2_500, bills);
    const oneBill = await good(W, "GET", `/bills/${bill}`);
    check("…and what paid it", oneBill.payments.length === 1 && oneBill.payments[0].amountCents === 1_500 && oneBill.lines[0].accountCode === "5000", oneBill);
    check("customers, and archived ones only when asked for", (await good(W, "GET", "/customers")).data.length === 1 && (await good(W, "GET", "/customers?includeArchived=true")).data.some((c: any) => c.id === oldOne.id));
    const firstPage = await good(W, "GET", "/customers?includeArchived=true&limit=1");
    const secondPage = await good(W, "GET", `/customers?includeArchived=true&limit=1&cursor=${firstPage.nextCursor}`);
    check("…a page at a time, by name, each once", firstPage.data.length === 1 && secondPage.data.length === 1 && secondPage.nextCursor === null && [firstPage.data[0].name, secondPage.data[0].name].join() === (await good(W, "GET", "/customers?includeArchived=true")).data.map((c: any) => c.name).join(), [firstPage, secondPage]);
    no("…and not from a cursor of another list's", await call(W, "GET", `/customers?cursor=${Buffer.from(JSON.stringify(["c1", 3])).toString("base64url")}`), "invalid_request", (e) => e.param === "cursor");
    for (const path of [`/invoices/${invoiceIds[0]}`, `/bills/${bill}`]) no(`another company's ${path.split("/")[1]}`, await call(birch, "GET", path), "not_found");
    check("…nor in its lists", (await good(birch, "GET", "/invoices")).data.length + (await good(birch, "GET", "/bills")).data.length + (await good(birch, "GET", "/customers?includeArchived=true")).data.length === 0);

    console.log("\n— what never comes out —");
    ok(await attachDocument(db, { transactionId: z1, filename: "receipt.pdf", bytes: new TextEncoder().encode("%PDF-1.4 x"), uploadedByUserId: owner.id }));
    check("a file's name is there, the file isn't", (await good(W, "GET", `/transactions/${z1}`)).documents[0].filename === "receipt.pdf");
    let said = "";
    const everything = (await token(a.id, "READ")).secret;
    for (const op of OPERATIONS.filter((o) => o.method === "GET")) {
      const id = { "/invoices/{id}": invoiceIds[0], "/bills/{id}": bill, "/transactions/{id}": z1, "/journal-entries/{id}": entry.body.id }[op.path] ?? "";
      said += JSON.stringify((await call(everything, "GET", op.path.replace("{id}", id))).body);
    }
    check("notes and letterheads, where a tax number gets typed, are nowhere in it", said.length > 5_000 && !said.includes(SECRET));
    check("nor anyone's email but a customer's, nor a token, nor the other company", !said.includes(OWNER) && !said.includes("rbk_") && !said.includes("Birch"));

    console.log("\n— a closed month —");
    ok(await closeBooks(db, ago(5)));
    check("the company says so", (await good(W, "GET", "/company")).booksClosedThrough === day(5));
    no("nothing is added to it", await call(W, "POST", "/transactions", { ...sale, date: day(6), clientReference: "closed-1" }), "refused", (e) => /closed/i.test(e.message));
    no("nor moved in it", await call(W, "POST", `/transactions/${z1}/categorize`, { accountCode: "5000" }), "refused");
    check("its transactions say so", (await good(W, "GET", `/transactions/${z1}`)).isClosed === true);
    await setBooksLock(db, null);
    ok(await reverseEntry(db, entry.body.id));
    check("a reversed entry names its reversal", !!(await good(W, "GET", `/journal-entries/${entry.body.id}`)).reversedByEntryId);

    console.log("\n— Activity —");
    const log = await db.activityEvent.findMany({ where: { via: "api" }, orderBy: { at: "asc" } });
    // Two sales, one meanwhile, the entry, three categorizations: no repeat and no refusal among them.
    check("each change once, by whose token and which", log.length === 6 && log.every((e) => e.client === "Sales site WRITE" && e.userId === owner.id), log.map((e) => `${e.action}: ${e.detail}`));
    check("…saying what it was", log.some((e) => e.action === "Added a transaction" && e.detail.includes("Order 1001")) && log.some((e) => e.action === "Categorized a transaction" && e.detail.includes(z1)));

    console.log("\n— the limit —");
    const L = (await token(a.id, "READ")).secret;
    let last: Said = { status: 0, body: null, headers: new Headers() };
    for (let i = 0; i < REQUESTS_PER_MINUTE; i++) last = await call(L, "GET", "/nothing");
    check(`${REQUESTS_PER_MINUTE} requests in a minute are fine`, last.status === 404);
    last = await call(L, "GET", "/company");
    no("one more: 429", last, "rate_limited");
    check("…with how long to wait", last.headers.get("retry-after") === "60");
    check("another token still has its own", (await call(everything, "GET", "/company")).status === 200);
    const { WRONG_TOKENS_PER_MINUTE } = await import("@/lib/apiTokens");
    const fromHere = (secret: string, ip: string) =>
      handleApiRequest(new Request(`${BASE}/company`, { headers: { authorization: `Bearer ${secret}`, "x-forwarded-for": `203.0.113.9, ${ip}` } }));
    for (let i = 0; i < WRONG_TOKENS_PER_MINUTE; i++) await fromHere(`rbk_made_up_${i}`, "198.51.100.7");
    const guessed = await fromHere("rbk_made_up_again", "198.51.100.7");
    check(`${WRONG_TOKENS_PER_MINUTE} made-up tokens from one address, and the next is 429 before the database is asked`, guessed.status === 429 && guessed.headers.get("retry-after") === "60");
    check("…a real one from there waits the minute too", (await fromHere(everything, "198.51.100.7")).status === 429);
    check("…while another address is answered", (await fromHere(everything, "198.51.100.8")).status === 200);
    const fresh = (await token(a.id, "READ")).secret;
    const many = await Promise.all(Array.from({ length: WRONG_TOKENS_PER_MINUTE + 5 }, () => fromHere(fresh, "198.51.100.9")));
    check("good tokens, all at once, aren't counted against their address", many.every((r) => r.status === 200) && (await fromHere("rbk_one_wrong", "198.51.100.9")).status === 401, many.map((r) => r.status));
    // A hosted assistant's many customers share an address, and each one's access token expires hourly.
    const lapsed = (await token(a.id, "READ", owner.id, new Date(Date.now() - 1000))).secret;
    const stale: number[] = [];
    for (let i = 0; i < WRONG_TOKENS_PER_MINUTE + 5; i++) stale.push((await fromHere(lapsed, "198.51.100.11")).status);
    check("an expired token is refused each time, and is not a guess", stale.every((s) => s === 401), stale);
    check("…so a good one from the same address is still answered", (await fromHere(everything, "198.51.100.11")).status === 200);

    const unheard = OPERATIONS.filter((o) => !seen.has(o.id)).map((o) => o.id);
    check("every operation answered as the document says it does", unheard.length === 0, unheard);
    const doc = await handleApiRequest(new Request(`${BASE}/openapi.json`));
    check("the document itself needs no token", doc.status === 200 && ((await doc.json()) as Doc).openapi === "3.1.0");
  } finally {
    await clean();
    await systemDb.$disconnect();
  }
}

pure();
toolsRefuse()
  .then(withDatabase)
  .catch((e) => {
    counts.fail++;
    console.error(e);
  })
  .finally(() => {
    console.log(`\n${counts.pass} passed, ${counts.fail} failed\n`);
    process.exit(counts.fail ? 1 : 0);
  });
