// A stand-in for Anthropic's Messages API, for the tests and for working on the
// AI features without a key. It answers in the documented shapes, whole or
// streamed, refuses with a 400 what the real API refuses, and never leaves
// this machine.
//
//   pnpm tsx scripts/mockAnthropic.ts 4600
//   ANTHROPIC_API_KEY=stand-in ANTHROPIC_API_BASE=http://localhost:4600 pnpm dev
//
// What it answers is canned: it shows how the screens behave, and says nothing
// about how good the real model's answers are.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Block = { type: string; [key: string]: unknown };
type Message = { role: string; content: string | Block[] };
export type Body = {
  model: string;
  max_tokens: number;
  stream?: boolean;
  system?: string | Block[];
  messages: Message[];
  tools?: Array<{ name: string; description?: string; input_schema: { type: string } }>;
  output_config?: { effort?: string; format?: { type: string; schema: unknown } };
  [key: string]: unknown;
};

export type Turn = {
  text?: string;
  tools?: Array<{ name: string; input: unknown }>;
  /** Left out: tool_use when there are tools, else end_turn. */
  stop?: string;
  usage?: Record<string, unknown>;
  /** Answer with this HTTP status and the API's error body instead. */
  status?: number;
  /** Wait this long before answering at all. */
  delayMs?: number;
  /** When streaming, drop the connection after this much of the text. */
  dropAfter?: number;
};

const blocksOf = (m: Message): Block[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);

/** What the API would answer 400 to: the rules of its documented shapes that this app could break. */
function badRequest(body: Body, headers: IncomingHttpHeaders): string | null {
  const betas = String(headers["anthropic-beta"] ?? "");
  if (!body.model) return "model: Field required";
  if (!(body.max_tokens >= 1)) return "max_tokens: Field required";
  if (!body.messages?.length) return "messages: at least one message is required";
  for (const k of ["temperature", "top_p", "top_k"]) if (k in body) return `${k}: not supported`;
  const thinking = body.thinking as { type?: string } | undefined;
  if (thinking && thinking.type !== "adaptive") return "thinking: this model only supports adaptive thinking";
  const choice = body.tool_choice as { type?: string } | undefined;
  if (choice && !["auto", "none"].includes(choice.type ?? "")) return "tool_choice: forced tool use is not supported on this model";
  if (body.fallbacks !== undefined && !betas.includes("server-side-fallback-2026-07-01")) return "fallbacks: Extra inputs are not permitted";
  const names = (body.tools ?? []).map((t) => t.name);
  if (new Set(names).size !== names.length) return "tools: Tool names must be unique.";
  for (const t of body.tools ?? []) if (!/^[a-zA-Z0-9_-]{1,128}$/.test(t.name) || t.input_schema?.type !== "object") return `tools: ${t.name}: invalid tool`;
  const format = body.output_config?.format;
  if (format && (format.type !== "json_schema" || !format.schema)) return "output_config.format: invalid";
  if (body.messages[0].role !== "user") return "messages: first message must use the user role";
  if (body.messages.at(-1)!.role === "assistant") return "This model does not support assistant message prefill.";
  let open: string[] = [];
  for (const [i, m] of body.messages.entries()) {
    const blocks = blocksOf(m);
    if (blocks.length === 0 || blocks.some((b) => b.type === "text" && !String(b.text).trim())) return `messages.${i}: text content blocks must be non-empty`;
    const results = blocks.filter((b) => b.type === "tool_result").map((b) => String(b.tool_use_id));
    if (open.some((id) => !results.includes(id))) return `messages.${i}: tool_use ids were found without tool_result blocks immediately after`;
    if (results.some((id) => !open.includes(id))) return `messages.${i}: unexpected tool_use_id found in tool_result blocks`;
    open = m.role === "assistant" ? blocks.filter((b) => b.type === "tool_use").map((b) => String(b.id)) : [];
  }
  return open.length ? "messages: tool_use without tool_result" : null;
}

export type Seen = { body: Body; headers: IncomingHttpHeaders };
export type StandIn = { url: string; seen: Seen[]; /** What was refused as malformed. */ refused: string[]; close: () => Promise<void> };

