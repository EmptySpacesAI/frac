"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { CircleAlert } from "lucide-react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import { saveSimplefinAccounts } from "./actions";

export type SimplefinAccountRow = {
  key: string;
  name: string;
  bank: string;
  currency: string;
  /** The ledger account it feeds; null when it isn't imported. */
  accountId: string | null;
  decided: boolean;
};

const SKIP = "skip";
const NEW = "new";

/**
 * Which of the company's bank accounts each SimpleFIN account feeds. SimpleFIN
 * lists every account the person linked at the bridge and doesn't say what
 * each is, so nothing imports until someone chooses here (lib/syncSimplefin.ts).
 */
export default function SimplefinAccounts({
  workspaceId,
  isOwner,
  accounts,
  bankAccounts,
  onLinked,
}: {
  workspaceId: string;
  isOwner: boolean;
  accounts: SimplefinAccountRow[];
  /** Bank accounts a SimpleFIN account may feed: US-dollar ones no other connection books into. */
  bankAccounts: Array<{ id: string; code: string; name: string }>;
  /** An account was newly linked: its history is importing in the background. */
  onLinked: () => void;
}) {
  const saved = (a: SimplefinAccountRow) => (a.accountId ? a.accountId : a.decided ? SKIP : "");
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const valueOf = (a: SimplefinAccountRow) => picks[a.key] ?? saved(a);
  const changed = accounts.filter((a) => valueOf(a) !== saved(a) && valueOf(a) !== "");
  const waiting = accounts.filter((a) => !a.decided).length;

  function save() {
    if (pending || changed.length === 0) return;
    setError(null);
    start(async () => {
      const r = await runAction(
        () =>
          saveSimplefinAccounts(
            workspaceId,
            changed.map((a) => {
              const v = valueOf(a);
              return { key: a.key, choice: v === SKIP ? { kind: "skip" as const } : v === NEW ? { kind: "new" as const } : { kind: "account" as const, accountId: v } };
            })
          ),
        { quiet: true }
      );
      if (!r.ok) return setError(r.error);
      setPicks({});
      if (r.linked > 0) {
        onLinked();
        toast.success(`Importing ${r.linked === 1 ? "that account's" : "those accounts'"} history. This page updates as it lands.`);
      } else toast.success("Saved.");
    });
  }

  return (
    <section className="mt-6" aria-labelledby="simplefin-accounts">
      <h2 id="simplefin-accounts" className="text-sm font-medium">
        SimpleFIN accounts
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {waiting > 0
          ? `${waiting} ${waiting === 1 ? "account is" : "accounts are"} waiting for a choice. Nothing imports from an account until you say where its transactions go.`
          : "Each account's transactions book onto the bank account chosen here."}{" "}
        Only bank accounts import for now, not cards or loans.
      </p>
      <Card className="mt-3 gap-0 divide-y overflow-hidden py-0">
        {accounts.map((a) => {
          const usd = a.currency.toUpperCase() === "USD";
          // An account another SimpleFIN account already feeds isn't offered twice.
          const takenElsewhere = new Set(accounts.filter((o) => o.key !== a.key).map((o) => picks[o.key] ?? o.accountId ?? ""));
          return (
            <div key={a.key} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                {/* Wrapped, not cut short: two accounts at one bank differ in the last words of their names. */}
                <p className="text-sm font-medium wrap-break-word">{a.name}</p>
                <p className="text-xs text-muted-foreground wrap-break-word">{[a.bank, usd ? null : `${a.currency}: only US-dollar accounts import`].filter(Boolean).join(" · ")}</p>
              </div>
              {isOwner && usd ? (
                // aria-disabled while saving: a disabled trigger drops the focus it has.
                <Select value={valueOf(a)} onValueChange={(v) => !pending && setPicks((p) => ({ ...p, [a.key]: v }))}>
                  <SelectTrigger className="w-full sm:w-72" aria-label={`Where ${a.name} books`} aria-disabled={pending}>
                    <SelectValue placeholder="Choose where it books…" />
                  </SelectTrigger>
                  <SelectContent>
                    {/* The account it feeds was archived, or stopped being one a
                        feed may book onto: named, so the choice doesn't read as
                        never made just when another has to be chosen. */}
                    {a.accountId && !bankAccounts.some((b) => b.id === a.accountId) && (
                      <SelectItem value={a.accountId} disabled>
                        An account no longer available: choose another
                      </SelectItem>
                    )}
                    <SelectItem value={NEW}>A new bank account</SelectItem>
                    <SelectItem value={SKIP}>Don&rsquo;t import</SelectItem>
                    {bankAccounts.length > 0 && (
                      <>
                        <SelectSeparator />
                        <SelectGroup>
                          <SelectLabel>Your bank accounts</SelectLabel>
                          {bankAccounts
                            .filter((b) => !takenElsewhere.has(b.id))
                            .map((b) => (
                              <SelectItem key={b.id} value={b.id}>
                                <span className="font-mono text-xs text-muted-foreground">{b.code}</span> {b.name}
                              </SelectItem>
                            ))}
                        </SelectGroup>
                      </>
                    )}
                  </SelectContent>
                </Select>
              ) : (
                <span className="text-sm text-muted-foreground">
                  {a.accountId
                    ? (() => {
                        const b = bankAccounts.find((x) => x.id === a.accountId);
                        return b ? `${b.code} ${b.name}` : "Linked";
                      })()
                    : a.decided || !usd
                      ? "Not imported"
                      : "An owner chooses"}
                </span>
              )}
            </div>
          );
        })}
      </Card>
      {error && (
        <Alert variant="destructive" className="mt-3">
          <CircleAlert />
          <AlertTitle className="wrap-break-word">{error}</AlertTitle>
        </Alert>
      )}
      {isOwner && (
        <div className="mt-3 flex justify-end">
          {/* aria-disabled, not disabled: a successful save leaves nothing
              changed, and a disabled button would drop the focus it has. */}
          <Button onClick={save} aria-disabled={pending || changed.length === 0} aria-describedby={changed.length === 0 ? "simplefin-nothing-changed" : undefined}>
            {pending && <Spinner />}
            Save
          </Button>
          {changed.length === 0 && (
            <span id="simplefin-nothing-changed" className="sr-only">
              Nothing has changed since the last save.
            </span>
          )}
        </div>
      )}
    </section>
  );
}
