"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ArrowUp, Square } from "lucide-react";
import { announce } from "@/components/Announcer";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import type { ChatEvent } from "@/lib/ai/chat";

// The chat's screen. The conversation lives here and nowhere else: each
// question is sent with the ones before it, and leaving the page forgets them.

type Turn = {
  question: string;
  answer: string;
  sources: Array<{ label: string; href: string }>;
  /** What it is looking up right now. */
  step: string | null;
  error: string | null;
  /** Finished: part of the conversation the next question is sent with. */
  done: boolean;
};

// lib/ai/chat.ts → MAX_QUESTION, MAX_HISTORY (twice MAX_TURNS) and MAX_ANSWER; the server checks them.
const MAX_QUESTION = 2000;
const MAX_TURNS = 10;
const MAX_ANSWER = 20_000;

const STARTERS = [
  "What did we spend the most on last month?",
  "How long will our cash last?",
  "How does this month compare with last month?",
  "Which transactions still need a category?",
];

const CUT_OFF = "The answer was cut off. Ask again.";

export default function Chat({ workspaceId }: { workspaceId: string }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [asking, setAsking] = useState(false);
  const request = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  /** Follows the answer down the page until the person scrolls up to read. */
  const following = useRef(true);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const onScroll = () => {
      following.current = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 120;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  useEffect(() => {
    if (turns.length > 0 && following.current) window.scrollTo({ top: document.documentElement.scrollHeight });
  }, [turns]);

  async function ask(raw: string) {
    const question = raw.trim();
    if (!question || asking) return;
    const messages = [
      ...turns
        .filter((t) => t.done)
        .slice(-MAX_TURNS)
        .flatMap((t) => [
          { role: "user", text: t.question },
          { role: "assistant", text: t.answer.slice(0, MAX_ANSWER) },
        ]),
      { role: "user", text: question },
    ];
    const abort = new AbortController();
    // Only while this question is the one being answered: Start over drops it.
    const change = (f: (t: Turn) => Turn) => {
      if (request.current === abort) setTurns((all) => [...all.slice(0, -1), f(all[all.length - 1])]);
    };
    following.current = true;
    setTurns((all) => [...all, { question, answer: "", sources: [], step: null, error: null, done: false }]);
    setDraft("");
    setAsking(true);
    announce("Looking in the books.");
    request.current = abort;
    let said: string | null = null;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ws: workspaceId, messages }),
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        const r = (await res.json().catch(() => null)) as { error?: string } | null;
        said = r?.error ?? "Something went wrong. Try again.";
      } else {
        for await (const e of eventsOf(res.body)) {
          if (e.type === "text") change((t) => ({ ...t, answer: t.answer + e.text, step: null }));
          else if (e.type === "step") change((t) => ({ ...t, step: e.label }));
          else if (e.type === "source") change((t) => ({ ...t, sources: [...t.sources, e.source] }));
          else if (e.type === "done") {
            change((t) => ({ ...t, done: true }));
            said = "";
          } else {
            said = e.message;
            if (e.discard) change((t) => ({ ...t, answer: "", sources: [] }));
          }
        }
        said ??= CUT_OFF;
      }
    } catch {
      said ??= abort.signal.aborted ? "Stopped." : "The connection dropped. Check it, then ask again.";
    }
    if (request.current !== abort) return;
    change((t) => ({ ...t, step: null, error: said || null }));
    request.current = null;
    setAsking(false);
    announce(said || "Answered.");
  }

  function startOver() {
    request.current?.abort();
    request.current = null;
    setTurns([]);
    setAsking(false);
    input.current?.focus();
  }

  return (
    <div className="flex min-h-[calc(100svh-15rem)] flex-col">
      {turns.length === 0 ? (
        <div className="flex-1">
          <p id="starters" className="mb-3 text-sm text-muted-foreground">
            Ask anything the books can answer, such as:
          </p>
          <ul aria-labelledby="starters" className="grid gap-2 sm:grid-cols-2">
            {STARTERS.map((s) => (
              <li key={s}>
                <Button
                  variant="outline"
                  className="h-auto w-full justify-start py-3 text-left font-normal whitespace-normal"
                  onClick={() => {
                    input.current?.focus();
                    void ask(s);
                  }}
                >
                  {s}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <ol aria-label="Conversation" className="flex-1 space-y-8 pb-8">
          {turns.map((t, i) => (
            <li key={i}>
              <h2 className="border-l-2 border-primary pl-3 text-sm font-medium break-words whitespace-pre-wrap">{t.question}</h2>
              <div className="mt-3 space-y-3 text-sm leading-relaxed">
                {/* Plain text, whatever it looks like: bank lines can end up in an answer. */}
                {t.answer && <p className="break-words whitespace-pre-wrap">{t.answer}</p>}
                {asking && i === turns.length - 1 && (
                  <p className="flex items-center gap-2 text-muted-foreground">
                    <Spinner />
                    {t.step ?? (t.answer ? "Writing…" : "Thinking…")}
                  </p>
                )}
                {t.error && <p className="text-muted-foreground">{t.error}</p>}
                {t.sources.length > 0 && (
                  <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span>From</span>
                    {t.sources.map((s) => (
                      <Link key={s.href} href={s.href} className="text-foreground underline underline-offset-4">
                        {s.label}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}

      <div className="sticky bottom-0 bg-background pt-2 pb-4">
        <form
          className="relative"
          onSubmit={(e) => {
            e.preventDefault();
            // The button is always pressable: pressed with nothing typed, it says what is missing and goes there.
            if (!draft.trim()) {
              announce("Type a question first.");
              input.current?.focus();
              return;
            }
            void ask(draft);
          }}
        >
          <label htmlFor="question" className="sr-only">
            Your question
          </label>
          <Textarea
            id="question"
            ref={input}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter is a new line; not while an input method is composing.
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void ask(draft);
            }}
            maxLength={MAX_QUESTION}
            placeholder="Ask about your books"
            className="max-h-48 resize-none bg-background pr-14"
            aria-describedby="chat-note"
          />
          {asking ? (
            // Keyed: the same element turned into the submit button mid-click, the press on Stop would send the draft.
            <Button
              key="stop"
              type="button"
              size="icon"
              variant="outline"
              className="absolute right-2 bottom-2"
              aria-label="Stop"
              onClick={() => {
                request.current?.abort();
                input.current?.focus();
              }}
            >
              <Square />
            </Button>
          ) : (
            <Button key="ask" type="submit" size="icon" className="absolute right-2 bottom-2" aria-label="Ask">
              <ArrowUp />
            </Button>
          )}
        </form>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <p id="chat-note">Claude can get things wrong. Check the page an answer came from.</p>
          {turns.length > 0 && (
            <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs text-muted-foreground hover:text-foreground" onClick={startOver}>
              Start over
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** The response's lines as events; a blank one only keeps the connection open. */
async function* eventsOf(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (line.trim()) yield JSON.parse(line) as ChatEvent;
  }
}
