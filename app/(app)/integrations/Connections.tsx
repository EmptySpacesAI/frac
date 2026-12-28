"use client";

import { BRAND } from "@/lib/brand";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import SyncWatcher from "@/components/SyncWatcher";
import {
  CircleAlert,
  CircleCheck,
  KeyRound,
  Link2,
  Lock,
  MoreHorizontal,
  RefreshCw,
  TriangleAlert,
  Unplug,
  X,
} from "lucide-react";
import { formatDateTime } from "@/lib/period";
import { runAction } from "@/lib/runAction";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import PageHeader from "@/components/PageHeader";
import BankLogo, { BANK_LABEL } from "@/components/BankLogo";
import SimplefinAccounts, { type SimplefinAccountRow } from "./SimplefinAccounts";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  saveBrexToken,
  disconnectBrex,
  saveMeowKey,
  disconnectMeow,
  saveWiseToken,
  disconnectWise,
  saveRampCredentials,
  disconnectRamp,
  saveMercuryToken,
  disconnectMercury,
  saveSimplefinToken,
  disconnectSimplefin,
  runSync,
  syncAll,
  type SyncTarget,
} from "./actions";

type Connection = {
  connected: boolean;
  masked: string | null;
  lastSyncAt: Date | null;
  /** The last sync attempt and what went wrong on it, kept by lib/syncWorkspace.ts (S46). */
  lastAttemptAt: Date | null;
  lastError: string | null;
};

type Props = {
  // The workspace this page was rendered for; every action checks it.
  workspaceId: string;
  companyName: string;
  // Connecting and disconnecting are owner-only (the server refuses too); a
  // member sees the state and can sync; a viewer only sees it.
  isOwner: boolean;
  canSync: boolean;
  brex: Connection;
  meow: Connection & { entityId: string | null };
  wise: Connection & { profileId: string | null; currencies: string[] };
  ramp: Connection & { entityId: string | null };
  mercury: Connection;
  simplefin: Connection & { accounts: SimplefinAccountRow[]; bankAccounts: Array<{ id: string; code: string; name: string }> };
  // Imported-transaction counts, shown on each provider's row.
  stats: {
    brexCard: number;
    brexCash: number;
    meow: number;
    mercury: number;
    mercuryCard: number;
    wise: number;
    simplefin: number;
    rampCard: number;
    rampPayments: number;
  };
  // ?connect=brex — the Overview's bank tiles: open that provider's connect
  // dialog straight away, when it isn't connected and the viewer may connect.
  connect?: SyncTarget;
  /** A sync of this company is running now (its lease), started from anywhere. */
  syncing: boolean;
  /** When the company's last sync finished, whichever banks it ran. */
  syncFinishedAt: Date | null;
};

/** What a pending action is doing, so only its own button says so. */
type PendingTarget = SyncTarget | "all";

/**
 * ok   — it worked (auto-dismisses).
 * warn — it ran but some items reported errors.
 * err  — the action itself failed.
 */
type MsgKind = "ok" | "warn" | "err";

/** Short human summary of one provider's sync, plus its errors. */
function summarize(r: {
  brex?: { cardCreated: number; cashCreated: number; pendingCreated: number; pendingUpdated: number; errors: string[] };
  meow?: { created: number; errors: string[] };
  mercury?: { created: number; card: number; errors: string[] };
  wise?: { created: number; accountsCreated: string[]; errors: string[] };
  ramp?: { created: number; payments: number; paymentsRemoved: number; errors: string[] };
  simplefin?: { created: number; errors: string[]; rested?: boolean };
}): { text: string; errors: string[] } {
  if (r.brex) {
    const { cardCreated, cashCreated, pendingCreated, pendingUpdated, errors } = r.brex;
    let text = `Brex: ${cardCreated + cashCreated} new`;
    const pending = pendingCreated + pendingUpdated;
    if (pending) text += ` · ${pending} pending`;
    return { text, errors };
  }
  if (r.meow) return { text: `Meow: ${r.meow.created} new`, errors: r.meow.errors };
  if (r.simplefin) {
    // SimpleFIN allows a couple of dozen requests a day; a sync within the hour asks it nothing.
    if (r.simplefin.rested) return { text: "SimpleFIN: asked within the last hour, so not again yet. Its banks update about once a day.", errors: [] };
    return { text: `SimpleFIN: ${r.simplefin.created} new`, errors: r.simplefin.errors };
  }
  if (r.mercury) {
    const { created, card, errors } = r.mercury;
    return { text: `Mercury: ${created} new${card ? ` · ${card} on the IO card` : ""}`, errors };
  }
  if (r.ramp) {
    const { created, payments, paymentsRemoved, errors } = r.ramp;
    let text = `Ramp: ${created} new`;
    if (payments) text += ` · ${payments} card ${payments === 1 ? "payment" : "payments"}`;
    if (paymentsRemoved) text += ` · ${paymentsRemoved} failed ${paymentsRemoved === 1 ? "payment" : "payments"} taken out`;
    return { text, errors };
  }
  if (r.wise) {
    const { created, accountsCreated, errors } = r.wise;
    let text = `Wise: ${created} new`;
    // A new currency means a new account in the chart of accounts — worth
    // saying out loud rather than letting it appear silently.
    if (accountsCreated.length) text += ` · added ${accountsCreated.join(", ")}`;
    return { text, errors };
  }
  return { text: "Nothing to sync.", errors: [] };
}

