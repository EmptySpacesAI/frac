import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { atOnce } from "@/lib/atOnce";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import type { McpContext } from "@/lib/mcp/shared";
import { buildMcpServer } from "@/lib/mcp/server";
import { toInputDate } from "@/lib/period";
import { Refused } from "@/lib/result";
import { DECLINED, TOO_LONG, aiClient, aiFailure, effortFor, fallbackFor, mayHaveCost } from "./client";
import { sourcesOf, type Source } from "./chatSources";
import { aiConfig, aiStillOn } from "./config";
import { mostTokens, reserveCall, settleCall, tokensUsed } from "./usage";

// The chat about the books (app/(app)/ask). The model is given the read-only
// half of the MCP server's tools (lib/mcp/readTools.ts) over this company's own
// database client, so a figure it quotes is the one the page shows, and no
// question can reach another company's books or change this one's.
//
// What a tool returns is full of words strangers wrote: a bank line, a memo, a
// payee's name. They reach the model inside tool results, marked as data
// (lib/mcp/server.ts → instructions), and never in its instructions. If one
// talks it round anyway, the most it can do is look up more of the same books
// and answer badly: there is no tool here that writes, sends or fetches.

/** What the chat may look up. Named one by one, so a tool added to the server isn't added here by accident. */
export const CHAT_TOOLS = [
  "get_company_overview",
  "list_accounts",
  "list_transactions",
  "list_journal_entries",
  "get_account_ledger",
  "get_profit_and_loss",
  "get_balance_sheet",
  "get_cash_flow",
  "get_trial_balance",
  "get_runway",
  "get_year_end",
  "get_close_checklist",
  "get_payments_by_payee",
  "list_category_rules",
  "list_labels",
  "get_reconciliation",
  "list_invoices",
  "list_bills",
  "list_items",
] as const;

// What one question may take.
/** Calls to the model. The last is told to answer with what it has. */
export const MAX_STEPS = 8;
const MAX_TOKENS = 8000;
const MAX_LOOKUPS = 16;
/**
 * Lookups running at a time. A model may ask for sixteen in one step, and
 * each is several queries on a pool every company shares (docs/database.md).
 */
const LOOKUPS_AT_ONCE = 3;
/** Characters of one result, and of all of them together. */
const MAX_RESULT = 40_000;
const MAX_RESULTS = 160_000;
const DEADLINE_MS = 180_000;

export const MAX_QUESTION = 2000;
/** Messages sent back as the conversation so far; the page sends no more. */
const MAX_HISTORY = 20;
const MAX_ANSWER = 20_000;

/** The conversation as the page sends it: questions and answers in turn, ending with a question. Words only. */
export const Conversation = z
  .array(
    z.discriminatedUnion("role", [
      z.object({ role: z.literal("user"), text: z.string().trim().min(1).max(MAX_QUESTION) }),
      z.object({ role: z.literal("assistant"), text: z.string().trim().min(1).max(MAX_ANSWER) }),
    ])
  )
  .min(1)
  .max(MAX_HISTORY + 1)
  .refine((m) => m.length % 2 === 1 && m.every((x, i) => x.role === (i % 2 === 0 ? "user" : "assistant")));
export type Conversation = z.infer<typeof Conversation>;

export type ChatEvent =
  /** A lookup is running, in a few words. */
  | { type: "step"; label: string }
  | { type: "text"; text: string }
  | { type: "source"; source: Source }
  /** The answer stopped. `discard`: what was shown of it isn't to be relied on. */
  | { type: "error"; message: string; discard?: boolean }
  | { type: "done" };

const RULES = [
  "You answer questions about one company's books inside Frac, the bookkeeping app that keeps them. The person asking works with these books, and reads your answer in a narrow column of chat.",
  "Every figure you give comes from a tool result in this turn. Never recall, estimate or make one up. You may add, subtract and compare figures the tools returned; when you do, say which. Figures in your own earlier answers may be out of date: look them up again before you build on them.",
  "Say which period or day a figure is for. When the tools can't answer, say so plainly and say what would.",
  "Start with the answer, in a sentence or two. Add only the detail that was asked for. Write plain text: no Markdown, no tables, no headings. When a few items need a list, put each on its own line starting with a hyphen. Don't write links or page addresses: the app puts links to the pages your lookups came from under the answer.",
  "You can only read. Asked to change something, say you can't, and where in the app a person does it: categories on Transactions, entries in Journal, accounts in Chart of accounts, closing the books in Year-end.",
  "You are not the company's accountant or lawyer. Explain what the books say, and for how to file or what is deductible, say to ask one.",
  "Asked about something other than these books or bookkeeping, say in a sentence that this chat is for the books.",
];

