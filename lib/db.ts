import { AsyncLocalStorage } from "node:async_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@prisma/client";
import { onAmplify } from "@/lib/amplify";
import { atOnce } from "@/lib/atOnce";
import { ThawingPool } from "@/lib/pgPool";

// Tenant isolation is two layers, each enough on its own ("Two layers",
// docs/workspaces.md). The code names the workspace on every query: the filter
// below adds it to each model call, and raw SQL writes
// `"workspaceId" = current_workspace_id()` on every ledger table it reads
// (`pnpm check:workspace` fails on one that doesn't). Postgres then holds the
// same line with a row-level-security policy on every ledger table. The parts
// that matter here:
//
//  - `workspaceDb(id)` is how ledger data is read and written. Each operation
//    runs in its own short transaction that first sets `app.workspace_id`
//    (SET LOCAL semantics), so the scope cannot leak onto a pooled connection
//    that another request picks up next.
//  - `systemDb` is unscoped. It is for the global tables (Workspace,
//    Membership, User) and refuses a ledger table unless the call itself names
//    the workspace, so forgetting the scope fails closed.

// Money columns are BIGINT in Postgres (H12: a 32-bit INTEGER tops out at
// $21.4M per line, or ¥21M / ₩21M in native minor units). Prisma hands a
// BIGINT back as a JavaScript bigint, which every reader would then have to
// convert before adding, formatting or sending to a client component (bigint
// does not serialise). This result extension converts the cents columns
// to number once, at the read edge, for every query on either client and
// inside every transaction — a ledger line in number-safe range is
// 9,007,199,254,740,991 cents, ninety trillion dollars. Writes accept plain
// numbers. Aggregates (`_sum` on groupBy/aggregate) and raw SQL still return
// bigint; callers Number() those.
function makeClient() {
  const adapter = driver();
  const base = new PrismaClient({
    ...(adapter && { adapter }),
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });
  return base.$extends(adapter ? {} : idleDisconnect(base)).$extends({
    result: {
      journalLine: {
        debitCents: { needs: { debitCents: true }, compute: (l) => Number(l.debitCents) },
        creditCents: { needs: { creditCents: true }, compute: (l) => Number(l.creditCents) },
        nativeDebitCents: {
          needs: { nativeDebitCents: true },
          compute: (l) => (l.nativeDebitCents === null ? null : Number(l.nativeDebitCents)),
        },
        nativeCreditCents: {
          needs: { nativeCreditCents: true },
          compute: (l) => (l.nativeCreditCents === null ? null : Number(l.nativeCreditCents)),
        },
      },
      transaction: {
        amountCents: { needs: { amountCents: true }, compute: (t) => Number(t.amountCents) },
      },
      statementReconciliation: {
        openingCents: { needs: { openingCents: true }, compute: (r) => Number(r.openingCents) },
        endingCents: { needs: { endingCents: true }, compute: (r) => Number(r.endingCents) },
      },
      statementLine: {
        amountCents: { needs: { amountCents: true }, compute: (l) => Number(l.amountCents) },
      },
      invoice: {
        subtotalCents: { needs: { subtotalCents: true }, compute: (i) => Number(i.subtotalCents) },
        taxCents: { needs: { taxCents: true }, compute: (i) => Number(i.taxCents) },
        totalCents: { needs: { totalCents: true }, compute: (i) => Number(i.totalCents) },
      },
      invoiceLine: {
        unitPriceCents: { needs: { unitPriceCents: true }, compute: (l) => Number(l.unitPriceCents) },
        amountCents: { needs: { amountCents: true }, compute: (l) => Number(l.amountCents) },
      },
      invoicePayment: {
        amountCents: { needs: { amountCents: true }, compute: (p) => Number(p.amountCents) },
        feeCents: { needs: { feeCents: true }, compute: (p) => Number(p.feeCents) },
      },
      bill: {
        totalCents: { needs: { totalCents: true }, compute: (b) => Number(b.totalCents) },
      },
      billLine: {
        amountCents: { needs: { amountCents: true }, compute: (l) => Number(l.amountCents) },
      },
      billPayment: {
        amountCents: { needs: { amountCents: true }, compute: (p) => Number(p.amountCents) },
      },
      receipt: {
        amountCents: { needs: { amountCents: true }, compute: (r) => (r.amountCents === null ? null : Number(r.amountCents)) },
      },
      item: {
        unitPriceCents: { needs: { unitPriceCents: true }, compute: (i) => Number(i.unitPriceCents) },
      },
      stockMovement: {
        quantityMilli: { needs: { quantityMilli: true }, compute: (m) => Number(m.quantityMilli) },
        costCents: { needs: { costCents: true }, compute: (m) => Number(m.costCents) },
      },
      budgetLine: {
        monthlyCents: { needs: { monthlyCents: true }, compute: (l) => Number(l.monthlyCents) },
      },
      loan: {
        amountCents: { needs: { amountCents: true }, compute: (l) => Number(l.amountCents) },
        paymentCents: {
          needs: { paymentCents: true },
          compute: (l) => (l.paymentCents === null ? null : Number(l.paymentCents)),
        },
        openingBalanceCents: {
          needs: { openingBalanceCents: true },
          compute: (l) => (l.openingBalanceCents === null ? null : Number(l.openingBalanceCents)),
        },
      },
      homeOffice: {
        carriedInCents: { needs: { carriedInCents: true }, compute: (h) => Number(h.carriedInCents) },
        incomeCents: { needs: { incomeCents: true }, compute: (h) => (h.incomeCents === null ? null : Number(h.incomeCents)) },
      },
      fixedAsset: {
        costCents: { needs: { costCents: true }, compute: (a) => Number(a.costCents) },
        salvageCents: { needs: { salvageCents: true }, compute: (a) => Number(a.salvageCents) },
        openingDepreciationCents: { needs: { openingDepreciationCents: true }, compute: (a) => Number(a.openingDepreciationCents) },
        proceedsCents: {
          needs: { proceedsCents: true },
          compute: (a) => (a.proceedsCents === null ? null : Number(a.proceedsCents)),
        },
      },
      recurringLine: {
        debitCents: { needs: { debitCents: true }, compute: (l) => Number(l.debitCents) },
        creditCents: { needs: { creditCents: true }, compute: (l) => Number(l.creditCents) },
      },
      loanPayment: {
        interestCents: { needs: { interestCents: true }, compute: (p) => Number(p.interestCents) },
      },
    },
  });
}

