import type { Prisma } from "@prisma/client";
import type { TenantDb } from "@/lib/db";

// Which of the company's bank accounts each SimpleFIN account feeds: the
// links kept on WorkspaceSettings.simplefinAccounts (lib/syncSimplefin.ts
// writes them). Here on their own, importing nothing of the sync, so the
// ledger's own rules (lib/accountEdits.ts, lib/journalEdits.ts,
// lib/categorize) can ask whether an account is a connected bank without
// pulling the feeds in behind them.

/** What the company decided about one SimpleFIN account. */
type SimplefinLink = {
  /** The account's name at the bank, and the bank's, as the bridge last gave them. */
  name: string;
  bank: string;
  currency: string;
  /** The ledger account its rows book onto; null when it isn't imported. */
  accountId: string | null;
  /** Someone chose: an account, or not to import it. Until then it waits on Integrations. */
  decided: boolean;
  /**
   * Where this account's rows are still owed from, when a pull moved the
   * cursor on without them (its bank didn't answer, or its ledger account was
   * archived): an ISO instant, or "start" for its whole history. Absent when
   * nothing is owed (lib/syncSimplefin.ts → owedAfter).
   */
  owedFrom?: string;
};
export type SimplefinLinks = Record<string, SimplefinLink>;

export function readLinks(json: Prisma.JsonValue | null | undefined): SimplefinLinks {
  const out: SimplefinLinks = {};
  if (!json || typeof json !== "object" || Array.isArray(json)) return out;
  for (const [key, v] of Object.entries(json)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const l = v as Record<string, unknown>;
    out[key] = {
      name: typeof l.name === "string" ? l.name : "",
      bank: typeof l.bank === "string" ? l.bank : "",
      currency: typeof l.currency === "string" ? l.currency : "USD",
      accountId: typeof l.accountId === "string" && l.accountId ? l.accountId : null,
      decided: l.decided === true,
      ...(typeof l.owedFrom === "string" && l.owedFrom ? { owedFrom: l.owedFrom } : {}),
    };
  }
  return out;
}

/** Whether SimpleFIN is connected and an account of its feeds this one, booked anything yet or not. */
export async function simplefinFeeds(db: TenantDb, accountId: string): Promise<boolean> {
  const s = await db.workspaceSettings.findFirst({ select: { simplefinAccessUrl: true, simplefinAccounts: true } });
  return !!s?.simplefinAccessUrl && Object.values(readLinks(s.simplefinAccounts)).some((l) => l.accountId === accountId);
}