type Message = Anthropic.Beta.BetaMessageParam;
type Block = Anthropic.Beta.BetaContentBlock;

/**
 * An answer as the next request in the turn sends it back: unchanged, thinking
 * included. Where a second model took over partway, what the first left
 * unfinished before that point is left out, as the API asks. Nor does it take
 * back text that is only blank space, which it can write before a lookup.
 */
function echoed(content: Block[]): Block[] {
  const handover = content.findLastIndex((b) => b.type === "fallback");
  return content.filter((b, i) => (b.type === "text" ? b.text.trim() !== "" : i >= handover || b.type === "fallback"));
}

/** What one lookup came to: the text the model is given, and the pages behind it. */
type Looked = { text: string; isError: boolean; sources: Source[] };

/**
 * Answers the last question of the conversation, as events to show while it
 * does. Never throws: what went wrong is an event too. `signal` is the
 * request's, so closing the page stops the work.
 */
export async function* chat(
  ctx: Pick<McpContext, "userId" | "workspace" | "role"> & { db: WorkspaceDb },
  conversation: Conversation,
  signal?: AbortSignal
): AsyncGenerator<ChatEvent> {
  const server = buildMcpServer({
    ...ctx,
    // get_company_overview says who is asking; their address is nobody's business here.
    email: "not shared",
    access: "READ",
  });
  const tools = new Client({ name: "frac-chat", version: "1.0.0" });
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  try {
    const [here, there] = InMemoryTransport.createLinkedPair();
    await server.connect(there);
    await tools.connect(here);
    yield* answer(ctx.db, ctx.userId, tools, conversation, AbortSignal.any([deadline, ...(signal ? [signal] : [])]));
  } catch (e) {
    // Nobody is there to read it.
    if (signal?.aborted) return;
    const message = deadline.aborted ? TOO_LONG : aiFailure(e);
    if (message === null) console.error("[ai] chat:", e);
    yield { type: "error", message: message ?? "Something went wrong answering that. Try again." };
  } finally {
    await tools.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

async function* answer(db: WorkspaceDb, userId: string, tools: Client, conversation: Conversation, signal: AbortSignal): AsyncGenerator<ChatEvent> {
  const client = aiClient();
  const { model } = aiConfig();
  const allowed = new Set<string>(CHAT_TOOLS);
  const listed = (await tools.listTools()).tools.filter((t) => allowed.has(t.name));
  const running = new Map(listed.map((t) => [t.name, String(t._meta?.["openai/toolInvocation/invoking"] ?? "Looking in the books…")]));

  const request = {
    model,
    max_tokens: MAX_TOKENS,
    output_config: effortFor(model),
    // The tools and the rules are the same for every question, so they are
    // cached; the day is not part of them. The second marker follows the turn.
    system: [
      { type: "text" as const, text: [...RULES, tools.getInstructions() ?? ""].join("\n\n"), cache_control: { type: "ephemeral" as const } },
      { type: "text" as const, text: `It is ${toInputDate(new Date())} (UTC). get_company_overview has the company's own date.` },
    ],
    cache_control: { type: "ephemeral" as const },
    tools: listed.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
      // The server checks every input against its schema before a tool runs.
      eager_input_streaming: true,
    })),
    ...fallbackFor(model),
  };
  const messages: Message[] = conversation.map((m) => ({ role: m.role, content: m.text }));

  const shown = new Set<string>();
  let lookups = 0;
  let read = 0;
  let written = false;

  for (let step = 1; step <= MAX_STEPS; step++) {
    const body = { ...request, messages, tool_choice: { type: step === MAX_STEPS ? ("none" as const) : ("auto" as const) } };
    if (!(await aiStillOn(db))) throw new Refused("AI was turned off for this company, so nothing more was asked.");
    const reserved = await reserveCall(db, userId, mostTokens(body, MAX_TOKENS));
    let message: Anthropic.Beta.BetaMessage;
    try {
      const stream = client.beta.messages.stream(body, { signal });
      let started = false;
      for await (const event of stream) {
        if (event.type !== "content_block_delta" || event.delta.type !== "text_delta") continue;
        const text = started ? event.delta.text : event.delta.text.trimStart();
        if (!text) continue;
        // A line before a lookup and the answer after it are two paragraphs.
        yield { type: "text", text: (written && !started ? "\n\n" : "") + text };
        started = true;
        written = true;
      }
      message = await stream.finalMessage();
    } catch (e) {
      if (!mayHaveCost(e)) await settleCall(db, reserved, 0);
      throw e;
    }
    await settleCall(db, reserved, tokensUsed(message.usage));

    if (message.stop_reason === "refusal") {
      yield { type: "error", message: DECLINED, discard: true };
      return;
    }
    if (message.stop_reason === "max_tokens" || message.stop_reason === "model_context_window_exceeded") {
      yield { type: "error", message: "That answer was cut short: it ran too long. Ask about less at once." };
      return;
    }
    const content = echoed(message.content);
    const asked = content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    if (message.stop_reason !== "tool_use" || asked.length === 0) {
      // A line said before a lookup is no answer.
      if (!content.some((b) => b.type === "text" && b.text.trim())) throw new Refused("Claude had nothing to say to that. Try asking in other words.");
      yield { type: "done" };
      return;
    }

    for (const label of new Set(asked.flatMap((t) => running.get(t.name) ?? []))) yield { type: "step", label };
    // Which may run is settled first and in the order asked; then a few at a time.
    const jobs = asked.map((t): Looked | (() => Promise<Looked>) => {
      if (!allowed.has(t.name)) return failed(`There is no tool called ${t.name} here.`);
      if (++lookups > MAX_LOOKUPS) return failed("That is as many lookups as one question gets. Answer from what you have.");
      return () => lookUp(db, tools, t.name, t.input as Record<string, unknown>, signal);
    });
    const inTurn = atOnce(LOOKUPS_AT_ONCE);
    const results = await Promise.all(jobs.map((job) => (typeof job === "function" ? inTurn(job) : job)));
    const found = results.map((r, i): Anthropic.Beta.BetaToolResultBlockParam => {
      const room = read + r.text.length <= MAX_RESULTS;
      if (room) read += r.text.length;
      return {
        type: "tool_result",
        tool_use_id: asked[i].id,
        content: room ? r.text : "That is as much of the books as one question can read. Answer from what you have, and say what you left out.",
        ...(r.isError || !room ? { is_error: true } : {}),
      };
    });
    for (const [i, r] of results.entries()) {
      if (found[i].is_error) continue;
      for (const source of r.sources) {
        if (shown.has(source.href)) continue;
        shown.add(source.href);
        yield { type: "source", source };
      }
    }
    messages.push({ role: "assistant", content }, { role: "user", content: found });
  }
  // The last call was told to use no tool; a model that asked anyway has had its turns.
  throw new Refused("That took more looking up than one question gets. Ask about less at once.");
}

const failed = (text: string): Looked => ({ text, isError: true, sources: [] });

async function lookUp(db: TenantDb, tools: Client, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Looked> {
  let text: string;
  try {
    const r = await tools.callTool({ name, arguments: args }, undefined, { signal });
    text = (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? "").join("\n");
    if (r.isError) return failed(text.slice(0, 2000));
  } catch (e) {
    signal.throwIfAborted();
    console.error(`[ai] ${name}:`, e);
    return failed("That lookup failed.");
  }
  // Never cut: half a list reads as a whole one.
  if (text.length > MAX_RESULT) {
    return failed("That is too much to read at once. Ask for less: a shorter period, a limit, one account, or a search.");
  }
  // The links are an extra: the lookup worked, and the answer is worth more
  // than the pages under it.
  let sources: Source[] = [];
  try {
    sources = await sourcesOf(db, name, args, JSON.parse(text));
  } catch (e) {
    signal.throwIfAborted();
    console.error(`[ai] ${name}: linking its pages:`, e);
  }
  return { text, isError: false, sources };
}