// Prisma's own engine connects by URL. Two cases go through node-postgres:
//  - Amplify's database, whose password is a token good for an hour, so each
//    new connection asks for the current one.
//  - DATABASE_DRIVER=pg, the same driver against an ordinary URL, so the test
//    suites run what Amplify runs (scripts/ciDbCheck.sh).
// Its pool lets go of an idle connection by itself, which Prisma's doesn't
// (idleDisconnect below).
function driver(): PrismaPg | null {
  const common = { max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 40_000 };
  if (!onAmplify()) {
    if (process.env.DATABASE_DRIVER !== "pg") return null;
    return new PrismaPg(new ThawingPool({ ...common, connectionString: process.env.APP_DATABASE_URL }), { disposeExternalPool: true });
  }
  const need = (name: string): string => {
    const v = process.env[name];
    if (!v) throw new Error(`${name} is not set, with AMPLIFY_BACKEND_BRANCH_ARN set. See docs/amplify.md.`);
    return v;
  };
  // Imported when first asked for: nobody else's copy of Frac needs it.
  let passwords: Promise<() => Promise<string>> | null = null;
  const password = async () => {
    passwords ??= import("@aws-amplifygen3/db-js").then(async (m) => (await m.createDatabaseConnector().pgConfig()).password);
    try {
      return await (await passwords)();
    } catch (e) {
      passwords = null;
      throw e;
    }
  };
  return new PrismaPg(
    new ThawingPool({
      ...common,
      host: need("AMPLIFY_DATABASE_HOST"),
      port: Number(need("AMPLIFY_DATABASE_PORT")),
      database: need("AMPLIFY_DATABASE_NAME"),
      user: "amplify_admin",
      password,
      ssl: { rejectUnauthorized: true },
    }),
    { disposeExternalPool: true }
  );
}

