import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ApiTokenContext } from "@/lib/apiTokens";
import type { TenantDb } from "@/lib/db";
import { UNCATEGORIZED_CODES } from "@/lib/accounts";
import { bankLineIds } from "@/lib/transactions";
import { plainMoney } from "@/lib/currency";
import { shownFilename } from "@/lib/documents";
import { moneyWentOut } from "@/lib/feedSigns";
import { isLocked } from "@/lib/lock";
import { FAR_PAST, parseInputDate, resolvePeriod, toInputDate, type Period, type PresetId } from "@/lib/period";
import { Refused } from "@/lib/result";
import { mayCloseBooks } from "@/lib/roles";
import { sourceLabel } from "@/lib/types";
import { whyCategorized } from "@/lib/categorize/why";
import type { Knowledge } from "@/lib/categorize";
import { describeArgs, recordActivity, type Actor } from "@/lib/activity";
import { BRAND } from "@/lib/brand";
import { LABEL_WORDS, type LabelKind } from "@/lib/labelKinds";
import { UNSTORABLE_MESSAGE, unstorableAt } from "@/lib/api/input";
import { slidingWindow } from "@/lib/slidingWindow";

// What every MCP tool is built from: who is calling, how a tool is declared,
// and how the ledger's rows are put into words an assistant reads. The tools
// themselves are in readTools.ts and writeTools.ts; none of them holds a
// bookkeeping rule — those stay in lib/, behind the same functions the pages'
// server actions call. See docs/mcp.md.

export type McpContext = Pick<ApiTokenContext, "userId" | "email" | "workspace" | "role" | "access" | "db"> &
  Partial<Pick<ApiTokenContext, "userName" | "tokenName" | "tokenId">> & {
  /** Called after a tool changed the books; the route revalidates the pages. */
  onWrite?: () => void;
  /** This app's public origin, for links handed to a person (appOrigin). */
  origin?: string;
};

// ── Declaring a tool ─────────────────────────────────────────────────────────

/**
 * read  — every token.
 * write — changes the books: WRITE tokens only. A READ token is never shown
 *         these, so an assistant can't even ask.
 * close — write, and only while the token's member may close the books
 *         (lib/roles.ts), like the same buttons in the app.
 */
type Kind = "read" | "write" | "close";

type ToolDef<S extends z.ZodRawShape> = {
  title: string;
  description: string;
  /** The arguments: a shape, or a ZodObject when the published schema needs more than a shape says (strict). */
  input: S | z.ZodObject<S>;
  kind: Kind;
  /**
   * What ChatGPT shows beside the call while it runs, then once it has
   * (docs/chatgpt-plugin.md). 64 characters at most, each. Required, so a
   * new tool can't ship with a bare title there; other clients ignore it.
   */
  status: readonly [running: string, done: string];
  /**
   * A write that removes, overwrites or re-books something already there; a
   * client may confirm first. Only a write that purely adds may leave it off.
   */
  destructive?: boolean;
  /** Repeating the call with the same arguments changes nothing further. */
  idempotent?: boolean;
  /**
   * false: a write no one would look for in Activity — a bank sync (the app's
   * Sync button records none either), an upload link — or one that records
   * itself, as the notes tools do. Pages still refresh.
   */
  logged?: false;
  /** Reaches past the books, to the banks' APIs. */
  openWorld?: boolean;
  /**
   * The shape of what the tool returns. With it, the object is also sent as
   * `structuredContent`, validated against the shape — what ChatGPT's
   * profile lookup needs (get_profile). Most tools leave it off: JSON text.
   */
  output?: z.ZodRawShape;
  /** More tool metadata for a client that reads it — ChatGPT's profile marker. */
  meta?: Record<string, unknown>;
};

/** The person whose token this is, through their assistant: who a change or a note is by. */
export function assistantActor(ctx: McpContext): Actor {
  return { userId: ctx.userId, who: ctx.userName?.trim() || ctx.email, via: "assistant", client: ctx.tokenName ?? null };
}