export default function Connections({
  workspaceId,
  companyName,
  isOwner,
  canSync,
  brex,
  meow,
  wise,
  ramp,
  mercury,
  simplefin,
  stats,
  connect,
  syncing,
  syncFinishedAt,
}: Props) {
  const [pending, start] = useTransition();
  const router = useRouter();
  // A background sync this page started (a first import, or one that outlasted
  // the request): watch until that bank's own attempt newer than it shows up —
  // for Sync all, every connected bank's — since the lease may not be claimed
  // yet when the page first re-renders. Another bank's attempt in the same
  // minute (the cron, a sync just before) is not this one's. `since` is a
  // minute back: the attempt time is the server's clock, which can trail
  // this one (S21 re-sweep). Sync all is also done once a sync has finished
  // since: a bank that had nothing to ask (SimpleFIN within its hour) records
  // no attempt, and by the time Sync all answers "still importing" its lease
  // has long been claimed.
  const [watching, setWatching] = useState<{ since: number; target: PendingTarget } | null>(null);
  const watch = (target: PendingTarget) => setWatching({ since: Date.now() - 60_000, target });
  const conns = { brex, ramp, mercury, meow, wise, simplefin };
  const attemptOf = (c: Connection) => (c.lastAttemptAt ? new Date(c.lastAttemptAt).getTime() : 0);
  const watchedAttempt =
    watching === null
      ? 0
      : watching.target === "all"
        ? Math.min(...Object.values(conns).filter((c) => c.connected).map(attemptOf))
        : attemptOf(conns[watching.target]);
  const finishedAt = syncFinishedAt ? new Date(syncFinishedAt).getTime() : 0;
  useEffect(() => {
    if (watching === null || syncing) return;
    if (watchedAttempt >= watching.since || (watching.target === "all" && finishedAt >= watching.since)) setWatching(null);
  }, [watching, syncing, watchedAttempt, finishedAt]);
  // Give up watching after the lease's own 15 minutes.
  useEffect(() => {
    if (watching === null) return;
    const t = setTimeout(() => setWatching(null), 15 * 60_000);
    return () => clearTimeout(t);
  }, [watching]);
  const importing = syncing || watching !== null;
  const [pendingTarget, setPendingTarget] = useState<PendingTarget | null>(null);
  // The provider each dialog is about, and whether it was connected when the
  // dialog opened. Kept once the dialog closes, so its title doesn't change
  // while it animates away; `open` is whether it's up. The credential form
  // remounts (`key`) on each open, to start from scratch.
  const [credential, setCredential] = useState<{
    target: SyncTarget;
    connected: boolean;
    open: boolean;
    key: number;
  } | null>(() =>
    connect && isOwner && !{ brex, meow, wise, ramp, mercury, simplefin }[connect].connected
      ? { target: connect, connected: false, open: true, key: 1 }
      : null
  );
  const [disconnecting, setDisconnecting] = useState<{ target: SyncTarget; open: boolean } | null>(null);
  const [msg, setMsg] = useState<{ kind: MsgKind; text: string; details?: string[] } | null>(
    null
  );

  // The auto-dismiss timer is kept so a later warning cancels it — before,
  // "Connected to Brex." followed by a sync warning wiped the warning six
  // seconds later (M44).
  const dismiss = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (dismiss.current) clearTimeout(dismiss.current); }, []);
  function flash(kind: MsgKind, text: string, details?: string[]) {
    if (dismiss.current) clearTimeout(dismiss.current);
    dismiss.current = null;
    setMsg({ kind, text, details });
    // Auto-dismiss successes; leave errors up so they can be read and acted on.
    if (kind === "ok") dismiss.current = setTimeout(() => setMsg(null), 6000);
  }

  // Every action revalidates the page, so its response already carries the
  // fresh tree — no router.refresh() (M37). A throw becomes an error message
  // rather than an error boundary (M13).
  function disconnect(target: SyncTarget) {
    setMsg(null);
    setPendingTarget(target);
    start(async () => {
      try {
        const r = await runAction(
          () =>
            target === "brex"
              ? disconnectBrex(workspaceId)
              : target === "ramp"
                ? disconnectRamp(workspaceId)
                : target === "mercury"
                  ? disconnectMercury(workspaceId)
                  : target === "meow"
                    ? disconnectMeow(workspaceId)
                    : target === "simplefin"
                      ? disconnectSimplefin(workspaceId)
                      : disconnectWise(workspaceId),
          { quiet: true }
        );
        if (!r.ok) return flash("err", r.error);
        // Brex's pending charges leave with it; one that couldn't is said.
        if ("warning" in r && typeof r.warning === "string") return flash("warn", `Disconnected from ${BANK_LABEL[target]}.`, [r.warning]);
        flash("ok", `Disconnected from ${BANK_LABEL[target]}.`);
      } finally {
        setPendingTarget(null);
      }
    });
  }

  function syncProvider(target: SyncTarget) {
    setMsg(null);
    setPendingTarget(target);
    start(async () => {
      try {
        const r = await runAction(() => runSync(workspaceId, target), { quiet: true });
        if (!r.ok) return flash("err", r.error);
        if (r.background) {
          watch(target);
          router.refresh();
          return flash("ok", `Still importing from ${BANK_LABEL[target]} — this page updates when it's done.`);
        }
        const { text, errors: feedErrors } = summarize(r.result);
        const errors = r.result.finishError ? [...feedErrors, `After the feed: ${r.result.finishError}`] : feedErrors;
        const full =
          text +
          (r.result.transfersPaired ? ` · ${r.result.transfersPaired} transfers paired` : "") +
          (r.result.recategorized ? ` · ${r.result.recategorized} categorised` : "") +
          (errors.length ? ` · ${errors.length} ${errors.length === 1 ? "error" : "errors"}` : "");
        flash(errors.length ? "warn" : "ok", full, errors.length ? errors : undefined);
      } finally {
        setPendingTarget(null);
      }
    });
  }

  function syncEverything() {
    setMsg(null);
    setPendingTarget("all");
    start(async () => {
      try {
        const r = await runAction(() => syncAll(workspaceId), { quiet: true });
        if (!r.ok) return flash("err", r.error);
        if (r.background) {
          watch("all");
          router.refresh();
          return flash("ok", "Still importing — this page updates when it's done.");
        }
        const parts: string[] = [];
        const details: string[] = [];
        for (const { target, result } of r.result.ran) {
          const { text, errors } = summarize(result);
          parts.push(text);
          // Prefix each error with its provider — in a combined run the message
          // alone doesn't say which feed it came from.
          for (const e of errors) details.push(`${BANK_LABEL[target]}: ${e}`);
        }
        // A provider that threw outright is a different failure from a sync
        // that ran and reported errors, so keep the two visually distinct.
        for (const f of r.result.failed) {
          parts.push(`${BANK_LABEL[f.target]}: failed`);
          details.push(`${BANK_LABEL[f.target]}: ${f.error}`);
        }
        if (r.result.transfersPaired) parts.push(`${r.result.transfersPaired} transfers paired`);
        if (r.result.recategorized) parts.push(`${r.result.recategorized} categorised`);
        if (r.result.finishError) details.push(`After the feeds: ${r.result.finishError}`);
        if (r.result.skipped.length) {
          parts.push(
            `${r.result.skipped.map((t) => BANK_LABEL[t]).join(", ")} not connected`
          );
        }
        const kind: MsgKind = r.result.failed.length ? "err" : details.length ? "warn" : "ok";
        flash(kind, parts.join(" · "), details.length ? details : undefined);
      } finally {
        setPendingTarget(null);
      }
    });
  }

  // Neither dialog has a Trigger of its own to hand focus back to; it goes
  // back to the row's button that opened it.
  const focus = useFocusReturn();

  // Done with the parameter once the dialog is up: a reload shouldn't reopen
  // it. Nothing on this page opened the dialog, so on close focus goes to the
  // provider's own Connect button.
  useEffect(() => {
    if (!connect) return;
    window.history.replaceState(null, "", "/integrations");
    focus.remember(document.querySelector<HTMLElement>(`[data-connect="${connect}"]`));
  }, [connect, focus]);

  function openCredential(target: SyncTarget, from: HTMLElement | null) {
    // What the page said about an earlier action isn't about this one.
    setMsg(null);
    focus.remember(from);
    const connected = conns[target].connected;
    setCredential((c) => ({ target, connected, open: true, key: (c?.key ?? 0) + 1 }));
  }

  const anyConnected = Object.values(conns).some((c) => c.connected);
  const syncingAll = pending && pendingTarget === "all";

  const rows: ProviderRow[] = [
    {
      target: "brex",
      blurb: "Card and cash transactions",
      conn: brex,
      credentialExtra: null,
      tags: [],
      txns: stats.brexCard + stats.brexCash,
      txnDetail: `${stats.brexCard} card · ${stats.brexCash} cash`,
    },
    {
      target: "ramp",
      blurb: "Card charges, refunds, cashback and card payments",
      conn: ramp,
      credentialExtra: ramp.entityId ? `Entity ${ramp.entityId}` : null,
      tags: [],
      txns: stats.rampCard + stats.rampPayments,
      txnDetail: `${stats.rampCard} card · ${stats.rampPayments} payments`,
    },
    {
      target: "mercury",
      blurb: "Checking, savings and the IO card",
      conn: mercury,
      credentialExtra: null,
      tags: [],
      txns: stats.mercury + stats.mercuryCard,
      txnDetail: stats.mercuryCard ? `${stats.mercury} checking · ${stats.mercuryCard} IO card` : null,
    },
    {
      target: "meow",
      blurb: "Deposit-account transactions",
      conn: meow,
      credentialExtra: meow.entityId ? `Entity ${meow.entityId}` : null,
      tags: [],
      txns: stats.meow,
      txnDetail: null,
    },
    {
      target: "wise",
      blurb: "Balance statements, one account per currency",
      conn: wise,
      credentialExtra: wise.profileId ? `Profile ${wise.profileId}` : null,
      tags: wise.currencies,
      txns: stats.wise,
      txnDetail: null,
    },
    {
      target: "simplefin",
      blurb: "Any other US bank, through SimpleFIN Bridge. You pay SimpleFIN $15 a year; nothing to us",
      conn: simplefin,
      credentialExtra: simplefin.accounts.length
        ? `${simplefin.accounts.filter((a) => a.accountId).length} of ${simplefin.accounts.length} accounts importing`
        : null,
      tags: [],
      txns: stats.simplefin,
      txnDetail: null,
    },
  ];

  return (
    <div>
      <SyncWatcher active={importing} running={syncing} workspaceId={workspaceId} />
      <PageHeader
        title="Integrations"
        subtitle={`Bank feeds for ${companyName}. Synced every 12 hours, or whenever you press Sync.`}
        actions={
          // aria-disabled while busy: a disabled button drops the focus it has
          // (R-M60). With no bank connected it stays reachable and says so,
          // where a disabled one is skipped by Tab with no reason given.
          <Button
            onClick={() => {
              if (pending || importing) return;
              if (!anyConnected) return flash("err", "No bank is connected yet. Connect one below, then sync.");
              syncEverything();
            }}
            aria-disabled={pending || importing || !anyConnected}
          >
            {syncingAll ? <Spinner /> : <RefreshCw />}
            {syncingAll ? "Syncing…" : "Sync all"}
          </Button>
        }
      />

      {msg && <Notice msg={msg} onDismiss={() => setMsg(null)} />}

      <Card className="gap-0 divide-y overflow-hidden py-0">
        {rows.map((row) => (
          <ProviderRowView
            key={row.target}
            row={row}
            isOwner={isOwner}
            pending={pending}
            importing={importing}
            pendingTarget={pendingTarget}
            onSync={() => syncProvider(row.target)}
            onEdit={(from) => openCredential(row.target, from)}
            onDisconnect={(from) => {
              focus.remember(from);
              setDisconnecting({ target: row.target, open: true });
            }}
          />
        ))}
      </Card>

      {simplefin.connected && simplefin.accounts.length > 0 && (
        <SimplefinAccounts
          workspaceId={workspaceId}
          isOwner={isOwner}
          accounts={simplefin.accounts}
          bankAccounts={simplefin.bankAccounts}
          onLinked={() => watch("simplefin")}
        />
      )}

      <div className="mt-3 space-y-1.5 text-xs text-muted-foreground">
        <p className="flex items-center gap-1.5">
          <Lock className="size-3 shrink-0" aria-hidden />
          Credentials are stored encrypted, and every sync is read-only.
          {!isOwner &&
            (canSync
              ? " An owner connects and disconnects banks; you can sync them."
              : " An owner connects and disconnects banks; owners and members sync them.")}
        </p>
        {ramp.connected && (
          <p>
            Ramp: each card payment is booked against 1095 Ramp Payments Clearing and matched to
            the bank that paid it once that bank is connected. Until then the clearing shows what
            has been paid from a bank {BRAND.name} doesn&rsquo;t see.
          </p>
        )}
        {mercury.connected && (
          <p>
            Mercury: checking and savings book to 1070 Mercury Checking, and a move between them is
            matched as a transfer. The IO card&rsquo;s charges book one by one onto 2020 Mercury IO
            Card, and its autopay from checking pays it down. Money swept to Mercury Treasury books
            to 1200 Treasury &amp; Money Market.
          </p>
        )}
        {simplefin.connected && (
          <p>
            SimpleFIN: a bank gives it about 90 days of history. For the years before, import the
            bank&rsquo;s statement files onto the same account; the two never book a day twice.
          </p>
        )}
        {wise.connected && (
          <p>
            Wise: each currency gets its own account in the 1030–1069 range, created on first
            sync. Entries are booked in USD at Wise&rsquo;s rate for the transaction date; the
            ledger also shows the original amount.
          </p>
        )}
      </div>

      {credential && (
        <CredentialDialog
          key={credential.key}
          workspaceId={workspaceId}
          target={credential.target}
          open={credential.open}
          connected={credential.connected}
          // An update keeps the optional identifiers unless they're changed:
          // left blank, Meow would fall back to the key's default entity and
          // Wise would re-detect the profile.
          initial={{
            entityId: (credential.target === "ramp" ? ramp.entityId : meow.entityId) ?? "",
            profileId: wise.profileId ?? "",
          }}
          onClose={() => setCredential((c) => c && { ...c, open: false })}
          onCloseAutoFocus={focus.restore}
          onSaved={(target, wasConnected) => {
            // Saving starts an import of what's new (all of it, the first
            // time) in the background; watch for it to land.
            watch(target);
            flash(
              "ok",
              wasConnected
                ? `${BANK_LABEL[target]} credentials updated — syncing now.`
                : `Connected to ${BANK_LABEL[target]} — importing your history. This page updates as it lands.`
            );
          }}
        />
      )}

      <AlertDialog
        open={disconnecting?.open ?? false}
        onOpenChange={(open) => !open && setDisconnecting((d) => d && { ...d, open: false })}
      >
        <AlertDialogContent onCloseAutoFocus={focus.restore}>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {disconnecting && BANK_LABEL[disconnecting.target]}?</AlertDialogTitle>
            <AlertDialogDescription>
              Existing transactions stay; future syncs stop.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => disconnecting && disconnect(disconnecting.target)}
            >
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/**
 * What the last action said. Dismissing it takes its button off the page, so
 * focus goes on to the main column rather than dropping to <body> (R-M60).
 */