// A serverless Postgres (Aurora at minimum capacity 0 — docs/deploying.md)
// pauses after five minutes with no open connection, but Prisma's pool
// never lets an idle connection go: `max_idle_connection_lifetime` in the URL
// left them open for ten minutes and more (2026-10-08), which keeps the cluster
// awake and billing around the clock. So the client disconnects itself after
// IDLE_MS with nothing in flight, and the next query reconnects on its own,
// waiting out the cluster's resume (connect_timeout=40 in the URL).
//
// What keeps a disconnect from landing inside an open transaction is not the
// transactions' timeouts (an export's snapshot runs for minutes, deleting a
// company for a minute): lastActive is refreshed as each query finishes,
// inside a transaction as outside one, so a transaction would have to sit
// IDLE_MS between two of its own queries to be cut. Keep network calls and
// long waits out of transactions (WorkspaceDb.$tx below) and none does. A query
// that arrives while a disconnect is under way waits for it to finish first.
const IDLE_MS = 120_000;

function idleDisconnect(base: PrismaClient) {
  let inFlight = 0;
  let lastActive = Date.now();
  let disconnecting: Promise<void> | null = null;

  const timer = setInterval(() => {
    if (inFlight > 0 || disconnecting || Date.now() - lastActive < IDLE_MS) return;
    disconnecting = base
      .$disconnect()
      .catch(() => {})
      .finally(() => {
        disconnecting = null;
      });
    lastActive = Date.now(); // one disconnect per idle spell, not one per tick
  }, 30_000);
  timer.unref();

  return Prisma.defineExtension({
    query: {
      async $allOperations({ args, query }) {
        if (disconnecting) await disconnecting;
        inFlight++;
        try {
          return await query(args);
        } finally {
          inFlight--;
          lastActive = Date.now();
        }
      },
    },
  });
}

type SystemDb = ReturnType<typeof makeClient>;

const globalForPrisma = globalThis as unknown as { prisma?: SystemDb };

// The connection pool every client below shares. Not exported: nothing should
// reach a ledger table without the filter or the refusal around it.
const pool: SystemDb = globalForPrisma.prisma ?? makeClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = pool;

// The tables under RLS. A new ledger model goes here AND gets a policy in its
// migration; see the schema header.
const TENANT_TABLES = [
  "Account",
  "JournalEntry",
  "JournalLine",
  "Transaction",
  "WorkspaceSettings",
  "CategoryRule",
  "Document",
  "DocumentContent",
  "Receipt",
  "ActivityEvent",
  "ApiCategorization",
  "TransactionNote",
  "TransferRejection",
  "Label",
  "TransactionTag",
  "StatementReconciliation",
  "StatementLine",
  "Customer",
  "InvoiceSettings",
  "Invoice",
  "InvoiceLine",
  "InvoicePayment",
  "Bill",
  "BillLine",
  "BillPayment",
  "BillFile",
  "Item",
  "StockMovement",
  "BudgetLine",
  "TaxParty",
  "Loan",
  "LoanPayment",
  "FixedAsset",
  "MileageTrip",
  "RecurringEntry",
  "RecurringLine",
  "HomeOffice",
  "AiSuggestion",
  "AiUsage",
] as const;

// ── The code's own layer ────────────────────────────────────────────────────
//
// What a ledger row already links to needs no filter of its own: every foreign
// key between two ledger tables is (workspaceId, id), so an include or a
// relation filter can't leave the company of the row it starts from. Making a
// new link by relation could: `notes: { connect }` moves the row it names,
// whoever's it is. So links are made by id, which the foreign key checks, and
// a relation's `connect`, `connectOrCreate` and `set` are refused.

