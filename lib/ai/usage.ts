import type { TenantDb } from "@/lib/db";
import { Refused } from "@/lib/result";
import { aiConfig } from "./config";

// A company's daily limit, in calls and in tokens, so that one company can't
// run up the server's bill. Counted in the database, not in memory: the limit
// has to hold across a restart and across two servers.
//
// A call is counted before it is made, with the most it could cost, and the
// figure is corrected when it ends. Counted afterwards, fifty questions sent
// at once would all have found the same room left.

export const LIMIT_REACHED =
  "That's all the AI help this company has for today. It starts again at midnight UTC.";

const today = (now: Date) => now.toISOString().slice(0, 10);

export type Reservation = { day: string; tokens: number };

/** Counts one call that may use up to `tokens`. Throws Refused when the day's limit has no room for it. */
export async function reserveCall(db: TenantDb, tokens: number, now = new Date()): Promise<Reservation> {
  const { dailyCalls, dailyTokens } = aiConfig();
  const day = today(now);
  const estimate = Math.max(0, Math.ceil(tokens));
  // One statement, so two calls at once can't both take the last of it.
  const taken = await db.$queryRaw<Array<{ calls: number }>>`
    INSERT INTO "AiUsage" ("day", "calls", "tokens")
    SELECT ${day}::date, 1, ${estimate}::int
    WHERE ${dailyCalls}::int >= 1 AND ${estimate}::int <= ${dailyTokens}::int
    ON CONFLICT ("workspaceId", "day") DO UPDATE
      SET "calls" = "AiUsage"."calls" + 1, "tokens" = "AiUsage"."tokens" + EXCLUDED."tokens"
      WHERE "AiUsage"."calls" < ${dailyCalls}::int
        AND "AiUsage"."tokens" + EXCLUDED."tokens" <= ${dailyTokens}::int
    RETURNING "calls"`;
  if (taken.length === 0) throw new Refused(LIMIT_REACHED);
  return { day, tokens: estimate };
}

/** Corrects a reservation to what the call used. Never called, the estimate stands. */
export async function settleCall(db: TenantDb, reserved: Reservation, used: number): Promise<void> {
  await db.$executeRaw`
    UPDATE "AiUsage" SET "tokens" = GREATEST(0, "tokens" + ${Math.ceil(used) - reserved.tokens}::int)
    WHERE "day" = ${reserved.day}::date`;
}

type Counted = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

/**
 * What a call counts for. Reading what is already cached costs a small part of
 * sending it, so it counts a tenth. A request another model finished lists
 * every attempt in `iterations`, and each one is paid for.
 */
export function tokensUsed(usage: Counted & { iterations?: unknown[] | null }): number {
  const one = (u: Counted) =>
    (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) / 10;
  const attempts = (usage.iterations ?? []) as Counted[];
  return Math.ceil(attempts.length > 0 ? attempts.reduce((t, u) => t + one(u), 0) : one(usage));
}

/** The most a request can use: what is sent, at a cautious three characters a token, and all it may write. */
export function mostTokens(sent: unknown, maxTokens: number): number {
  return Math.ceil(JSON.stringify(sent).length / 3) + maxTokens;
}