function Notice({ msg, onDismiss }: { msg: { kind: MsgKind; text: string; details?: string[] }; onDismiss: () => void }) {
  const fallback = useFocusFallback();
  return (
    <Alert
      className="mb-4"
      variant={msg.kind === "ok" ? "positive" : msg.kind === "warn" ? "warning" : "destructive"}
    >
      {msg.kind === "ok" ? <CircleCheck /> : msg.kind === "warn" ? <TriangleAlert /> : <CircleAlert />}
      <AlertTitle>{msg.text}</AlertTitle>
      {msg.details && msg.details.length > 0 && (
        <AlertDescription>
          <ul className="mt-1 space-y-1">
            {msg.details.map((d, i) => (
              <li key={i} className="font-mono text-xs wrap-break-word">
                {d}
              </li>
            ))}
          </ul>
        </AlertDescription>
      )}
      <AlertAction>
        <Button ref={fallback} variant="ghost" size="icon-xs" onClick={onDismiss} aria-label="Dismiss">
          <X />
        </Button>
      </AlertAction>
    </Alert>
  );
}

/**
 * A connected feed's options. While anything is pending its items are off,
 * not its trigger: a disabled trigger can't take back the focus its dialog
 * returns (R-M60). Disconnect takes the menu off the row; focus goes on to the
 * Connect button that replaces it.
 */