const LEDGER_MODELS = new Set<string>(TENANT_TABLES);

type AnyArgs = Record<string, unknown>;

/** Every model's relations, by field name: the model each leads to. */
const RELATIONS = new Map(
  Prisma.dmmf.datamodel.models.map((m) => [m.name, new Map(m.fields.filter((f) => f.kind === "object").map((f) => [f.name, f.type]))])
);

/** Per ledger table, the relations its own foreign keys are for (a transaction's `journalEntry`). */
const OWN_LINKS = new Map(
  Prisma.dmmf.datamodel.models
    .filter((m) => LEDGER_MODELS.has(m.name))
    .map((m) => [m.name, m.fields.filter((f) => f.relationFromFields?.length && f.name !== "workspace").map((f) => f.name)])
);

/** Raised when a query would touch another workspace's rows, or name none. */
export class WorkspaceScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceScopeError";
  }
}

/** The rows a write carries: `data` as one row, as many, or an upsert's `create`. */
function rowsOf(value: unknown): AnyArgs[] {
  return (Array.isArray(value) ? value : [value ?? {}]) as AnyArgs[];
}

const isObject = (v: unknown): v is AnyArgs => typeof v === "object" && v !== null && !Array.isArray(v);

/** Refuses a write that names another workspace, or links by relation, however deep in `row` it does. */
function checkWritten(model: string, row: AnyArgs, workspaceId: string): void {
  if (row.workspaceId !== undefined && row.workspaceId !== workspaceId) {
    throw new WorkspaceScopeError(`A write to ${model} names another workspace.`);
  }
  for (const [field, target] of RELATIONS.get(model) ?? []) {
    const nested = row[field];
    if (nested === undefined) continue;
    if (field === "workspace") throw new WorkspaceScopeError(`A write to ${model} sets its workspace: that is the client's to do.`);
    for (const one of rowsOf(nested)) {
      for (const [verb, value] of Object.entries(one)) {
        if (verb === "connect" || verb === "connectOrCreate" || verb === "set") {
          throw new WorkspaceScopeError(`A write to ${model} links ${field} by "${verb}": set the id instead, which the foreign key checks.`);
        }
        for (const part of rowsOf(value)) {
          if (!isObject(part)) continue;
          // `create: {…}` is a row; `createMany`, `update` and `upsert` wrap theirs.
          for (const inner of [part, part.data, part.create, part.update]) {
            for (const r of rowsOf(inner)) if (isObject(r)) checkWritten(target, r, workspaceId);
          }
        }
      }
    }
  }
}

/** The ledger relation a query on a global table reaches into, if any: those rows would come unfiltered. */
function ledgerReach(model: string, args: unknown): string | null {
  if (Array.isArray(args)) return args.map((a) => ledgerReach(model, a)).find(Boolean) ?? null;
  if (!isObject(args)) return null;
  const relations = RELATIONS.get(model);
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === false) continue;
    const target = relations?.get(key);
    if (target && LEDGER_MODELS.has(target)) return `${model}.${key}`;
    const found = ledgerReach(target ?? model, value);
    if (found) return found;
  }
  return null;
}

const CREATES = new Set(["create", "createMany", "createManyAndReturn"]);
const UPDATES = new Set(["update", "updateMany", "updateManyAndReturn"]);

/**
 * `args` held to one workspace: every read, change and delete gets
 * `workspaceId` in its `where`, and every new row gets it in its data. A row
 * or a change that names another workspace is refused, not rewritten.
 */