// Per token, in this one process, as the REST API's limit is (lib/api/http.ts).
// Counted per tool call rather than per request: a JSON-RPC batch is one
// request holding several calls. More than an assistant working through a
// month of transactions makes, and short of what would keep the database from
// everyone else. The in-app chat has no token and is bounded by its own
// lookups (lib/ai/chat.ts).
export const TOOL_CALLS_PER_MINUTE = 120;
/** Exported for verify:mcp, which makes more calls than this with one token and clears its count as it goes. */
export const toolCalls = slidingWindow(TOOL_CALLS_PER_MINUTE, 60_000);

const refusal = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

export type Registrar = <S extends z.ZodRawShape>(
  name: string,
  def: ToolDef<S>,
  run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>
) => void;

/**
 * Registers tools on `server` for this caller. A tool returns a plain object
 * (sent as JSON) or throws Refused with a sentence the assistant can act on —
 * the same refusals the app shows as toasts. Anything else thrown is a bug:
 * logged, and reported without its internals.
 */
export function registrar(server: McpServer, ctx: McpContext): Registrar {
  return <S extends z.ZodRawShape>(name: string, def: ToolDef<S>, run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>) => {
    if (def.kind !== "read" && ctx.access !== "WRITE") return;
    if (def.kind === "close" && !mayCloseBooks(ctx.role)) return;
    const [running, done] = def.status;
    server.registerTool(
      name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input,
        ...(def.output ? { outputSchema: def.output } : {}),
        // All four, as explicit booleans: ChatGPT's review reads them as the
        // tool's contract (docs/chatgpt-plugin.md), and a client confirms
        // a write with the person before running it. Claude's directory reads
        // the title here, not the top-level one.
        annotations: {
          title: def.title,
          readOnlyHint: def.kind === "read",
          destructiveHint: def.kind !== "read" && !!def.destructive,
          idempotentHint: def.kind === "read" || !!def.idempotent,
          openWorldHint: !!def.openWorld,
        },
        // What ChatGPT reads beyond the MCP spec; other clients ignore _meta.
        _meta: {
          // The tool's auth policy: this connection's token, at the access the
          // tool needs (lib/oauth.ts's scopes). OpenAI's reference puts it on
          // the tool itself and reads this _meta key as its mirror; this SDK
          // has no field for the former, so only the mirror is sent. The
          // server still checks every call itself, above.
          securitySchemes: [{ type: "oauth2", scopes: [def.kind === "read" ? "read" : "write"] }],
          // The status line beside the call while it runs, and once it has.
          "openai/toolInvocation/invoking": running,
          "openai/toolInvocation/invoked": done,
          ...def.meta,
        },
      },
      // The SDK has validated `args` against `def.input` by the time this runs.
      (async (args: unknown) => {
        if (ctx.tokenId && !toolCalls.take(ctx.tokenId)) {
          return refusal(`That's more than ${TOOL_CALLS_PER_MINUTE} tool calls in a minute on this connection. Wait a minute and carry on.`);
        }
        // The same text the REST API refuses, in its words: Postgres would
        // fail on it mid-write, and the assistant would hear only "unexpected error".
        const bad = unstorableAt(args);
        if (bad) return refusal(`${bad.join(".")}: ${UNSTORABLE_MESSAGE}`);
        const changed = () => {
          try {
            ctx.onWrite?.();
          } catch (e) {
            console.error(`[mcp] ${name}: revalidating after the write:`, e);
          }
        };
        let out: unknown;
        try {
          out = await run(args as z.infer<z.ZodObject<S>>);
        } catch (e) {
          const partly = e instanceof PartlyDone ? e : null;
          const why = partly ? partly.why : e;
          if (!(why instanceof Refused)) console.error(`[mcp] ${name}:`, why);
          const said = why instanceof Refused ? why.message : `${BRAND.name} hit an unexpected error running that.`;
          if (!partly) return refusal(said);
          // Some of it is in the books: Activity says which part, the pages
          // show it, and the assistant is told what stands before what didn't.
          if (def.logged !== false) await recordActivity(ctx.db, assistantActor(ctx), def.title, `${partly.done} Then it stopped: ${said}`);
          changed();
          return refusal(`${partly.done} Then it stopped: ${said}`);
        }
        // Outside the try: the write has committed, and a failure to refresh
        // the pages must not tell the assistant it didn't — it would retry and
        // book the thing twice. The activity log records it as that person's,
        // through this assistant (S87); recordActivity never throws.
        if (def.kind !== "read" && def.logged !== false && !isUnchanged(out)) {
          await recordActivity(
            ctx.db,
            assistantActor(ctx),
            def.title,
            describeArgs(args)
          );
        }
        if (def.kind !== "read") changed();
        if (out instanceof ToolContent) return { content: out.content };
        const content = [{ type: "text" as const, text: JSON.stringify(out) }];
        // With an output schema the SDK requires structuredContent and checks
        // it; the text is the same JSON, for a client that reads only that.
        return def.output ? { structuredContent: out as Record<string, unknown>, content } : { content };
      }) as never
    );
  };
}

