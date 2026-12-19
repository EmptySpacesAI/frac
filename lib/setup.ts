import { systemDb, type TenantDb, type WorkspaceDb } from "@/lib/db";
import { ALL_TARGETS, syncingSince, type SyncTarget } from "@/lib/syncWorkspace";
import { VISIBLE_TRANSACTIONS } from "@/lib/transactions";
import { invitationCutoff } from "@/lib/workspaces";
import { bankOfAccount, WISE_CLEARING_CODE } from "@/lib/accounts";
import { liveConnectionWhere } from "@/lib/apiTokens";
import { OPENING_BALANCE_CODE, type ReconciliationRow } from "@/lib/reconcile";

// How far a company has got in setting up: the Overview's checklist while the
// books are empty, what setup left undone once they aren't, and its feed status.

export type BankConnection = {
  target: SyncTarget;
  lastSyncAt: Date | null;
  /** The last attempt, and what went wrong on it (null when nothing did). */
  lastAttemptAt: Date | null;
  lastError: string | null;
};

type IdleCandidate = { id: string; code: string; name: string; type: string; isCash: boolean; isArchived?: boolean };

/**
 * The feed accounts of banks the company doesn't use: Brex Checking and Card
 * for a Meow-only company, the Wise balances for one without Wise — never
 * connected and never booked to. They stay on the chart (the sync books to
 * them the day the bank is connected); the Transactions pickers leave them
 * out, so an SVB payment isn't filed to "Brex Checking" for being first in
 * the list (S96).
 */
export async function idleFeedAccountIds(
  db: TenantDb,
  /** The unarchived accounts, when the caller has them (or is reading them): not read twice. */
  chart?: IdleCandidate[] | PromiseLike<IdleCandidate[]>
): Promise<Set<string>> {
  const [{ banks }, accounts] = await Promise.all([
    bankSyncState(db),
    chart ?? db.account.findMany({ where: { isArchived: false }, select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true } }),
  ]);
  const connected = new Set(banks.map((b) => b.target));
  const unconnected = accounts
    .filter((a) => {
      const bank = bankOfAccount(a.code, a);
      return !a.isArchived && bank !== null && !connected.has(bank);
    })
    .map((a) => a.id);
  if (unconnected.length === 0) return new Set();
  // Whether those few have a line: grouping every line in the ledger to ask
  // ran on each Transactions render (R-M65).
  const used = await db.journalLine.groupBy({ by: ["accountId"], where: { accountId: { in: unconnected } } });
  const booked = new Set(used.map((u) => u.accountId));
  return new Set(unconnected.filter((id) => !booked.has(id)));
}

/** Connected banks plus whether a sync of the workspace is running now (its lease, lib/syncWorkspace.ts). */
export async function bankSyncState(db: TenantDb): Promise<{ banks: BankConnection[]; syncing: boolean }> {
  // The token columns only to see which are set: never decrypted here (lib/settings.ts).
  const s = await db.workspaceSettings.findFirst({
    select: {
      brexUserToken: true,
      brexLastSyncAt: true,
      brexLastAttemptAt: true,
      brexLastError: true,
      meowApiKey: true,
      meowLastSyncAt: true,
      meowLastAttemptAt: true,
      meowLastError: true,
      wiseApiToken: true,
      wiseLastSyncAt: true,
      wiseLastAttemptAt: true,
      wiseLastError: true,
      rampClientSecret: true,
      rampLastSyncAt: true,
      rampLastAttemptAt: true,
      rampLastError: true,
      mercuryApiToken: true,
      mercuryLastSyncAt: true,
      mercuryLastAttemptAt: true,
      mercuryLastError: true,
      simplefinAccessUrl: true,
      simplefinLastSyncAt: true,
      simplefinLastAttemptAt: true,
      simplefinLastError: true,
      syncingSince: true,
    },
  });
  if (!s) return { banks: [], syncing: false };
  const row: Record<SyncTarget, BankConnection | null> = {
    brex: s.brexUserToken
      ? { target: "brex", lastSyncAt: s.brexLastSyncAt, lastAttemptAt: s.brexLastAttemptAt, lastError: s.brexLastError }
      : null,
    ramp: s.rampClientSecret
      ? { target: "ramp", lastSyncAt: s.rampLastSyncAt, lastAttemptAt: s.rampLastAttemptAt, lastError: s.rampLastError }
      : null,
    mercury: s.mercuryApiToken
      ? { target: "mercury", lastSyncAt: s.mercuryLastSyncAt, lastAttemptAt: s.mercuryLastAttemptAt, lastError: s.mercuryLastError }
      : null,
    meow: s.meowApiKey
      ? { target: "meow", lastSyncAt: s.meowLastSyncAt, lastAttemptAt: s.meowLastAttemptAt, lastError: s.meowLastError }
      : null,
    wise: s.wiseApiToken
      ? { target: "wise", lastSyncAt: s.wiseLastSyncAt, lastAttemptAt: s.wiseLastAttemptAt, lastError: s.wiseLastError }
      : null,
    simplefin: s.simplefinAccessUrl
      ? { target: "simplefin", lastSyncAt: s.simplefinLastSyncAt, lastAttemptAt: s.simplefinLastAttemptAt, lastError: s.simplefinLastError }
      : null,
  };
  return { banks: ALL_TARGETS.flatMap((t) => row[t] ?? []), syncing: syncingSince(s) !== null };
}