export function withinWorkspace(model: string, operation: string, args: unknown, workspaceId: string): AnyArgs {
  if (!LEDGER_MODELS.has(model)) {
    throw new WorkspaceScopeError(`${model} is not a ledger table: read it through systemDb, not a workspace's client.`);
  }
  // Postgres takes these from books_app too; a connection as the owner has them.
  if (model === "ActivityEvent" && !CREATES.has(operation) && /^(update|upsert|delete)/.test(operation)) {
    throw new WorkspaceScopeError("permission denied: the activity log is only ever added to.");
  }
  const out: AnyArgs = { ...((args ?? {}) as AnyArgs) };
  const own = (row: AnyArgs): AnyArgs => {
    checkWritten(model, row, workspaceId);
    return row;
  };
  // A row written with a relation (`journalEntry: { create }`) rather than an
  // id takes no plain workspaceId from Prisma, only the relation's form of it.
  const stamp = (row: AnyArgs): AnyArgs => {
    if (!OWN_LINKS.get(model)?.some((link) => row[link] !== undefined)) return { ...own(row), workspaceId };
    const { workspaceId: _same, ...rest } = own(row);
    return { ...rest, workspace: { connect: { id: workspaceId } } };
  };

  if (CREATES.has(operation)) {
    out.data = Array.isArray(out.data) ? out.data.map(stamp) : stamp((out.data ?? {}) as AnyArgs);
    return out;
  }
  if (UPDATES.has(operation)) rowsOf(out.data).forEach(own);
  if (operation === "upsert") {
    out.create = stamp((out.create ?? {}) as AnyArgs);
    own((out.update ?? {}) as AnyArgs);
  }
  // AND, beside whatever the caller asked: a `where` naming another
  // workspace then finds nothing, as it does under the policies.
  const where = (out.where ?? {}) as AnyArgs;
  // An upsert whose key already is this workspace's keeps it as it is: Prisma
  // sends one as INSERT … ON CONFLICT, which two at once can't trip over, only
  // while the `where` holds the key and nothing else.
  if (operation === "upsert" && [where, ...Object.values(where)].some((k) => isObject(k) && k.workspaceId === workspaceId)) return out;
  const and = where.AND === undefined ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
  out.where = { ...where, AND: [...and, { workspaceId }] };
  return out;
}

/** Whether a call outside any scope says itself which workspace's rows it means. */
function namesWorkspace(operation: string, args: unknown): boolean {
  const a = (args ?? {}) as AnyArgs;
  const named = (row: AnyArgs) => typeof row.workspaceId === "string" && row.workspaceId !== "";
  if (CREATES.has(operation)) return rowsOf(a.data).every(named);
  if (operation === "upsert" && !named((a.create ?? {}) as AnyArgs)) return false;
  return named((a.where ?? {}) as AnyArgs);
}

export const systemDb: SystemDb = pool.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        if (LEDGER_MODELS.has(model) && !namesWorkspace(operation, args)) {
          throw new WorkspaceScopeError(`${model}.${operation} names no workspace: use workspaceDb().`);
        }
        const reach = LEDGER_MODELS.has(model) ? null : ledgerReach(model, args);
        if (reach) throw new WorkspaceScopeError(`${model}.${operation} reaches into ${reach}: read it through workspaceDb().`);
        return query(args);
      },
    },
  },
}) as unknown as SystemDb;

// Global tables that carry a workspaceId anyway — who belongs where, and the
// keys into it — read through systemDb by design. Any other table with a
// workspaceId column is a ledger table someone forgot to list above (R-M11).
const GLOBAL_TABLES_WITH_WORKSPACE = ["Membership", "Invitation", "ApiToken", "OAuthCode", "InvoiceLink"] as const;

/**
 * The client inside an interactive transaction: the extended client minus
 * what a transaction can't do. Use this, not Prisma.TransactionClient, for a
 * `tx` parameter — the base type doesn't know the cents columns are numbers.
 */
export type TxClient = Omit<SystemDb, "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends">;

/**
 * What ledger code gets: the ledger models and raw SQL, nothing global. Both a
 * `WorkspaceDb` and the `tx` inside `$tx` satisfy it, so helpers like
 * createJournalEntry take either.
 *
 * Structurally, `systemDb` satisfies this too — nothing stops
 * `createJournalEntry(x, systemDb)` compiling, and it is refused at runtime
 * for naming no workspace. Pass a WorkspaceDb or a `tx` (L13).
 */
