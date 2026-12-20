import { NextResponse } from "next/server";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { getSession } from "@/lib/auth/session";
import { appOrigin } from "@/lib/auth/constants";
import { aiOn } from "@/lib/ai/config";
import { chat, Conversation, MAX_QUESTION, type ChatEvent } from "@/lib/ai/chat";
import { readBodyBytes } from "@/lib/requestBody";
import { slidingWindow } from "@/lib/slidingWindow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY = 512 * 1024;

/** The load balancer drops a connection that has been quiet for 60 s. */
const HEARTBEAT_MS = 15_000;

// One person, over every company they are in: the company's own daily limit is
// what bounds the bill (lib/ai/usage.ts); this stops a stuck key or a script.
const perPerson = slidingWindow(12, 60_000);

const refuse = (status: number, error: string) => NextResponse.json({ ok: false, error }, { status });

// One question to the chat about the books (lib/ai/chat.ts): { ws, messages },
// answered as a line of JSON per event, blank lines between while it thinks.
// Anyone in the company may ask, viewers included: it only reads.
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req.url)) return refuse(403, "Cross-origin request refused.");
  if (!(await getSession())) return refuse(401, "You've been signed out — sign in again.");

  const bytes = await readBodyBytes(req, MAX_BODY);
  if (!bytes) return refuse(413, "This conversation is too long to carry on. Start a new one.");
  let body: { ws?: unknown; messages?: unknown } | null;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return refuse(400, "That isn't a question.");
  }
  const g = await requireRenderedWorkspace(body?.ws, { allowViewer: true });
  if (!g.ok) return refuse(409, g.error);
  const { userId, workspace, role, db } = g.ctx;
  if (!(await aiOn(db))) return refuse(403, "AI is off for this company. An owner can turn it on in Settings.");
  const conversation = Conversation.safeParse(body?.messages);
  if (!conversation.success) return refuse(400, `Ask a question of up to ${MAX_QUESTION.toLocaleString("en-US")} characters.`);
  if (!perPerson.take(userId)) return refuse(429, "That's a lot of questions at once. Wait a minute, then ask again.");

  // Stops when the page closes or Stop is pressed, whichever of the two the
  // server hears of first: the request ending, or the answer no longer read.
  const left = new AbortController();
  const events = chat({ userId, workspace, role, db }, conversation.data, AbortSignal.any([req.signal, left.signal]));
  const encoder = new TextEncoder();
  let beat: ReturnType<typeof setInterval>;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (line: string) => {
        if (!left.signal.aborted) controller.enqueue(encoder.encode(line + "\n"));
      };
      beat = setInterval(() => send(""), HEARTBEAT_MS);
      try {
        for await (const event of events) send(JSON.stringify(event satisfies ChatEvent));
      } finally {
        clearInterval(beat);
        if (!left.signal.aborted) controller.close();
      }
    },
    cancel() {
      clearInterval(beat);
      left.abort();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      // no-transform: compressed, it would be held back until it was whole.
      "cache-control": "no-store, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
