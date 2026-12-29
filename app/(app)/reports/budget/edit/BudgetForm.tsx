"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CircleAlert, History } from "lucide-react";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { COLUMN_HEAD, LAST_ROW_RULED, LAST_ROW_RULED_HEAVY, ROW, SECTION_HEAD, SECTION_ROW } from "../../statementTable";
import { Spinner } from "@/components/ui/spinner";
import type { BudgetAccount } from "@/lib/budget";
import { parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { cn } from "@/lib/utils";
import { saveBudget } from "../actions";

/** Cents as a person would type them: "1,250", "19.99"; empty for nothing. */
const typed = (cents: number) =>
  cents === 0 ? "" : (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 });

/** What a field says: cents, 0 when it is empty, null when it isn't an amount. */
const read = (raw: string): number | null => (raw.trim() === "" ? 0 : parseMoneyInput(raw));

export default function BudgetForm({
  workspaceId,
  year,
  yearName,
  lastYearName,
  accounts,
  back,
}: {
  workspaceId: string;
  year: number;
  yearName: string;
  lastYearName: string;
  accounts: BudgetAccount[];
  /** The report, at a month of this year. */
  back: string;
}) {
  const router = useRouter();
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(accounts.map((a) => [a.id, typed(a.monthlyCents)])));
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [pending, start] = useTransition();

  const cents = (a: BudgetAccount) => read(values[a.id] ?? "");
  const hasLastYear = accounts.some((a) => !a.isArchived && (a.lastYearCents ?? 0) > 0);

  function startFromLastYear() {
    setValues(Object.fromEntries(accounts.map((a) => [a.id, typed(a.isArchived ? 0 : (a.lastYearCents ?? 0))])));
    setTried(false);
    setError(null);
    toast.success(`Filled in from ${lastYearName}. Nothing is saved until you save it.`);
  }

  function submit() {
    if (pending) return;
    const wrong = accounts.find((a) => cents(a) === null);
    if (wrong) {
      setTried(true);
      document.getElementById(`budget-${wrong.id}`)?.focus();
      return;
    }
    setError(null);
    start(async () => {
      // Only what this person changed: the rest may have been changed by
      // someone else since the page opened, and would be put back.
      const lines = accounts.map((a) => ({ accountId: a.id, monthlyCents: cents(a) ?? 0 })).filter((l, i) => l.monthlyCents !== accounts[i].monthlyCents);
      const r = await runAction(() => saveBudget(workspaceId, { year, lines }), { quiet: true });
      if (!r.ok) return setError(r.error);
      toast.success(`Saved the ${yearName} budget.`);
      router.push(back);
    });
  }

  const total = (type: BudgetAccount["type"]) => accounts.filter((a) => a.type === type).reduce((s, a) => s + (cents(a) ?? 0), 0);
  const income = total("INCOME");
  const expense = total("EXPENSE");

  const group = (title: string, type: BudgetAccount["type"], sum: number) => (
    <TableBody className={LAST_ROW_RULED}>
      <TableRow className={SECTION_ROW}>
        <TableHead colSpan={4} scope="colgroup" className={SECTION_HEAD}>
          {title}
        </TableHead>
      </TableRow>
      {accounts
        .filter((a) => a.type === type)
        .map((a) => {
          const now = cents(a);
          const bad = tried && now === null;
          return (
            <TableRow key={a.id} className={ROW}>
              <TableRowHead id={`account-${a.id}`} className="px-4 py-1.5 whitespace-normal">
                <span className="mr-2 text-muted-foreground">{a.code}</span>
                {a.name}
                {a.isArchived && <span className="text-muted-foreground"> · archived</span>}
              </TableRowHead>
              <TableCell className="hidden py-1.5 text-right font-mono text-muted-foreground sm:table-cell">
                {a.lastYearCents ? <Money cents={a.lastYearCents} /> : "—"}
              </TableCell>
              <TableCell className="py-1.5 text-right whitespace-normal">
                <Input
                  id={`budget-${a.id}`}
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="0"
                  className="ml-auto w-28 text-right font-mono"
                  value={values[a.id] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [a.id]: e.target.value }))}
                  aria-labelledby={`account-${a.id}`}
                  aria-invalid={bad || undefined}
                  aria-describedby={bad ? `budget-${a.id}-error` : undefined}
                />
                {bad && (
                  <span id={`budget-${a.id}-error`} className="block text-xs text-destructive">
                    Type an amount like 1,250
                  </span>
                )}
              </TableCell>
              <TableCell className="hidden px-4 py-1.5 text-right font-mono text-muted-foreground sm:table-cell">{now ? <Money cents={now * 12} /> : "—"}</TableCell>
            </TableRow>
          );
        })}
      <TableRow className={cn(ROW, "font-medium")}>
        <TableRowHead className="px-4 py-2 font-[weight:inherit] whitespace-normal">Total {title.toLowerCase()}</TableRowHead>
        <TableCell className="hidden p-0 sm:table-cell" />
        <TableCell className="py-2 pr-5 text-right font-mono">
          <Money cents={sum} />
        </TableCell>
        <TableCell className="hidden px-4 py-2 text-right font-mono sm:table-cell">
          <Money cents={sum * 12} />
        </TableCell>
      </TableRow>
    </TableBody>
  );

  const head = cn(COLUMN_HEAD, "px-2 text-right whitespace-normal");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" onClick={startFromLastYear} disabled={!hasLastYear}>
          <History />
          Start from {lastYearName}&rsquo;s actuals
        </Button>
        <p className="text-xs text-muted-foreground">
          {hasLastYear
            ? `Fills every account with its average month of ${lastYearName}, replacing what is typed here.`
            : `The books don't cover enough of ${lastYearName} to start from.`}
        </p>
      </div>
      <Card className="gap-0 overflow-hidden py-0">
        <Table aria-label="Monthly budget by account">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col" className={cn(COLUMN_HEAD, "px-4")}>
                Account
              </TableHead>
              <TableHead scope="col" className={cn(head, "hidden sm:table-cell")}>{lastYearName}, average month</TableHead>
              <TableHead scope="col" className={cn(head, "pr-5")}>Budget a month</TableHead>
              <TableHead scope="col" className={cn(head, "hidden px-4 sm:table-cell")}>Over the year</TableHead>
            </TableRow>
          </TableHeader>
          {group("Income", "INCOME", income)}
          {group("Expense", "EXPENSE", expense)}
          <TableBody className={LAST_ROW_RULED_HEAVY}>
            <TableRow className={cn(ROW, "border-t-2 font-medium")}>
              <TableRowHead className="px-4 py-2 font-[weight:inherit] whitespace-normal">Net income</TableRowHead>
              <TableCell className="hidden p-0 sm:table-cell" />
              <TableCell className="py-2 pr-5 text-right font-mono">
                <Money cents={income - expense} />
              </TableCell>
              <TableCell className="hidden px-4 py-2 text-right font-mono sm:table-cell">
                <Money cents={(income - expense) * 12} />
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </Card>
      {error && (
        <Alert variant="destructive" className="mt-4">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button type="button" variant="outline" onClick={() => !pending && router.push(back)} aria-disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" aria-disabled={pending}>
          {pending && <Spinner />}
          {pending ? "Saving…" : "Save the budget"}
        </Button>
      </div>
    </form>
  );
}