export type TenantDb = Pick<
  TxClient,
  | "account"
  | "journalEntry"
  | "journalLine"
  | "transaction"
  | "workspaceSettings"
  | "categoryRule"
  | "document"
  | "documentContent"
  | "receipt"
  | "activityEvent"
  | "apiCategorization"
  | "transactionNote"
  | "transferRejection"
  | "label"
  | "transactionTag"
  | "statementReconciliation"
  | "statementLine"
  | "customer"
  | "invoiceSettings"
  | "invoice"
  | "invoiceLine"
  | "invoicePayment"
  | "bill"
  | "billLine"
  | "billPayment"
  | "billFile"
  | "item"
  | "stockMovement"
  | "budgetLine"
  | "taxParty"
  | "loan"
  | "loanPayment"
  | "fixedAsset"
  | "mileageTrip"
  | "recurringEntry"
  | "recurringLine"
  | "homeOffice"
  | "aiSuggestion"
  | "aiUsage"
  | "$queryRaw"
  | "$executeRaw"
>;

export type WorkspaceDb = TenantDb & {
  readonly workspaceId: string;
  /**
   * An interactive transaction scoped to this workspace. Use it wherever you
   * would have used `prisma.$transaction(async (tx) => ...)` — the type has
   * no `$transaction`, because a per-operation transaction nested inside one
   * would run on a different connection and escape it. Inside `fn`, use `tx`
   * for every read and write: a call on the outer `db` opens a second pooled
   * connection, sees none of the transaction's writes, and can deadlock
   * against it. The transaction holds its connection for as long as `fn`
   * runs, so keep network calls out of it.
   *
   * It waits up to TX_MAX_WAIT_MS for a connection unless `maxWait` says
   * otherwise.
   */
  $tx<T>(
    fn: (tx: TenantDb) => Promise<T>,
    options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel }
  ): Promise<T>;
};

/**
 * Scopes the current transaction to a workspace. `workspaceDb` is the way in for
 * almost everything; call this directly only inside a `systemDb.$transaction`
 * that must write global and ledger rows atomically (creating a workspace).
 */
export function scopeTo(client: { $executeRaw: TxClient["$executeRaw"] }, workspaceId: string) {
  // is_local = true: the setting dies with the transaction.
  return client.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
}

/**
 * Runs a report's reads on one snapshot of the books, so a sync committing
 * between them can't make the parts disagree — cash flow's opening cash is
 * its closing cash less the period's flow, two reads (A4-30). Read-only, so
 * REPEATABLE READ never has to retry. Inside a $tx already, runs on it.
 */
export function onOneSnapshot<T>(db: TenantDb, fn: (tx: TenantDb) => Promise<T>, timeout = 30_000): Promise<T> {
  return "$tx" in db
    ? (db as WorkspaceDb).$tx(fn, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout })
    : fn(db);
}

// How long a `$tx` waits for a pooled connection. Prisma's own default is two
// seconds, while a plain read waits out the URL's pool_timeout (45 s): with
// the pool busy, an edit or a report failed where a page beside it merely
// queued. Ten seconds is what the writers that set it by hand already chose.
const TX_MAX_WAIT_MS = 10_000;

// How many scoped operations one WorkspaceDb runs at a time. Each one outside
// `$tx` is its own transaction on its own pooled connection, so a page that
// starts seventeen reads in a Promise.all asked for seventeen connections of a
// pool of ten (docs/database.md), and every other company's requests queued
// behind it. A request gets one WorkspaceDb (requireWorkspace is memoized, a
// token's context is built once), so this is a cap per request: the rest of
// its reads wait here, in order, not in the pool.
const SCOPED_AT_ONCE = 4;

// Set while a `$tx` callback runs, to the WorkspaceDb that opened it. The
// transaction holds one of its WorkspaceDb's places for as long as it runs;
// a call on the outer `db` from inside the callback (which the doc comment on
// `$tx` forbids, and helpers still do by mistake) must not wait for a place of
// its own, or enough of them at once would each hold a place and wait for one.
const insideTx = new AsyncLocalStorage<object>();

