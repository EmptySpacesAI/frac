import type { TenantDb } from "@/lib/db";
import { aiTurnedOn } from "@/lib/settings";

// The AI features: category suggestions (lib/ai/suggest.ts) and the chat about
// the books. Two switches, both off to begin with:
//
//   - the server has an ANTHROPIC_API_KEY. Without one nothing in the app
//     mentions AI, and no code here reaches the network.
//   - an owner turned it on for the company (Settings), where it says what is
//     sent to Anthropic.
//
// Neither feature can change the books: a suggestion is shown for a person to
// accept, and the chat only reads.

/** The model asked, unless AI_MODEL names another. */
const DEFAULT_MODEL = "claude-opus-5-5";

/** What one company may use in a day (UTC), unless the server's environment says otherwise. */
const DEFAULT_DAILY_CALLS = 200;
const DEFAULT_DAILY_TOKENS = 500_000;

function apiKey(): string | null {
  return process.env.ANTHROPIC_API_KEY?.trim() || null;
}

/** Whether this server can reach a model at all. */
export function aiConfigured(): boolean {
  return apiKey() !== null;
}

/** Whether this company's books may be sent: the server has a key, and an owner turned it on. */
export async function aiOn(db: TenantDb): Promise<boolean> {
  return aiConfigured() && (await aiTurnedOn(db));
}

/** The same, read again past the render's cache: an answer under way stops when an owner turns AI off. */
export async function aiStillOn(db: TenantDb): Promise<boolean> {
  return (await db.workspaceSettings.findFirst({ select: { aiEnabled: true } }))?.aiEnabled === true;
}

/** A whole number from the environment, 0 included; anything else is the default. */
function count(raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  return text && /^\d{1,9}$/.test(text) ? Number(text) : fallback;
}

export function aiConfig() {
  return {
    apiKey: apiKey(),
    model: process.env.AI_MODEL?.trim() || DEFAULT_MODEL,
    dailyCalls: count(process.env.AI_DAILY_CALLS, DEFAULT_DAILY_CALLS),
    dailyTokens: count(process.env.AI_DAILY_TOKENS, DEFAULT_DAILY_TOKENS),
    // A local stand-in for the API (scripts/mockAnthropic.ts). Not read in
    // production: whoever could set it would be sent every company's books.
    baseURL: (process.env.NODE_ENV !== "production" && process.env.ANTHROPIC_API_BASE) || "https://api.anthropic.com",
  };
}