export async function standInForAnthropic(answer: (body: Body, n: number) => Turn, port = 0): Promise<StandIn> {
  const seen: Seen[] = [];
  const refused: string[] = [];
  let ids = 0;

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const error = (status: number, type: string, message: string) => {
        res.writeHead(status, { "content-type": "application/json", "request-id": `req_stand_in_${seen.length}`, "x-should-retry": "false" });
        res.end(JSON.stringify({ type: "error", error: { type, message }, request_id: `req_stand_in_${seen.length}` }));
      };
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) return error(404, "not_found_error", "Not found");
      // The SDK sends the key as a bearer token; x-api-key is the older way.
      if (!req.headers.authorization && !req.headers["x-api-key"]) return error(401, "authentication_error", "authentication is required");
      const body = JSON.parse(raw) as Body;
      seen.push({ body, headers: req.headers });
      const bad = badRequest(body, req.headers);
      if (bad) {
        refused.push(bad);
        return error(400, "invalid_request_error", bad);
      }
      const turn = answer(body, seen.length);
      if (turn.delayMs) await new Promise((r) => setTimeout(r, turn.delayMs));
      if (turn.status) return error(turn.status, turn.status === 529 ? "overloaded_error" : turn.status === 429 ? "rate_limit_error" : "api_error", "The stand-in was told to fail.");

      const content: Block[] = [
        // Models that always think return the block empty by default.
        { type: "thinking", thinking: "", signature: `sig_${++ids}` },
        ...(turn.text ? [{ type: "text", text: turn.text }] : []),
        ...(turn.tools ?? []).map((t) => ({ type: "tool_use", id: `toolu_${++ids}`, name: t.name, input: t.input })),
      ];
      const stop_reason = turn.stop ?? (turn.tools?.length ? "tool_use" : "end_turn");
      const usage = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...turn.usage };
      const message = { id: `msg_${++ids}`, type: "message", role: "assistant", model: body.model, stop_sequence: null };
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json", "request-id": `req_stand_in_${seen.length}` });
        return res.end(JSON.stringify({ ...message, content, stop_reason, usage }));
      }
      await stream(res, message, content, stop_reason, usage, turn.dropAfter);
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    refused,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

async function stream(res: ServerResponse, message: object, content: Block[], stop_reason: string, usage: Record<string, unknown>, dropAfter?: number) {
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.writeHead(200, { "content-type": "text/event-stream" });
  send("message_start", { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
  for (const [index, block] of content.entries()) {
    const start = block.type === "text" ? { type: "text", text: "" } : block.type === "tool_use" ? { ...block, input: {} } : { type: "thinking", thinking: "", signature: "" };
    send("content_block_start", { index, content_block: start });
    if (block.type === "thinking") send("content_block_delta", { index, delta: { type: "signature_delta", signature: block.signature } });
    if (block.type === "text") {
      const text = String(block.text);
      for (let i = 0; i < text.length; i += 12) {
        if (dropAfter !== undefined && i >= dropAfter) return void res.destroy();
        send("content_block_delta", { index, delta: { type: "text_delta", text: text.slice(i, i + 12) } });
        await new Promise((r) => setTimeout(r, 4));
      }
    }
    if (block.type === "tool_use") {
      const json = JSON.stringify(block.input);
      for (let i = 0; i < json.length; i += 20) send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json.slice(i, i + 20) } });
    }
    send("content_block_stop", { index });
  }
  send("message_delta", { delta: { stop_reason, stop_sequence: null }, usage });
  send("message_stop", {});
  res.end();
}

/** A suggestion for every payee whose words match one of a few accounts every chart has. */
export function cannedSuggestions(body: Body): Turn {
  const asked = JSON.parse(String(blocksOf(body.messages[0])[0].text)) as {
    chart: Array<{ code: string; name: string; type: string }>;
    payees: Array<{ id: number; money: string; text: string }>;
  };
  const GUESSES: Array<[RegExp, RegExp, string]> = [
    [/coffee|roaster|bakery|bistro|deli/i, /meals/i, "A café or restaurant"],
    [/print|paper|office|stationer/i, /office|supplies/i, "Sells office supplies"],
    [/software|app|cloud|hosting/i, /software|subscriptions|hosting/i, "Software, billed monthly"],
    [/customer|invoice|client/i, /revenue|sales/i, "Looks like a customer paying an invoice"],
  ];
  const payees = asked.payees.map((p) => {
    for (const [words, name, reason] of GUESSES) {
      const account = words.test(p.text) && asked.chart.find((a) => name.test(a.name) && (p.money === "in") === (a.type === "income"));
      if (account) return { id: p.id, account: account.code, reason };
    }
    return { id: p.id, account: null, reason: "" };
  });
  return { text: JSON.stringify({ payees }) };
}

/** A chat that looks up what a few words ask for, then says the first figures it was given. */
export function cannedChat(body: Body): Turn {
  const last = body.messages.at(-1)!;
  if (typeof last.content === "string") {
    const LOOKUPS: Array<[RegExp, string, object]> = [
      [/cash|last\?|runway/i, "get_runway", {}],
      [/categor|review/i, "list_transactions", { uncategorized_only: true }],
      [/spen[dt]|profit|compare/i, "get_profit_and_loss", { period: "lastMonth" }],
    ];
    const tools = LOOKUPS.filter(([words]) => words.test(last.content as string)).map(([, name, input]) => ({ name, input }));
    return { tools: [{ name: "get_company_overview", input: {} }, ...tools], delayMs: 600 };
  }
  const results = last.content.map((b) => String(b.content).replace(/[{}"[\]]/g, "").replace(/,/g, ", ").slice(0, 160));
  return { text: `This is the stand-in, not Claude. The lookups said:\n\n${results.map((r) => `- ${r}…`).join("\n")}`, delayMs: 600 };
}

if (process.argv[1]?.endsWith("mockAnthropic.ts")) {
  const port = Number(process.argv[2] ?? 4600);
  void standInForAnthropic((body) => (body.tools ? cannedChat(body) : cannedSuggestions(body)), port).then((s) => console.log(`A stand-in for Anthropic's API on ${s.url}`));
}