export function workspaceDb(workspaceId: string): WorkspaceDb {
  if (!workspaceId) throw new Error("workspaceDb: workspaceId is required");

  const inTurn = atOnce(SCOPED_AT_ONCE);
  const self = {};
  const queued = <T>(job: () => Promise<T>): Promise<T> => (insideTx.getStore() === self ? job() : inTurn(job));

  // The client a `$tx` runs on: the workspace filter, and nothing else.
  const filtered = pool.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          return query(withinWorkspace(model, operation, args, workspaceId) as typeof args);
        },
      },
    },
  });

  const scoped = pool.$extends({
    query: {
      // Top-level $allOperations covers raw queries as well as model calls.
      // Raw SQL carries its own filter, on the setting scopeTo makes.
      async $allOperations({ model, operation, args, query }) {
        const held = model ? (withinWorkspace(model, operation, args, workspaceId) as typeof args) : args;
        await assertRlsInForce();
        return queued(async () => {
          const [, result] = await pool.$transaction([
            scopeTo(pool, workspaceId),
            query(held),
          ]);
          return result;
        });
      },
    },
    client: {
      workspaceId,
      async $tx<T>(
        fn: (tx: TenantDb) => Promise<T>,
        options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel }
      ): Promise<T> {
        await assertRlsInForce();
        // Not `scoped`'s own transaction client, so the hook above does not
        // wrap each statement a second time: queries on `tx` take no place,
        // the transaction as a whole takes one.
        return queued(() =>
          filtered.$transaction(
            async (tx) => {
              await scopeTo(tx, workspaceId);
              return insideTx.run(self, () => fn(tx as unknown as TenantDb));
            },
            { maxWait: TX_MAX_WAIT_MS, ...options }
          )
        );
      },
    },
  });

  return scoped as unknown as WorkspaceDb;
}

// ── The guard that makes the policies mean something ────────────────────────
//
// Postgres exempts superusers, BYPASSRLS roles, and the table owner (the
// policies are ENABLEd, not FORCEd, so that migrations and pg_dump keep working
// as the owner). Connected as any of those, every policy is silently a no-op and
// each workspace sees every other's books. So before the first scoped query, the
// app checks who it is connected as and refuses to serve ledger data if RLS
// would not apply.
//
// ROW_LEVEL_SECURITY=off is for a Postgres that gives the app one login, which
// the policies don't bind: the code's layer then stands alone. Said out loud
// in the environment, so a lost runtime role is still caught everywhere else.

let rlsCheck: Promise<void> | null = null;

export function assertRlsInForce(): Promise<void> {
  if (onAmplify() || process.env.ROW_LEVEL_SECURITY === "off") return Promise.resolve();
  // A failed check is not cached, so a transient DB error does not poison the
  // process; a real misconfiguration fails every query until it is fixed.
  return (rlsCheck ??= rlsProblems(systemDb)
    .then(({ role, problems }) => {
      if (problems.length) {
        throw new Error(
          `Row-level security would not isolate workspaces for database role "${role}": ` +
            `${problems.join("; ")}. APP_DATABASE_URL must be the runtime role (books_app), ` +
            `not the owner — docs/workspaces.md.`
        );
      }
    })
    .catch((e) => {
      rlsCheck = null;
      throw e;
    }));
}

/**
 * Why RLS would not apply to `client`'s role — empty `problems` when it would.
 * `unlisted`: tables with a workspaceId that this code names nowhere, isolated or not.
 */