export type SetupStatus = {
  /** Accounts in the chart, archived ones left out. */
  accounts: number;
  banks: BankConnection[];
  /** Transactions a listing shows, from any source. */
  transactions: number;
  /** Assistants and tokens that can still reach the MCP endpoint. */
  assistants: number;
  /** Members besides the first. An invitation doesn't count until it's accepted (S19). */
  teammates: number;
  /** Invitations still open — sent, not yet accepted or lapsed. */
  invited: number;
};

/** What the Overview's dashboard needs of setup, once something is booked. */
export type BookedSetup = {
  banks: BankConnection[];
  syncing: boolean;
  assistants: number;
  teammates: number;
  /** Bank accounts with an opening balance booked against 3950 already. */
  openedAccountIds: Set<string>;
};

/**
 * Setup as the Overview needs it, in one call (L63): the banks read once,
 * whether anything is booked yet — the first journal entry, from a sync or by
 * hand, is the switch from checklist to dashboard — and only then the
 * checklist's own counts, which the dashboard doesn't show.
 *
 * A WorkspaceDb, not a TenantDb and an id: the token, member and invitation
 * counts go through systemDb, past row-level security, so the workspace they
 * count must be the one the rest of the queries are scoped to.
 */
export async function overviewSetup(
  db: WorkspaceDb,
  now = new Date()
): Promise<({ booked: true } & BookedSetup) | { booked: false; syncing: boolean; status: SetupStatus }> {
  const { workspaceId } = db;
  const [firstEntry, { banks, syncing }, assistants, members, openings] = await Promise.all([
    db.journalEntry.findFirst({ select: { id: true } }),
    bankSyncState(db),
    // Live ones only (lib/apiTokens.ts → liveConnectionWhere).
    systemDb.apiToken.count({ where: { workspaceId, ...liveConnectionWhere(now) } }),
    systemDb.membership.count({ where: { workspaceId } }),
    db.journalLine.findMany({
      where: { journalEntry: { lines: { some: { account: { code: OPENING_BALANCE_CODE } } } } },
      select: { accountId: true },
      distinct: ["accountId"],
    }),
  ]);
  const teammates = Math.max(0, members - 1);
  if (firstEntry) {
    return { booked: true, banks, syncing, assistants, teammates, openedAccountIds: new Set(openings.map((o) => o.accountId)) };
  }
  // Nothing booked: a new company's few rows, so a second round trip is cheap.
  const [accounts, transactions, invited] = await Promise.all([
    db.account.count({ where: { isArchived: false } }),
    db.transaction.count({ where: VISIBLE_TRANSACTIONS }),
    systemDb.invitation.count({ where: { workspaceId, createdAt: { gt: invitationCutoff(now) } } }),
  ]);
  return { booked: false, syncing, status: { accounts, banks, transactions, assistants, teammates, invited } };
}

export type SetupItem = { id: string; label: string; detail: string; href: string };

/**
 * What setup left undone, kept above the dashboard rather than lost at the
 * first entry (S90). `cashBanks`: the banks with money in the books
 * (lib/overview.ts → banks); `recon`: lib/reconcile.ts → reconciliation.
 */
export function unfinishedSetup(
  setup: BookedSetup,
  { cashBanks, recon, isOwner }: { cashBanks: number; recon: ReconciliationRow[]; isOwner: boolean }
): SetupItem[] {
  return [
    // Ramp is a card, paid from a bank — for most of our companies, one Frac
    // doesn't see yet. With no bank in the books, cash reads $0 and runway
    // "out of cash", which is the books' honest figure but not the company's.
    ...(setup.banks.some((b) => b.target === "ramp") && cashBanks === 0
      ? [{
          id: "ramp-bank",
          label: "Add the bank that pays Ramp",
          detail: "Ramp is a card: cash and runway come from the bank. Connect it, or add it and import its statement.",
          href: "/integrations",
        }]
      : []),
    // A bank no feed reports a balance for, and no statement has been matched to.
    ...recon
      .filter((r) => r.bankCents === null && !setup.openedAccountIds.has(r.accountId) && r.code !== WISE_CLEARING_CODE)
      .map((r) => ({
        id: `opening-${r.accountId}`,
        label: `Match ${r.name} to a statement`,
        detail: "Its balance on one day, from the bank — so cash starts where the bank did.",
        href: `/accounts/${r.accountId}`,
      })),
    ...(setup.assistants === 0
      ? [{ id: "ai", label: "Connect your AI", detail: "Claude, ChatGPT or Cursor, reading or keeping the books with you.", href: "/mcp" }]
      : []),
    ...(setup.teammates === 0 && isOwner
      ? [{ id: "team", label: "Invite your team", detail: "A partner, a bookkeeper, or your CPA view-only.", href: "/team" }]
      : []),
  ];
}