const UNCHANGED = Symbol("unchanged");

/**
 * A write's result when it changed nothing — the account it was already on, a
 * repeat of an add — so Activity doesn't list it. A symbol key: JSON leaves it out.
 */
export function unchanged<T extends object>(out: T): T {
  return Object.assign(out, { [UNCHANGED]: true });
}
export const isUnchanged = (out: unknown): boolean => typeof out === "object" && out !== null && UNCHANGED in out;

/**
 * A tool result that is not JSON — a file an assistant should see as a file
 * (get_document). Returned as-is instead of being stringified.
 */
export class ToolContent {
  constructor(
    readonly content: Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
      | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }
    >
  ) {}
}

/**
 * Thrown by a write made of several steps, each committed by itself, when one
 * after the first was refused or failed: `done` is a sentence saying what is
 * already in the books, `why` what stopped the rest. Without it the assistant
 * heard only the refusal, and Activity and the open pages nothing, of a change
 * that had been made.
 */
export class PartlyDone extends Error {
  constructor(
    readonly done: string,
    readonly why: unknown
  ) {
    super(done);
  }
}

/** Turns a lib/ result into the tool's: the value, or a thrown Refused. */
export function unwrap<T extends { ok: true }>(r: T | { ok: false; error: string }): T {
  if (!r.ok) throw new Refused(r.error);
  return r;
}

// ── Money and dates, at the edge ─────────────────────────────────────────────
//
// The ledger is integer cents; an assistant reads and writes US dollars
// ("1234.56"), because a model handed 123456 will sooner or later say
// $123,456. Conversion happens here and nowhere else.

export const usd = (cents: number): number => cents / 100;

// Dollars() and Day() build a new schema per use. The SDK writes a schema
// object met twice in one tool's input as a JSON Schema `$ref` with no
// `type` (`to` pointing at `from`), and Claude's directory refuses an untyped
// parameter. scripts/packagePlugin.ts fails CI on any `$ref`.

/** Dollars in: a positive number with at most two decimals. lib/money.ts → toCents converts. */
export const Dollars = () =>
  z
    .number()
    .positive()
    .max(1e10)
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, "Use at most two decimal places.");

export const Day = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");

/** An account by its code, for a tool that takes more than one (lib/accountEdits.ts → AccountCode, built per use). */
export const Code = () => z.string().regex(/^\d{4}$/, "A code is four digits, like 5400.");

/** "YYYY-MM-DD" → Date, refusing impossible days rather than rolling them over. */
export function parseDay(value: string): Date {
  const d = parseInputDate(value);
  if (!d) throw new Refused(`${value} is not a real date. Use YYYY-MM-DD.`);
  return d;
}

/**
 * A stored ledger date as its calendar day. UTC, like every formatter in
 * lib/period.ts: dates are stored at UTC midnight or as the bank's timestamp.
 */
// The tools' date format is the date input's (lib/period.ts).
export const day = (d: Date): string => toInputDate(d);

