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

/**
 * What one person may use in a day over every company they are in: a few
 * companies' worth, for an accountant with clients, and not the ten a person
 * may own, each with a day of its own.
 */
const DEFAULT_USER_DAILY_CALLS = 600;
const DEFAULT_USER_DAILY_TOKENS = 1_500_000;

/** What the whole server may use in a day: where the bill stops, whoever is asking and however many accounts they made. */
const DEFAULT_SERVER_DAILY_CALLS = 10_000;
const DEFAULT_SERVER_DAILY_TOKENS = 25_000_000;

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
    userDailyCalls: count(process.env.AI_USER_DAILY_CALLS, DEFAULT_USER_DAILY_CALLS),
    userDailyTokens: count(process.env.AI_USER_DAILY_TOKENS, DEFAULT_USER_DAILY_TOKENS),
    serverDailyCalls: count(process.env.AI_SERVER_DAILY_CALLS, DEFAULT_SERVER_DAILY_CALLS),
    serverDailyTokens: count(process.env.AI_SERVER_DAILY_TOKENS, DEFAULT_SERVER_DAILY_TOKENS),
    // A local stand-in for the API (scripts/mockAnthropic.ts). Not read in
    // production: whoever could set it would be sent every company's books.
    baseURL: (process.env.NODE_ENV !== "production" && process.env.ANTHROPIC_API_BASE) || "https://api.anthropic.com",
  };
}
