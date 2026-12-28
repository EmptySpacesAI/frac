"use client";

import { useId, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { TriangleAlert } from "lucide-react";
import { announce } from "@/components/Announcer";
import Money from "@/components/Money";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { formatUSD } from "@/lib/money";
import { formatInputDate } from "@/lib/period";
import { runAction } from "@/lib/runAction";
import type { ToolBank } from "@/lib/tools/deposits";
import type { ToolKind } from "@/lib/tools/formats";
import { findDeposits, moveDeposits } from "./actions";

/** Rows drawn, and moved at a time (lib/tools/deposits.ts → MAX_MOVED). */
const SHOWN = 300;
const STUCK = { closed: "In a closed period", split: "Split, change it in Transactions" };

/**
 * The bank's side of one tool's import: what is counted twice until it is
 * moved, what is left on the clearing account, and a search for a bank that
 * writes something else than the tool's name.
 */
export default function BankMatch({ workspaceId, tool, name, kind, bank, canEdit }: { workspaceId: string; tool: string; name: string; kind: ToolKind; bank: ToolBank; canEdit: boolean }) {
  const id = useId();
  const [search, setSearch] = useState("");
  // What a search found, until the page's own rows change.
  const [found, setFound] = useState<{ words: string; bank: ToolBank; over: ToolBank } | null>(null);
  const [searching, startSearch] = useTransition();
  const searched = found && found.over === bank ? found : null;
  const shown = searched?.bank ?? bank;
  const sales = kind === "sales";
  const rows = shown.rows.slice(0, SHOWN);
  const what = sales ? "deposit" : "withdrawal";

  return (
    <section aria-labelledby={`${id}-title`}>
      {/* Focusable from script only: where focus goes when a move takes the table, and its button, away. */}
      <h3 id={`${id}-title`} tabIndex={-1} className="font-heading font-medium outline-none">
        {name}
      </h3>
      <p className="mt-1 mb-3 max-w-3xl text-sm text-muted-foreground">
        {shown.leftCents === 0 ? (
          <>{shown.clearing.name} is at zero: the bank and the imports agree.</>
        ) : shown.leftCents > 0 ? (
          <>
            {shown.clearing.name} has <Money cents={shown.leftCents} /> {sales ? "that hasn’t reached the bank, or isn’t matched yet." : "of net pay that hasn’t left the bank, or isn’t matched yet."}
          </>
        ) : (
          <>
            <Money cents={-shown.leftCents} /> more {sales ? "reached" : "left"} the bank than was imported. Import {name}&rsquo;s file for the other days, so its {sales ? "sales" : "payrolls"} are counted.
          </>
        )}
      </p>
      {shown.twiceCents > 0 && (
        <Alert variant="warning" className="mb-3">
          <TriangleAlert />
          <AlertTitle>
            {formatUSD(shown.twiceCents)} is counted twice as {sales ? "income" : "an expense"}
          </AlertTitle>
          <AlertDescription>
            {sales
              ? `These deposits are filed as income, and the sales in them were imported. Move them to ${shown.clearing.name}. Once ${name}'s deposits go there, its sales count when you import them, not when the bank is paid.`
              : `These withdrawals are filed as an expense, and the payroll they paid was imported. Move them to what they paid off. Once ${name}'s withdrawals go there, its payrolls count when you import them, not when the bank pays.`}
          </AlertDescription>
        </Alert>
      )}
      {/* Remounted when the rows change, so the ticks are theirs. */}
      {rows.length > 0 && (
        <Rows
          key={rows.map((r) => r.lineId).join()}
          workspaceId={workspaceId}
          tool={tool}
          name={name}
          rows={rows}
          all={shown.rows.length}
          what={what}
          search={searched?.words}
          canEdit={canEdit}
          fallbackId={`${id}-title`}
        />
      )}
      {searched && rows.length === 0 && <p className="text-sm">No {what} filed as {sales ? "income" : "an expense"} says “{searched.words}” around the imported days.</p>}
      {canEdit && (
        <form
          className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const words = search.trim();
            if (searching) return;
            startSearch(async () => {
              const r = await runAction(() => findDeposits({ ws: workspaceId, tool, search: words }));
              if (!r.ok) return;
              if (r.bank) setFound({ words, bank: r.bank, over: bank });
              // The list changes without a word otherwise.
              const n = r.bank?.rows.length ?? 0;
              announce(n === 0 ? `No ${what} says “${words}”.` : `${n.toLocaleString("en-US")} ${n === 1 ? what : `${what}s`} found.`);
            });
          }}
        >
          <label htmlFor={`${id}-search`} className="text-sm text-muted-foreground">
            Bank writes it another way?
          </label>
          <Input id={`${id}-search`} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="BANKCARD DEP" className="h-8 w-48" maxLength={80} />
          <Button type="submit" variant="outline" size="sm" aria-disabled={searching}>
            {searching && <Spinner />}
            {searching ? "Finding…" : "Find"}
          </Button>
        </form>
      )}
    </section>
  );
}

