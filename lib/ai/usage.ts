import type { WorkspaceDb } from "@/lib/db";
import { toInputDate } from "@/lib/period";
import { Refused } from "@/lib/result";
import { aiConfig } from "./config";

// The daily limits, in calls and in tokens, so that nobody can run up the
// server's bill: one for the company, one for the person asking over every
// company they are in, and one for the whole server. Counted in the database,
// not in memory: a limit has to hold across a restart and across two servers.
//
// The company's count is deleted with the company. Were it the only one, a
// person could use a day's worth, delete the company, make another and begin
// again; the person's and the server's counts are tied to nothing that can be
// deleted (prisma/schema.prisma → AiUserUsage, AiServerUsage).
//
// A call is counted before it is made, with the most it could cost, and the
// figure is corrected when it ends. Counted afterwards, fifty questions sent
// at once would all have found the same room left.

export const LIMIT_REACHED =
  "That's all the AI help this company has for today. It starts again at midnight UTC.";
export const USER_LIMIT_REACHED =
  "That's all the AI help you have for today, over every company you're in. It starts again at midnight UTC.";
export const SERVER_LIMIT_REACHED =
  "This server has used all its AI help for today. It starts again at midnight UTC.";

export type Reservation = { day: string; tokens: number; userId: string };

/**
 * Counts one call by `userId` that may use up to `tokens`, against all three
 * limits or none of them. Throws Refused when one has no room for it.
 */
export async function reserveCall(db: WorkspaceDb, userId: string, tokens: number, now = new Date()): Promise<Reservation> {
  const c = aiConfig();
  const day = toInputDate(now);
  const estimate = Math.max(0, Math.ceil(tokens));
  // Each count is one statement, so two calls at once can't both take the
  // last of it, and the three are one transaction, so a call one limit
  // refuses is counted against none. Always in this order, the server's row
  // last: every call on the server waits for it, and it is held the shortest.
  await db.$tx(async (tx) => {
    const company = await tx.$queryRaw<unknown[]>`
      INSERT INTO "AiUsage" ("workspaceId", "day", "calls", "tokens")
      SELECT current_workspace_id(), ${day}::date, 1, ${estimate}::int
      WHERE ${c.dailyCalls}::int >= 1 AND ${estimate}::int <= ${c.dailyTokens}::int
      ON CONFLICT ("workspaceId", "day") DO UPDATE
        SET "calls" = "AiUsage"."calls" + 1, "tokens" = "AiUsage"."tokens" + EXCLUDED."tokens"
        WHERE "AiUsage"."calls" < ${c.dailyCalls}::int
          AND "AiUsage"."tokens" + EXCLUDED."tokens" <= ${c.dailyTokens}::int
      RETURNING 1`;
    if (company.length === 0) throw new Refused(LIMIT_REACHED);
    const person = await tx.$queryRaw<unknown[]>`
      INSERT INTO "AiUserUsage" ("userId", "day", "calls", "tokens")
      SELECT ${userId}, ${day}::date, 1, ${estimate}::int
      WHERE ${c.userDailyCalls}::int >= 1 AND ${estimate}::int <= ${c.userDailyTokens}::int
      ON CONFLICT ("userId", "day") DO UPDATE
        SET "calls" = "AiUserUsage"."calls" + 1, "tokens" = "AiUserUsage"."tokens" + EXCLUDED."tokens"
        WHERE "AiUserUsage"."calls" < ${c.userDailyCalls}::int
          AND "AiUserUsage"."tokens" + EXCLUDED."tokens" <= ${c.userDailyTokens}::int
      RETURNING 1`;
    if (person.length === 0) throw new Refused(USER_LIMIT_REACHED);
    const server = await tx.$queryRaw<unknown[]>`
      INSERT INTO "AiServerUsage" ("day", "calls", "tokens")
      SELECT ${day}::date, 1, ${estimate}::int
      WHERE ${c.serverDailyCalls}::int >= 1 AND ${estimate}::int <= ${c.serverDailyTokens}::int
      ON CONFLICT ("day") DO UPDATE
        SET "calls" = "AiServerUsage"."calls" + 1, "tokens" = "AiServerUsage"."tokens" + EXCLUDED."tokens"
        WHERE "AiServerUsage"."calls" < ${c.serverDailyCalls}::int
          AND "AiServerUsage"."tokens" + EXCLUDED."tokens" <= ${c.serverDailyTokens}::int
      RETURNING 1`;
    if (server.length === 0) throw new Refused(SERVER_LIMIT_REACHED);
  });
  return { day, tokens: estimate, userId };
}

/** Corrects a reservation to what the call used, in all three counts. Never called, the estimate stands. */
export async function settleCall(db: WorkspaceDb, reserved: Reservation, used: number): Promise<void> {
  const by = Math.ceil(used) - reserved.tokens;
  // The rows in reserveCall's order, so that the two never wait on each other.
  await db.$tx(async (tx) => {
    await tx.$executeRaw`
      UPDATE "AiUsage" SET "tokens" = GREATEST(0, "tokens" + ${by}::int)
      WHERE "workspaceId" = current_workspace_id() AND "day" = ${reserved.day}::date`;
    await tx.$executeRaw`
      UPDATE "AiUserUsage" SET "tokens" = GREATEST(0, "tokens" + ${by}::int)
      WHERE "userId" = ${reserved.userId} AND "day" = ${reserved.day}::date`;
    await tx.$executeRaw`
      UPDATE "AiServerUsage" SET "tokens" = GREATEST(0, "tokens" + ${by}::int)
      WHERE "day" = ${reserved.day}::date`;
  });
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