export const PeriodInput = {
  period: z
    .enum(["month", "lastMonth", "qtd", "ytd", "all"])
    .optional()
    .describe(
      "Preset range: month (this month to date), lastMonth, qtd (fiscal quarter to date), ytd (fiscal year to date), all. Ignored when from/to are given."
    ),
  from: Day().optional().describe("First day, YYYY-MM-DD. Defaults to the beginning when only `to` is given."),
  to: Day().optional().describe("Last day, YYYY-MM-DD, inclusive. Defaults to today when only `from` is given."),
};

/**
 * The range a tool was asked for, or `fallback` when it named none. `now` is
 * the company's wall clock (lib/companyClock.ts → companyNow), so "this
 * month" and "today" are the company's (R-M17).
 */
export function periodOf(
  args: { period?: string; from?: string; to?: string },
  fallback: PresetId,
  now = new Date(),
  /** The month the fiscal year starts in (lib/settings.ts → fiscalStartMonth), for qtd and ytd. */
  fiscalStart = 1
): Period {
  if (!args.from && !args.to) return resolvePeriod(undefined, undefined, args.period, fallback, now, fiscalStart);
  const from = args.from ? parseDay(args.from) : FAR_PAST;
  const to = args.to ? parseDay(args.to) : now;
  if (from.getTime() > to.getTime()) throw new Refused("`from` is after `to`.");
  return resolvePeriod(toInputDate(from), toInputDate(to), undefined, fallback, now, fiscalStart);
}

export const periodOut = (p: { from: Date; to: Date }) => ({ from: toInputDate(p.from), to: toInputDate(p.to) });

// ── Accounts are named by code ───────────────────────────────────────────────
//
// "5000", not a database id: the code is what is printed on every report and
// what a person would say.

export async function accountsByCode(db: TenantDb, codes: string[]) {
  const unique = [...new Set(codes)];
  const found = await db.account.findMany({
    where: { code: { in: unique } },
    select: { id: true, code: true, name: true, type: true, isArchived: true },
  });
  const byCode = new Map(found.map((a) => [a.code, a]));
  const missing = unique.filter((c) => !byCode.has(c));
  if (missing.length) {
    throw new Refused(`No account with code ${missing.join(", ")}. list_accounts shows the chart of accounts.`);
  }
  return (code: string) => byCode.get(code)!;
}

export async function accountByCode(db: TenantDb, code: string) {
  return (await accountsByCode(db, [code]))(code);
}

// ── Classes, locations and tags are named by name ────────────────────────────
//
// Unique per kind whatever the capitals (lib/labels.ts), and what is on screen.

export async function labelsByName(db: TenantDb, kind: LabelKind, names: string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const all = new Map((await db.label.findMany({ where: { kind }, select: { id: true, name: true } })).map((l) => [l.name.toLowerCase(), l.id]));
  return [...new Set(names)].map((name) => {
    const id = all.get(name.replace(/\s+/g, " ").trim().toLowerCase());
    if (!id) throw new Refused(`No ${LABEL_WORDS[kind].one} called ${name}. list_labels shows them.`);
    return id;
  });
}

export async function labelByName(db: TenantDb, kind: LabelKind, name: string): Promise<string> {
  return (await labelsByName(db, kind, [name]))[0];
}

/** A class, location or tag by name. */
export const LabelName = () => z.string().trim().min(1).max(60);

// ── Entries and transactions, in words ───────────────────────────────────────

export const LINE_SELECT = {
  id: true,
  debitCents: true,
  creditCents: true,
  memo: true,
  nativeCurrency: true,
  nativeDebitCents: true,
  nativeCreditCents: true,
  account: { select: { id: true, code: true, name: true, type: true } },
} as const;

// Debits first, the way a journal is written.
export const LINE_ORDER = [{ debitCents: "desc" as const }, { creditCents: "asc" as const }];

type Line = {
  id: string;
  debitCents: number;
  creditCents: number;
  memo: string | null;
  nativeCurrency: string | null;
  nativeDebitCents: number | null;
  nativeCreditCents: number | null;
  account: { id: string; code: string; name: string; type: string };
};