export async function rlsProblems(
  client: { $queryRaw: TxClient["$queryRaw"] }
): Promise<{ role: string; problems: string[]; unlisted: string[] }> {
  const rows = await client.$queryRaw<
    Array<{
      role: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      relname: string;
      relrowsecurity: boolean;
      owns: boolean;
    }>
  >`
    SELECT r.rolname AS role, r.rolsuper, r.rolbypassrls,
           c.relname, c.relrowsecurity,
           pg_has_role(current_user, c.relowner, 'USAGE') AS owns
    FROM pg_roles r
    CROSS JOIN pg_class c
    WHERE r.rolname = current_user
      AND c.relnamespace = current_schema()::regnamespace
      AND c.relname IN (${Prisma.join([...TENANT_TABLES])})
  `;

  const problems: string[] = [];
  const role = rows[0]?.role ?? "(unknown)";
  if (rows[0]?.rolsuper) problems.push("it is a superuser");
  if (rows[0]?.rolbypassrls) problems.push("it has BYPASSRLS");
  const owned = rows.filter((r) => r.owns).map((r) => r.relname);
  if (owned.length) problems.push(`it owns (or is a member of the owner of) ${owned.join(", ")}`);
  const unprotected = rows.filter((r) => !r.relrowsecurity).map((r) => r.relname);
  if (unprotected.length) problems.push(`RLS is not enabled on ${unprotected.join(", ")}`);
  const missing = TENANT_TABLES.filter((t) => !rows.some((r) => r.relname === t));
  if (missing.length) problems.push(`tables not found: ${missing.join(", ")} (migrations not applied?)`);

  // From the catalog, for every table with a workspaceId column but the global
  // ones. A listed table is held to more than "RLS is on": a second policy on
  // it that lets every row through (policies are OR-ed) would leave the switch
  // on and the books open, so each policy's text must be the workspace rule.
  //
  // A table missing from both lists has no policy anyone checked for (R-M11).
  // One that does have the policy is the next release's: its migration runs
  // before its code does, and for good if that code is rolled back. Refusing it
  // here took every company's books down the next time this release restarted.
  // So what counts is the isolation itself, read from the catalog: RLS on, and
  // every policy held to the current workspace. verify:rls still fails on a
  // table nobody listed (`unlisted`), which is where forgetting is caught.
  const withWorkspace = await client.$queryRaw<Array<{ relname: string; relrowsecurity: boolean; isolated: boolean }>>`
    SELECT c.relname,
           c.relrowsecurity,
           c.relrowsecurity
             AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)
             AND NOT EXISTS (
               SELECT 1 FROM pg_policy p
               WHERE p.polrelid = c.oid
                 AND (regexp_replace(COALESCE(pg_get_expr(p.polqual, p.polrelid), ''), '[()" ]|public\.', '', 'g') <> 'workspaceId=current_workspace_id'
                   OR regexp_replace(COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), ''), '[()" ]|public\.', '', 'g') NOT IN ('', 'workspaceId=current_workspace_id'))
             ) AS isolated
    FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspaceId' AND NOT a.attisdropped
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relkind IN ('r', 'p')
      AND c.relname NOT IN (${Prisma.join([...GLOBAL_TABLES_WITH_WORKSPACE])})
    ORDER BY c.relname
  `;
  const listed = new Set<string>(TENANT_TABLES);
  // With RLS off the table is already named above.
  const loose = withWorkspace.filter((r) => listed.has(r.relname) && r.relrowsecurity && !r.isolated).map((r) => r.relname);
  if (loose.length) {
    problems.push(`${loose.join(", ")} ha${loose.length === 1 ? "s" : "ve"} no policy, or one that is not "workspaceId" = current_workspace_id()`);
  }
  const found = withWorkspace.filter((r) => !listed.has(r.relname));
  const unlisted = found.filter((r) => !r.isolated);
  if (unlisted.length) {
    problems.push(
      `${unlisted.map((r) => r.relname).join(", ")} ha${unlisted.length === 1 ? "s" : "ve"} a workspaceId column but ` +
        `${unlisted.length === 1 ? "is" : "are"} in neither TENANT_TABLES nor GLOBAL_TABLES_WITH_WORKSPACE in lib/db.ts`
    );
  }
  return { role, problems, unlisted: found.map((r) => r.relname) };
}