function Rows({
  workspaceId,
  tool,
  name,
  rows,
  all,
  what,
  search,
  canEdit,
  fallbackId,
}: {
  workspaceId: string;
  tool: string;
  name: string;
  rows: ToolBank["rows"];
  all: number;
  what: string;
  /** Set when these came from a search: the person ticks them, since anything could say that. */
  search?: string;
  canEdit: boolean;
  /** Where focus goes when moving these rows takes this table away. */
  fallbackId: string;
}) {
  const moveRef = useFocusFallback(() => document.getElementById(fallbackId));
  const pickAll = useRef<HTMLInputElement>(null);
  const [unpicked, setUnpicked] = useState(false);
  const free = rows.filter((r) => !r.stuck);
  const [picked, setPicked] = useState(() => new Set(search ? [] : free.filter((r) => !r.outside).map((r) => r.lineId)));
  const [pending, start] = useTransition();
  const tick = (id: string, on: boolean) =>
    setPicked((was) => {
      const next = new Set(was);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <Table aria-label={`${name}'s ${what}s in the bank`}>
        <TableHeader className="bg-muted/50">
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-10 pl-4">
              {canEdit && free.length > 0 && (
                <input
                  ref={pickAll}
                  type="checkbox"
                  aria-label={`Pick every ${what}`}
                  className="size-4 align-middle accent-foreground"
                  checked={free.every((r) => picked.has(r.lineId))}
                  onChange={(e) => setPicked(new Set(e.target.checked ? free.map((r) => r.lineId) : []))}
                />
              )}
            </TableHead>
            <TableHead>Date</TableHead>
            <TableHead>Bank transaction</TableHead>
            <TableHead>Filed as</TableHead>
            <TableHead>Belongs on</TableHead>
            <TableHead className="pr-4 text-right">Amount</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.lineId}>
              <TableCell className="pl-4">
                {canEdit && !r.stuck && (
                  <input
                    type="checkbox"
                    aria-label={`${r.description}, ${formatInputDate(r.date)}`}
                    className="size-4 align-middle accent-foreground"
                    checked={picked.has(r.lineId)}
                    onChange={(e) => tick(r.lineId, e.target.checked)}
                  />
                )}
              </TableCell>
              <TableCell className="whitespace-nowrap text-muted-foreground">{formatInputDate(r.date)}</TableCell>
              <TableCell className="min-w-40 whitespace-normal">
                {r.description}
                {(r.stuck || r.outside) && (
                  <span className="block text-xs text-muted-foreground">{r.stuck ? STUCK[r.stuck] : "Probably for something that wasn’t imported"}</span>
                )}
              </TableCell>
              <TableCell className="text-muted-foreground">{r.from}</TableCell>
              <TableCell className="text-muted-foreground">{r.to}</TableCell>
              <TableCell className="pr-4 text-right">
                <Money cents={r.cents} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {(canEdit || all > rows.length) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
          <span className="text-sm text-muted-foreground">
            {all > rows.length ? `The first ${rows.length} of ${all.toLocaleString("en-US")}. Move these to see the rest.` : ""}
            {unpicked && picked.size === 0 && (
              <span role="alert" className="text-destructive">
                {" "}
                Tick the {what}s to move first.
              </span>
            )}
          </span>
          {canEdit && (
            <Button
              ref={moveRef}
              size="sm"
              aria-disabled={pending}
              onClick={() => {
                if (pending) return;
                // Pressable with nothing ticked, so a press says what is missing and goes to it.
                if (picked.size === 0) {
                  setUnpicked(true);
                  pickAll.current?.focus();
                  return;
                }
                start(async () => {
                  const r = await runAction(() => moveDeposits({ ws: workspaceId, tool, lineIds: [...picked], ...(search ? { search } : {}) }));
                  if (!r.ok) return;
                  if ("background" in r) return void toast.message(`Still moving ${name}'s ${what}s. Reload in a minute to see them moved.`, { duration: Infinity });
                  toast.success(`Moved ${r.moved} ${r.moved === 1 ? what : `${what}s`}.`, {
                    description: r.taught
                      ? `${name}'s next ones will go there on their own.`
                      : `No rule was made of it: others like ${r.moved === 1 ? "it belong elsewhere or are still uncategorized, or it was" : "them belong elsewhere or are still uncategorized, or they were"} added by hand. Look here again after the next ones arrive.`,
                  });
                });
              }}
            >
              {pending && <Spinner />}
              {pending ? "Moving…" : `Move ${picked.size || ""} ${picked.size === 1 ? what : `${what}s`}`}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}