export function lineOut(l: Line) {
  const native = l.nativeCurrency ? (l.nativeDebitCents || l.nativeCreditCents || 0) : 0;
  return {
    line_id: l.id,
    account_code: l.account.code,
    account_name: l.account.name,
    ...(l.debitCents > 0 ? { debit: usd(l.debitCents) } : { credit: usd(l.creditCents) }),
    ...(l.memo ? { memo: l.memo } : {}),
    // The amount that actually moved, for a foreign-currency (Wise) line.
    ...(l.nativeCurrency && native ? { native: `${plainMoney(native, l.nativeCurrency)} ${l.nativeCurrency}` } : {}),
  };
}

export const TRANSACTION_SELECT = {
  id: true,
  date: true,
  description: true,
  amountCents: true,
  source: true,
  isPending: true,
  transferPairId: true,
  class: { select: { name: true } },
  location: { select: { name: true } },
  tags: { select: { label: { select: { name: true } } } },
  // Names only; get_document fetches a file.
  documents: { select: { id: true, filename: true, contentType: true }, orderBy: { createdAt: "asc" as const } },
  // How many, never their text: that is list_transaction_notes's, which the
  // app's own AI chat is not given (lib/ai/chat.ts → CHAT_TOOLS).
  _count: { select: { notes: true } },
  journalEntry: {
    select: {
      id: true,
      reversedBy: { select: { id: true } },
      lines: { select: LINE_SELECT, orderBy: LINE_ORDER },
    },
  },
} as const;

type Txn = {
  id: string;
  date: Date;
  description: string;
  amountCents: number;
  source: string;
  isPending: boolean;
  transferPairId: string | null;
  class: { name: string } | null;
  location: { name: string } | null;
  tags: Array<{ label: { name: string } }>;
  journalEntry: { id: string; reversedBy: { id: string } | null; lines: Line[] } | null;
  documents: Array<{ id: string; filename: string; contentType: string }>;
  _count: { notes: number };
};

export function transactionOut(t: Txn, lockedThrough: Date | null, knowledge?: Knowledge, bankCategoryCode?: string) {
  const lines = t.journalEntry?.lines ?? [];
  const banks = bankLineIds(t);
  // Only when something can still be done about it — the same rule as
  // needsReview: not reversed, not in the closed period (S68).
  const uncategorized =
    !t.journalEntry?.reversedBy &&
    !isLocked(t.date, lockedThrough) &&
    lines.some((l) => !banks.has(l.id) && UNCATEGORIZED_CODES.has(l.account.code));
  return {
    id: t.id,
    date: day(t.date),
    description: t.description,
    // In words, with the amount unsigned: the card feed is signed the other
    // way round (lib/feedBooking.ts, sign convention).
    direction: moneyWentOut(t.source, t.amountCents) ? "out" : "in",
    amount: usd(Math.abs(t.amountCents)),
    source: sourceLabel(t.source),
    // Flags appear only when true, to keep a long list short.
    ...(uncategorized ? { uncategorized: true } : {}),
    ...(t.transferPairId ? { matched_transfer: true } : {}),
    ...(t.isPending ? { pending: true } : {}),
    ...(t.journalEntry?.reversedBy ? { reversed: true } : {}),
    ...(isLocked(t.date, lockedThrough) ? { closed_period: true } : {}),
    ...(t.class ? { class: t.class.name } : {}),
    ...(t.location ? { location: t.location.name } : {}),
    ...(t.tags.length ? { tags: t.tags.map((x) => x.label.name).sort() } : {}),
    ...(t.documents.length ? { documents: t.documents.map((d) => ({ document_id: d.id, filename: shownFilename(d) })) } : {}),
    ...(t._count.notes ? { note_count: t._count.notes } : {}),
    // Why its category is what it is (S27): a rule, the vendor table, a
    // founder's name, the bank's own word, or a person's pick.
    ...(knowledge && !uncategorized ? { why: whyCategorized(t, knowledge, bankCategoryCode) } : {}),
    entry_id: t.journalEntry?.id ?? null,
    lines: lines.map((l) => ({ ...lineOut(l), role: banks.has(l.id) ? "bank" : "category" })),
  };
}
