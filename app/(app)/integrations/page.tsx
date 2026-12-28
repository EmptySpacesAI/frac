import { requireWorkspace } from "@/lib/auth/workspace";
import { mercuryIsLive, workspaceSettingsForDisplay } from "@/lib/settings";
import { bankOfAccount, isCashAccount, isWiseAccountCode } from "@/lib/accounts";
import { readLinks } from "@/lib/simplefinLinks";
import { mayEdit } from "@/lib/roles";
import { ALL_TARGETS, syncingSince } from "@/lib/syncWorkspace";
import { VISIBLE_TRANSACTIONS } from "@/lib/transactions";
import Connections from "./Connections";
import Reconciliation from "./Reconciliation";
import { reconciliation } from "@/lib/reconcile";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "Integrations" };

// The last four characters, and only for owners: this string reaches every
// member's browser in the RSC payload (L7). A token the key can't decrypt
// says so (S59).
function mask(s: string | null | undefined, isOwner: boolean, unreadable = false): string | null {
  if (!s) return null;
  if (unreadable) return "saved credentials can't be read — update them";
  if (!isOwner) return "••••••••";
  return `••••${s.slice(-4)}`;
}

export default async function IntegrationsPage({ searchParams }: { searchParams: Promise<{ connect?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  const { connect } = single(await searchParams);
  const isOwner = role === "OWNER";
  const [{ row: settings, unreadable }, bySource, wiseAccounts, recon, mercuryLive] = await Promise.all([
    workspaceSettingsForDisplay(db),
    // What the Transactions list shows: not deleted rows or hidden transfer
    // halves (A3-26) — per source in one grouped count (D3-13).
    db.transaction.groupBy({ by: ["source"], where: VISIBLE_TRANSACTIONS, _count: { _all: true } }),
    db.account.findMany({
      where: { isArchived: false },
      select: { id: true, code: true, name: true, type: true, isCash: true, currency: true },
      orderBy: { code: "asc" },
    }),
    reconciliation(db),
    mercuryIsLive(db),
  ]);
  const countOf = (source: string) => bySource.find((g) => g.source === source)?._count._all ?? 0;

  // Wise allocates a new account the first time it sees a currency, so show
  // which ones exist rather than leaving it to a trip through the CoA page.
  const wiseCurrencies = wiseAccounts
    .filter((a) => isWiseAccountCode(a.code))
    .map((a) => `${a.code} ${a.name}`);

  return (
    <>
    <Connections
      workspaceId={workspace.id}
      companyName={workspace.name}
      isOwner={isOwner}
      // runSync and syncAll refuse a viewer (requireRenderedWorkspace).
      canSync={mayEdit(role)}
      brex={{
        connected: !!settings.brexUserToken,
        masked: mask(settings.brexUserToken, isOwner, unreadable.includes("brexUserToken")),
        lastSyncAt: settings.brexLastSyncAt,
        lastAttemptAt: settings.brexLastAttemptAt,
        lastError: settings.brexLastError,
      }}
      meow={{
        connected: !!settings.meowApiKey,
        masked: mask(settings.meowApiKey, isOwner, unreadable.includes("meowApiKey")),
        entityId: settings.meowEntityId,
        lastSyncAt: settings.meowLastSyncAt,
        lastAttemptAt: settings.meowLastAttemptAt,
        lastError: settings.meowLastError,
      }}
      wise={{
        connected: !!settings.wiseApiToken,
        masked: mask(settings.wiseApiToken, isOwner, unreadable.includes("wiseApiToken")),
        profileId: settings.wiseProfileId,
        lastSyncAt: settings.wiseLastSyncAt,
        lastAttemptAt: settings.wiseLastAttemptAt,
        lastError: settings.wiseLastError,
        currencies: wiseCurrencies,
      }}
      ramp={{
        connected: !!settings.rampClientSecret,
        // The client ID says which developer app; the secret is never shown,
        // even masked — but whether the key can still open it is.
        masked: mask(settings.rampClientId, isOwner, unreadable.includes("rampClientSecret")),
        entityId: settings.rampEntityId,
        lastSyncAt: settings.rampLastSyncAt,
        lastAttemptAt: settings.rampLastAttemptAt,
        lastError: settings.rampLastError,
      }}
      mercury={{
        connected: !!settings.mercuryApiToken,
        masked: mask(settings.mercuryApiToken, isOwner, unreadable.includes("mercuryApiToken")),
        lastSyncAt: settings.mercuryLastSyncAt,
        lastAttemptAt: settings.mercuryLastAttemptAt,
        lastError: settings.mercuryLastError,
      }}
      simplefin={{
        connected: !!settings.simplefinAccessUrl,
        // The credential is a whole URL; its last characters say nothing.
        masked: unreadable.includes("simplefinAccessUrl") ? "saved connection can't be read — connect again" : "SimpleFIN Bridge",
        lastSyncAt: settings.simplefinLastSyncAt,
        lastAttemptAt: settings.simplefinLastAttemptAt,
        lastError: settings.simplefinLastError,
        accounts: Object.entries(readLinks(settings.simplefinAccounts)).map(([key, l]) => ({ key, ...l })),
        bankAccounts: wiseAccounts
          // As saveSimplefinLinks refuses them: another feed's account (Mercury's
          // 1070 connected or not), and a Mercury-named one while Mercury's own feed runs.
          .filter(
            (a) =>
              a.type === "ASSET" &&
              isCashAccount(a) &&
              (a.currency || "USD").toUpperCase() === "USD" &&
              bankOfAccount(a.code, a) === null &&
              !(mercuryLive && /\bmercury\b/i.test(a.name))
          )
          .map((a) => ({ id: a.id, code: a.code, name: a.name })),
      }}
      stats={{
        brexCard: countOf("BREX_CARD"),
        brexCash: countOf("BREX_CASH"),
        meow: countOf("MEOW_CHECKING"),
        mercury: countOf("MERCURY_CHECKING"),
        mercuryCard: countOf("MERCURY_CARD"),
        wise: countOf("WISE_BALANCE"),
        simplefin: countOf("SIMPLEFIN"),
        rampCard: countOf("RAMP_CARD"),
        rampPayments: countOf("RAMP_PAYMENT"),
      }}
      connect={ALL_TARGETS.find((t) => t === connect)}
      syncing={syncingSince(settings) !== null}
      syncFinishedAt={settings.syncFinishedAt}
    />
    <Reconciliation workspaceId={workspace.id} rows={recon} canEdit={mayEdit(role)} />
    </>
  );
}
