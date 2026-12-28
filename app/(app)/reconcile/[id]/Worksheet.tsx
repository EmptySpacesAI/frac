"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { flushSync } from "react-dom";
import { CircleAlert, CircleCheck } from "lucide-react";
import { toast } from "sonner";
import DatePicker from "@/components/DatePicker";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatInputDate } from "@/lib/period";
import { runAction, toastError } from "@/lib/runAction";
import { cn } from "@/lib/utils";
import { finishStatement, saveTicks, tickThrough } from "../actions";

type Item = { key: string; day: string; description: string; amountCents: number };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const SAVE_AFTER_MS = 500;

// Statements with ticks saved since their page was last opened. Saving a tick
// draws nothing again (reconcile/actions.ts → saveTicks), so the router keeps
// the page as it was first loaded, and going Back to it showed those ticks
// unmade, with a difference to match, though the server had them. Kept for
// the life of the tab, as the router's own copy is.
const savedSinceDrawn = new Set<string>();

/**
 * The statement under way. A tick shows at once and is saved half a second
 * later, in the order made, and at once when the page is left, hidden or
 * closed. A browser may still drop a request made as its tab closes, so a tick
 * made in that last half second can be lost; the sums here are for the eye,
 * and Finish works them out again on the server.
 */
export default function Worksheet({
  id,
  account,
  openingCents,
  endingCents,
  previous,
  endDate,
  startsAfter,
  older,
  items,
  ticked: saved,
  edits,
}: {
  id: string;
  account: { id: string; currency: string; isCard: boolean };
  openingCents: number;
  endingCents: number;
  /** The end of the statement before this one; null on the account's first. */
  previous: string | null;
  endDate: string;
  /** The day before this statement likely starts. */
  startsAfter: string;
  /** Items too old to list, as one line. */
  older: { count: number; ticked: number; tickedCents: number; before: string };
  items: Item[];
  ticked: string[];
  edits: boolean;
}) {
  const router = useRouter();
  const [ticked, setTicked] = useState(() => new Set(saved));
  const [hideTicked, setHideTicked] = useState(false);
  const [through, setThrough] = useState(startsAfter);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();

  // Ticks made and not sent yet, and the send under way. A ref: a save must
  // read what is there when it runs, not when it was asked for.
  const unsent = useRef(new Map<string, boolean>());
  const sending = useRef<Promise<boolean>>(Promise.resolve(true));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const flush = useCallback((): Promise<boolean> => {
    clearTimeout(timer.current);
    sending.current = sending.current.then(async () => {
      if (unsent.current.size === 0) return true;
      const batch = [...unsent.current];
      unsent.current = new Map();
      const r = await runAction(() => saveTicks(id, { on: batch.filter(([, on]) => on).map(([k]) => k), off: batch.filter(([, on]) => !on).map(([k]) => k) }), { quiet: true });
      if (r.ok) {
        savedSinceDrawn.add(id);
        return true;
      }
      // Not lost: sent again with the next one, unless changed since.
      unsent.current = new Map([...batch, ...unsent.current]);
      toastError(`Your last ticks aren't saved. ${r.error}`);
      return false;
    });
    return sending.current;
  }, [id]);

  // What the server has, once nothing here is waiting to be sent: a tick for a
  // row that is gone comes off, and "everything through" comes on.
  const savedKey = saved.join();
  useEffect(() => {
    if (unsent.current.size === 0) setTicked(new Set(savedKey ? savedKey.split(",") : []));
  }, [savedKey]);
  // Come back to (the browser's Back) after ticks were saved here: the router
  // still holds the page as it was drawn before them, so it is read again.
  useEffect(() => {
    if (savedSinceDrawn.delete(id)) router.refresh();
  }, [id, router]);
  // Leaving the page sends what is waiting: to another page of the app (the
  // unmount), and to another tab, a reload or a closed window, which unmount
  // nothing. "hidden" is the last moment a phone reliably gives.
  useEffect(() => {
    const send = () => void flush();
    const whenHidden = () => document.visibilityState === "hidden" && send();
    window.addEventListener("pagehide", send);
    document.addEventListener("visibilitychange", whenHidden);
    return () => {
      window.removeEventListener("pagehide", send);
      document.removeEventListener("visibilitychange", whenHidden);
      send();
    };
  }, [flush]);
  const hideBox = useRef<HTMLInputElement>(null);

  function tick(keys: string[], on: boolean) {
    setError(null);
    setTicked((was) => {
      const next = new Set(was);
      for (const k of keys) if (on) next.add(k); else next.delete(k);
      return next;
    });
    for (const k of keys) unsent.current.set(k, on);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_AFTER_MS);
  }

  // With "Hide ticked" on, a ticked row leaves the list and takes its box, and
  // the focus on it, along: the keyboard goes on to the row that takes its
  // place, the one before it when it was the last, or "Hide ticked" once the
  // list is empty, not back to the top of the page.
  function tickRow(box: HTMLInputElement, key: string, checked: boolean) {
    if (!hideTicked || !checked) return tick([key], checked);
    const row = box.closest("tr");
    const boxOf = (r: Element | null | undefined) => r?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const next = boxOf(row?.nextElementSibling) ?? boxOf(row?.previousElementSibling);
    flushSync(() => tick([key], checked));
    (next?.isConnected ? next : hideBox.current)?.focus();
  }

  const on = items.filter((i) => ticked.has(i.key));
  const tickedCents = older.tickedCents + on.reduce((s, i) => s + i.amountCents, 0);
  const difference = endingCents - openingCents - tickedCents;
  const left = items.filter((i) => !ticked.has(i.key));
  // One row that is the whole difference is nearly always the answer.
  const fits = difference === 0 ? undefined : (left.find((i) => i.amountCents === difference) ?? on.find((i) => i.amountCents === -difference));
  const money = (cents: number) => <Money cents={cents} currency={account.currency} />;

  function finish() {
    if (busy) return;
    if (difference !== 0) return setError("The difference has to be zero first.");
    start(async () => {
      if (!(await flush())) return;
      const r = await runAction(() => finishStatement(id), { quiet: true });
      if (!r.ok) {
        setError(r.error);
        // Saving a tick doesn't draw the page again, so a row deleted from the
        // books meanwhile is still listed here, ticked: read what the server
        // has, which is what it added up.
        router.refresh();
        return;
      }
      toast.success(`Reconciled through ${endDate}.`);
      router.push("/reconcile");
    });
  }

  function everythingThrough() {
    if (busy) return;
    setError(null);
    start(async () => {
      if (!(await flush())) return;
      await runAction(() => tickThrough(id, through));
    });
  }

  const shown = hideTicked ? left : items;
  const allOn = items.length > 0 && left.length === 0;

  return (
    <>
      <div className="sticky top-12 z-10 mb-4 border bg-card p-4">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
          <Figure label={previous ? `Balance on ${previous}` : "Starting from"} value={money(openingCents)} />
          <Figure label={`${on.length + older.ticked} ticked`} value={money(tickedCents)} />
          <Figure label={`Statement, ${endDate}`} value={money(endingCents)} />
          <Figure
            live
            label="Difference"
            value={money(difference)}
            className={difference === 0 ? "text-positive" : "text-negative"}
          />
        </dl>
        {edits && (
          <div className="mt-3 flex items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              {difference === 0
                ? "It matches. Finish to keep it."
                : fits
                  ? `${fits.description}, ${formatInputDate(fits.day)}, is exactly the difference.`
                  : "Tick everything that is on the statement."}
            </p>
            <Button onClick={finish} variant={difference === 0 ? "default" : "outline"} aria-disabled={busy}>
              {busy ? <Spinner /> : <CircleCheck />}
              Finish
            </Button>
          </div>
        )}
        {error && (
          <Alert variant="destructive" className="mt-3">
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </div>

      {edits && !previous && (
        <p className="mb-3 max-w-3xl text-sm text-muted-foreground">
          This is the first statement for this account, so everything before it is listed too. Tick everything through the day before the
          statement starts, then the rows on the statement itself. If it can&rsquo;t come to zero, the books may start later than the
          account did.{" "}
          {account.isCard || account.currency !== "USD" ? null : (
            <>
              Book what it held then with &ldquo;Match a statement&rdquo; on{" "}
              <Link href={`/accounts/${account.id}`} className="underline underline-offset-3 hover:text-foreground">
                the account&rsquo;s page
              </Link>
              .
            </>
          )}
        </p>
      )}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {edits && (
          <>
            <Button variant="outline" onClick={everythingThrough} aria-disabled={busy}>
              Tick everything through
            </Button>
            <DatePicker value={through} onChange={setThrough} aria-label="Tick everything through" />
          </>
        )}
        <label className="ml-auto flex items-center gap-2 text-sm">
          <input ref={hideBox} type="checkbox" className="size-4 accent-foreground" checked={hideTicked} onChange={(e) => setHideTicked(e.target.checked)} />
          Hide ticked
        </label>
      </div>

      {older.count > 0 && (
        <p className="mb-3 text-sm text-muted-foreground">
          {older.count} older {older.count === 1 ? "row" : "rows"} dated {older.before} or before {older.count === 1 ? "isn't" : "aren't"} listed, {older.ticked} of{" "}
          {older.count === 1 ? "it" : "them"} ticked. &ldquo;Tick everything through&rdquo; reaches them.
        </p>
      )}
      <Card className="gap-0 overflow-hidden py-0">
        <Table aria-label="In the books and not reconciled yet">
          <TableHeader className="bg-muted/50">
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-10 pl-4">
                {edits && (
                  <input
                    type="checkbox"
                    className="size-4 align-middle accent-foreground"
                    aria-label="Tick every row listed"
                    checked={allOn}
                    ref={(el) => {
                      if (el) el.indeterminate = on.length > 0 && !allOn;
                    }}
                    onChange={() => tick(items.map((i) => i.key), !allOn)}
                  />
                )}
              </TableHead>
              <TableHead className={cn(HEAD, "hidden w-32 sm:table-cell")}>Date</TableHead>
              <TableHead className={HEAD}>Description</TableHead>
              <TableHead className={cn(HEAD, "pr-4 text-right")}>{account.isCard ? "Owed" : "Amount"}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((i) => {
              const day = formatInputDate(i.day);
              return (
                <TableRow key={i.key} className={cn(ticked.has(i.key) && "bg-muted/40")}>
                  <TableCell className="pl-4">
                    <input
                      type="checkbox"
                      className="size-4 align-middle accent-foreground"
                      aria-label={`${i.description}, ${day}`}
                      checked={ticked.has(i.key)}
                      disabled={!edits}
                      onChange={(e) => tickRow(e.currentTarget, i.key, e.target.checked)}
                    />
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-muted-foreground sm:table-cell">{day}</TableCell>
                  <TableCell className="min-w-32 break-words whitespace-normal">
                    <Link href={`/accounts/${account.id}?from=${i.day}&to=${i.day}`} className="hover:underline">
                      {i.description}
                    </Link>
                    <div className="text-xs text-muted-foreground sm:hidden">{day}</div>
                  </TableCell>
                  <TableCell className="pr-4 text-right font-mono tabular-nums">{money(i.amountCents)}</TableCell>
                </TableRow>
              );
            })}
            {shown.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={4} className="py-8 text-center text-sm text-muted-foreground">
                  {items.length === 0 ? `Nothing in the books through ${endDate} is left to reconcile.` : "Every row is ticked."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </>
  );
}

// `live` for the one figure worth hearing change. On the group itself: a <dl>
// takes a <div> around each term and its value, and nothing between.
function Figure({ label, value, className, live = false }: { label: string; value: React.ReactNode; className?: string; live?: boolean }) {
  return (
    <div aria-live={live ? "polite" : undefined}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("font-mono text-base tabular-nums", className)}>{value}</dd>
    </div>
  );
}