function ConnectionMenu({
  target,
  pending,
  onEdit,
  onDisconnect,
}: {
  target: SyncTarget;
  pending: boolean;
  onEdit: (from: HTMLElement | null) => void;
  onDisconnect: (from: HTMLElement | null) => void;
}) {
  // The menu's items are gone by the time a dialog closes; its trigger isn't.
  const trigger = useRef<HTMLButtonElement | null>(null);
  const fallback = useFocusFallback(() => document.querySelector<HTMLElement>(`[data-connect="${target}"]`));
  const ref = useCallback(
    (node: HTMLButtonElement | null) => {
      trigger.current = node;
      return fallback(node);
    },
    [fallback]
  );
  return (
    // modal={false}: the menu hands off to a dialog, and a modal menu can
    // leave the page unclickable once that dialog closes.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={ref} variant="ghost" size="icon" aria-label={`${BANK_LABEL[target]} options`}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem disabled={pending} onSelect={() => onEdit(trigger.current)}>
          <KeyRound />
          Update credentials
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" disabled={pending} onSelect={() => onDisconnect(trigger.current)}>
          <Unplug />
          Disconnect
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ProviderRow = {
  target: SyncTarget;
  blurb: string;
  conn: Connection;
  /** Identifier that qualifies the credential — Meow's entity, Wise's profile. */
  credentialExtra: string | null;
  /** What the credential reaches (Wise's currency accounts). */
  tags: string[];
  txns: number;
  /** Breakdown under the transaction count, when one provider feeds two accounts. */
  txnDetail: string | null;
};

function ProviderRowView({
  row,
  isOwner,
  pending,
  importing,
  pendingTarget,
  onSync,
  onEdit,
  onDisconnect,
}: {
  row: ProviderRow;
  isOwner: boolean;
  pending: boolean;
  /** A sync is running in the background; Sync waits for it. */
  importing: boolean;
  pendingTarget: PendingTarget | null;
  onSync: () => void;
  /** Each takes the button to hand focus back to when its dialog closes. */
  onEdit: (from: HTMLElement | null) => void;
  onDisconnect: (from: HTMLElement | null) => void;
}) {
  const { target, blurb, conn, credentialExtra, tags, txns, txnDetail } = row;
  // "Sync all" should show every connected row as busy, not just one.
  const busy = pending && (pendingTarget === target || pendingTarget === "all");

  return (
    <div className="flex flex-col gap-4 p-5 md:flex-row md:items-center md:gap-6">
      <div className="flex min-w-0 flex-1 items-start gap-4">
        <BankLogo target={target} className="size-10" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-medium">{BANK_LABEL[target]}</h2>
            <StatusBadge ok={conn.connected} />
            {conn.connected && importing && (
              <Badge variant="outline" className="gap-1 font-normal">
                <Spinner className="size-3" />
                Syncing
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">{blurb}</p>
          {conn.connected && conn.lastError && (
            // What went wrong last time, whoever started that sync — the
            // schedule included (S46). Cleared by the next clean sync.
            <p className="mt-1 flex items-start gap-1.5 text-sm text-negative">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                {conn.lastAttemptAt && <>Last sync, {formatDateTime(new Date(conn.lastAttemptAt))}: </>}
                {conn.lastError}
              </span>
            </p>
          )}
          {conn.connected && (
            <p className="mt-1 text-xs text-muted-foreground">
              {conn.masked}
              {credentialExtra && ` · ${credentialExtra}`}
            </p>
          )}
          {conn.connected && tags.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {tags.map((t) => (
                <Badge key={t} variant="outline" className="font-normal text-muted-foreground">
                  {t}
                </Badge>
              ))}
            </div>
          )}
        </div>
      </div>

      {(conn.connected || txns > 0) && (
        // Fixed columns, so the figures line up from one provider to the next;
        // under md they sit under the name, past the logo. A disconnected
        // provider's transactions stay, so their count does too.
        <dl className="grid shrink-0 grid-cols-2 gap-x-8 gap-y-1 pl-14 text-sm md:grid-cols-[6rem_13rem] md:pl-0">
          <div>
            <dt className="text-xs text-muted-foreground">Transactions</dt>
            <dd className="mt-0.5">
              {txns.toLocaleString("en-US")}
              {txnDetail && txns > 0 && (
                <span className="block text-xs whitespace-nowrap text-muted-foreground">{txnDetail}</span>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Last sync</dt>
            <dd className="mt-0.5 md:whitespace-nowrap">
              {!conn.connected ? "—" : conn.lastSyncAt ? formatDateTime(new Date(conn.lastSyncAt)) : "Never"}
            </dd>
          </div>
        </dl>
      )}

      <div className="flex shrink-0 items-center gap-2 pl-14 md:w-36 md:justify-end md:pl-0">
        {conn.connected ? (
          <>
            {isOwner && <ConnectionMenu target={target} pending={pending} onEdit={onEdit} onDisconnect={onDisconnect} />}
            <Button
              variant="outline"
              onClick={() => !(pending || importing) && onSync()}
              aria-disabled={pending || importing}
              aria-label={`${busy ? "Syncing" : "Sync"} ${BANK_LABEL[target]}`}
            >
              {busy ? <Spinner /> : <RefreshCw />}
              {busy ? "Syncing…" : "Sync"}
            </Button>
          </>
        ) : isOwner ? (
          <Button
            data-connect={target}
            onClick={(e) => !pending && onEdit(e.currentTarget)}
            aria-disabled={pending}
            aria-label={`Connect ${BANK_LABEL[target]}`}
          >
            <Link2 />
            Connect
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">An owner can connect {BANK_LABEL[target]}.</span>
        )}
      </div>
    </div>
  );
}

type CredentialField = {
  key: string;
  label: string;
  placeholder: string;
  hint: string;
  type: "text" | "password";
  required: boolean;
};

// What each provider asks for, and where in its dashboard to find it.
const FIELDS: Record<SyncTarget, CredentialField[]> = {
  brex: [
    {
      key: "token",
      label: "User token",
      placeholder: "brex_user_…",
      hint: "Brex Dashboard → Developer → User tokens. Scopes: accounts:read, transactions:read, and expenses.card.readonly (required to sync pending card charges).",
      type: "password",
      required: true,
    },
  ],
  mercury: [
    {
      key: "token",
      label: "API token",
      placeholder: "secret-token:mercury_production_…",
      hint: `Mercury → Settings → Tokens → Create an API token, type Read Only (an admin can). Read Only needs no IP whitelist; ${BRAND.name} can't use a Read and Write one.`,
      type: "password",
      required: true,
    },
  ],
  meow: [
    {
      key: "apiKey",
      label: "API key",
      placeholder: "mk_…",
      hint: "Meow Dashboard → Developer → Create entity API key. Read-only scopes: accounts:read, accounts:transactions, accounts:balances. Do not grant any transfers:* scopes.",
      type: "password",
      required: true,
    },
    {
      key: "entityId",
      label: "Entity ID (optional)",
      placeholder: "",
      // A hint, not a placeholder: read with the field, and still there once typed in (R-L90).
      hint: "Only if your key has multi-entity access: the entity whose accounts these books are for.",
      type: "text",
      required: false,
    },
  ],
  ramp: [
    {
      key: "clientId",
      label: "Client ID",
      placeholder: "ramp_id_…",
      hint: "Ramp → Company → Developer → Create new app, with the Client Credentials grant type.",
      type: "text",
      required: true,
    },
    {
      key: "clientSecret",
      label: "Client secret",
      placeholder: "ramp_sec_…",
      hint: "Scopes, read-only: transactions:read, transfers:read, cashbacks:read, bank_accounts:read, entities:read. Don't grant any :write scope.",
      type: "password",
      required: true,
    },
    {
      key: "entityId",
      label: "Entity ID (optional)",
      placeholder: "",
      hint: "Only if your Ramp business has several entities: the one whose cards these books are for.",
      type: "text",
      required: false,
    },
  ],
  simplefin: [
    {
      key: "token",
      label: "Setup token",
      placeholder: "aHR0cHM6Ly9…",
      hint: "At bridge.simplefin.org: sign up, link your banks, then Apps → New connection gives a setup token. It works once; to reconnect, make a new one.",
      type: "password",
      required: true,
    },
  ],
  wise: [
    {
      key: "token",
      label: "API token",
      placeholder: "Personal API token",
      hint: "Wise → Your Account → Connect and manage apps → API tokens. Statements over API need a US/CA/AU/NZ/SG/MY-registered account; a 403 means SCA is required instead.",
      type: "password",
      required: true,
    },
    {
      key: "profileId",
      label: "Profile ID (optional)",
      placeholder: "Auto-detected from your business profile",
      hint: "",
      type: "text",
      required: false,
    },
  ],
};

/**
 * Connect a provider, or replace a connected one's credentials — the save
 * actions do either. Remounted on each open, so the secret fields start empty.
 */
function CredentialDialog({
  workspaceId,
  target,
  open,
  connected,
  initial,
  onClose,
  onCloseAutoFocus,
  onSaved,
}: {
  workspaceId: string;
  target: SyncTarget;
  open: boolean;
  connected: boolean;
  /** The optional fields' saved values, filled in when updating. */
  initial: Record<string, string>;
  onClose: () => void;
  onCloseAutoFocus: (e: Event) => void;
  onSaved: (target: SyncTarget, wasConnected: boolean) => void;
}) {
  const fields = FIELDS[target];
  const [values, setValues] = useState<Record<string, string>>(() =>
    connected ? Object.fromEntries(fields.filter((f) => !f.required).map((f) => [f.key, initial[f.key] ?? ""])) : {}
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    const v = (k: string) => values[k] ?? "";
    start(async () => {
      const r = await runAction(
        () =>
          target === "brex"
            ? saveBrexToken(workspaceId, { token: v("token") })
            : target === "ramp"
              ? saveRampCredentials(workspaceId, {
                  clientId: v("clientId"),
                  clientSecret: v("clientSecret"),
                  entityId: v("entityId"),
                })
              : target === "mercury"
                ? saveMercuryToken(workspaceId, { token: v("token") })
                : target === "meow"
                  ? saveMeowKey(workspaceId, { apiKey: v("apiKey"), entityId: v("entityId") })
                  : target === "simplefin"
                    ? saveSimplefinToken(workspaceId, { token: v("token") })
                    : saveWiseToken(workspaceId, { token: v("token"), profileId: v("profileId") }),
        { quiet: true }
      );
      // Shown here, beside the token that was refused, rather than on the page
      // behind the dialog.
      if (!r.ok) return setError(r.error);
      onSaved(target, connected);
      onClose();
    });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !pending && onClose()}>
      <DialogContent className="sm:max-w-lg" onCloseAutoFocus={onCloseAutoFocus}>
        <form onSubmit={submit} className="contents">
          <DialogHeader>
            <div className="flex items-center gap-3">
              <BankLogo target={target} className="size-8" />
              <DialogTitle>
                {connected ? `Update ${BANK_LABEL[target]} credentials` : `Connect ${BANK_LABEL[target]}`}
              </DialogTitle>
            </div>
            <DialogDescription>
              {!connected
                ? "It is checked with the bank before it is saved, and stored encrypted. Syncs only ever read."
                : target === "mercury" || target === "ramp"
                  ? "For the same account: the new credential replaces the old one and syncing carries on from the last sync. To switch to another account, disconnect first."
                  : "For the same account: the new credential replaces the old one, and the next sync reads the bank's history again from the start. Nothing already booked is booked twice. To switch to another account, disconnect first."}
            </DialogDescription>
          </DialogHeader>

          <FieldGroup className="gap-4">
            {fields.map((f, i) => {
              const id = `${target}-${f.key}`;
              return (
                <Field key={f.key}>
                  <FieldLabel htmlFor={id}>{f.label}</FieldLabel>
                  <Input
                    id={id}
                    type={f.type}
                    placeholder={f.placeholder || undefined}
                    value={values[f.key] ?? ""}
                    onChange={(e) => setValues((s) => ({ ...s, [f.key]: e.target.value }))}
                    // "new-password" is what stops browsers offering to save a
                    // bank token as a login; "off" is ignored for password fields.
                    autoComplete={f.type === "password" ? "new-password" : "off"}
                    required={f.required}
                    aria-required={f.required}
                    autoFocus={i === 0}
                    // The hint says which scopes or account the bank needs, and
                    // a refusal is about the secret: both read with the field (S82, D2-14).
                    // A refusal can be about any of them — an entity Ramp doesn't know, say.
                    aria-describedby={[f.hint ? `${id}-hint` : "", error ? `${target}-error` : ""].filter(Boolean).join(" ") || undefined}
                    aria-invalid={error && f.required ? true : undefined}
                  />
                  {f.hint && (
                    <FieldDescription id={`${id}-hint`} className="text-xs">
                      {f.hint}
                    </FieldDescription>
                  )}
                </Field>
              );
            })}
          </FieldGroup>

          {error && (
            <Alert variant="destructive" id={`${target}-error`}>
              <CircleAlert />
              <AlertTitle className="wrap-break-word">{error}</AlertTitle>
            </Alert>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => !pending && onClose()} aria-disabled={pending}>
              Cancel
            </Button>
            {/* Never disabled: a required field left empty is said by the
                field itself on submit, where a disabled button says nothing. */}
            <Button type="submit" aria-disabled={pending}>
              {pending && <Spinner />}
              {pending ? "Verifying…" : connected ? "Save" : "Connect"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StatusBadge({ ok }: { ok: boolean }) {
  return ok ? (
    <Badge variant="positive">
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      Connected
    </Badge>
  ) : (
    <Badge variant="outline" className="text-muted-foreground">
      Not connected
    </Badge>
  );
}
