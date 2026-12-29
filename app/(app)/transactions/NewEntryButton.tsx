"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { CircleAlert, CircleCheck, Plus, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import { createManualEntry } from "./manualActions";
import { amountOrZero, formatUSD } from "@/lib/money";
import { badAmount } from "./amountField";
import { useDraftReference } from "./draftReference";
import { calendarDay } from "@/lib/period";
import type { AccountType } from "@/lib/types";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import DatePicker from "@/components/DatePicker";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type LineDraft = {
  key: string;
  accountId: string;
  debit: string; // raw string (dollars) for input
  credit: string;
};

function newLine(): LineDraft {
  return {
    key: Math.random().toString(36).slice(2),
    accountId: "",
    debit: "",
    credit: "",
  };
}

export default function NewEntryButton({ accounts }: { accounts: AccountOption[] }) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  // Null until a date is picked: an untouched draft is dated today when it is
  // opened, not the day the page was loaded — a tab left open overnight
  // defaulted to yesterday.
  const [pickedDate, setDate] = useState<string | null>(null);
  const date = pickedDate ?? calendarDay(new Date());
  const [memo, setMemo] = useState("");
  const [lines, setLines] = useState<LineDraft[]>([newLine(), newLine()]);
  const [error, setError] = useState<string | null>(null);
  // Set once Post was pressed with something missing: from then on each
  // gap says so beside its field.
  const [tried, setTried] = useState(false);
  // A retry after a response that never arrived gets the first entry back
  // instead of posting it twice; changed since, the server says the first landed.
  const reference = useDraftReference();
  const linesRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);

  // Prisma stores `type` as a plain string; the combobox groups by AccountType
  // (default: all five types, in chart-of-accounts order).
  const accountOptions = useMemo<AccountOption[]>(
    () =>
      accounts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type as AccountType })),
    [accounts]
  );

  const debitTotal = lines.reduce((s, l) => s + amountOrZero(l.debit), 0);
  const creditTotal = lines.reduce((s, l) => s + amountOrZero(l.credit), 0);
  const drift = debitTotal - creditTotal;
  const balanced = debitTotal > 0 && drift === 0;
  // What each line still lacks; a malformed amount says so on its own.
  const lineGaps = lines.map((l) => ({
    account: !l.accountId,
    amount: !badAmount(l.debit) && !badAmount(l.credit) && (amountOrZero(l.debit) > 0) === (amountOrZero(l.credit) > 0),
  }));
  const allLinesValid = lines.every((l, i) => !lineGaps[i].account && !lineGaps[i].amount && !badAmount(l.debit) && !badAmount(l.credit));
  const canPost = balanced && !!memo.trim() && allLinesValid;

  function updateLine(key: string, patch: Partial<LineDraft>) {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  function addLine() {
    setLines((ls) => [...ls, newLine()]);
  }

  function removeLine(key: string, i: number) {
    flushSync(() => setLines((ls) => (ls.length > 2 ? ls.filter((l) => l.key !== key) : ls)));
    // The pressed button is gone: focus the one now in its place, or "Add
    // line" once none are left, not the top of the dialog (R-M60).
    const left = linesRef.current?.querySelectorAll<HTMLButtonElement>("[data-remove]") ?? [];
    (left[Math.min(i, left.length - 1)] ?? addRef.current)?.focus();
  }

  function reset() {
    setDate(null);
    setMemo("");
    setLines([newLine(), newLine()]);
    setError(null);
    setTried(false);
    reference.clear();
  }

  function submit() {
    if (pending) return;
    if (!canPost) {
      // Not a disabled button that never says why: each gap is named beside
      // its field, and the first takes focus.
      setTried(true);
      const gap = lines.findIndex((l, i) => lineGaps[i].account || lineGaps[i].amount || badAmount(l.debit) || badAmount(l.credit));
      const l = lines[gap];
      const first = !memo.trim()
        ? "new-entry-memo"
        : l
          ? lineGaps[gap].account
            ? `new-entry-${l.key}-account`
            : badAmount(l.credit)
              ? `new-entry-${l.key}-credit`
              : `new-entry-${l.key}-debit`
          : null;
      if (first) document.getElementById(first)?.focus();
      return;
    }
    setError(null);
    const clientReference = reference.current();
    start(async () => {
      const r = await runAction(
        () =>
          createManualEntry({
            date,
            memo,
            lines: lines.map((l) => ({
              accountId: l.accountId,
              debitCents: amountOrZero(l.debit),
              creditCents: amountOrZero(l.credit),
            })),
            clientReference,
          }),
        { quiet: true }
      );
      if (!r.ok) {
        reference.refused(r.error);
        setError(r.error);
        return;
      }
      setOpen(false);
      reset();
      toast.success(r.repeated ? "Already posted — the first try went through" : "Entry posted");
    });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
      <DialogTrigger asChild>
        <Button type="button">
          <Plus />
          New entry
        </Button>
      </DialogTrigger>

      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>New journal entry</DialogTitle>
          <DialogDescription>
            Two or more balanced lines. Debits must equal credits.
          </DialogDescription>
        </DialogHeader>

        {/* A form, so Enter in the memo or an amount posts a balanced entry
            (R-L70); `contents` keeps the dialog's spacing. */}
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
        <div className="grid gap-4 sm:grid-cols-[11rem_1fr]">
          <Field>
            <FieldLabel htmlFor="new-entry-date">Date</FieldLabel>
            <DatePicker id="new-entry-date" value={date} onChange={setDate} className="w-full" aria-label="Date" />
          </Field>
          <Field>
            <FieldLabel htmlFor="new-entry-memo">Memo</FieldLabel>
            <Input
              id="new-entry-memo"
              placeholder="What is this entry for?"
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              // The server's limit, here rather than as a refusal.
              maxLength={200}
              required
              aria-required
              aria-invalid={(tried && !memo.trim()) || undefined}
              aria-describedby={tried && !memo.trim() ? "new-entry-memo-error" : undefined}
            />
            {tried && !memo.trim() && <FieldError id="new-entry-memo-error">Say what the entry is for.</FieldError>}
          </Field>
        </div>

        <div ref={linesRef}>
          <Table className="table-fixed" aria-label="Entry lines">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="pl-0 text-xs font-medium text-muted-foreground">
                  Account
                </TableHead>
                <TableHead className="w-36 text-right text-xs font-medium text-muted-foreground">
                  Debit
                </TableHead>
                <TableHead className="w-36 text-right text-xs font-medium text-muted-foreground">
                  Credit
                </TableHead>
                <TableHead className="w-10 pr-0">
                  <span className="sr-only">Remove</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((l, i) => {
                return (
                  <TableRow key={l.key} className="hover:bg-transparent">
                    <TableCell className="pl-0">
                      <AccountCombobox
                        id={`new-entry-${l.key}-account`}
                        accounts={accountOptions}
                        value={l.accountId}
                        onChange={(accountId) => updateLine(l.key, { accountId })}
                        aria-label={`Line ${i + 1} account`}
                        aria-required
                        aria-invalid={tried && lineGaps[i].account}
                        aria-describedby={tried && lineGaps[i].account ? `new-entry-${l.key}-account-error` : undefined}
                        className="w-full"
                      />
                      {tried && lineGaps[i].account && (
                        <FieldError id={`new-entry-${l.key}-account-error`} className="mt-1 text-xs">
                          Pick an account.
                        </FieldError>
                      )}
                    </TableCell>
                    <TableCell>
                      <InputGroup>
                        <InputGroupAddon>$</InputGroupAddon>
                        <InputGroupInput
                          id={`new-entry-${l.key}-debit`}
                          inputMode="decimal"
                          aria-label={`Line ${i + 1} debit`}
                          aria-invalid={badAmount(l.debit) || (tried && lineGaps[i].amount) || undefined}
                          aria-describedby={
                            badAmount(l.debit)
                              ? `new-entry-${l.key}-debit-error`
                              : tried && lineGaps[i].amount
                                ? `new-entry-${l.key}-amount-error`
                                : undefined
                          }
                          className="text-right"
                          value={l.debit}
                          onChange={(e) =>
                            updateLine(l.key, { debit: e.target.value, credit: "" })
                          }
                          placeholder="0.00"
                        />
                      </InputGroup>
                      {badAmount(l.debit) ? (
                        <FieldError id={`new-entry-${l.key}-debit-error`} className="mt-1 text-xs">
                          Enter an amount like 1,234.50
                        </FieldError>
                      ) : (
                        tried &&
                        lineGaps[i].amount && (
                          <FieldError id={`new-entry-${l.key}-amount-error`} className="mt-1 text-xs">
                            Enter a debit or a credit.
                          </FieldError>
                        )
                      )}
                    </TableCell>
                    <TableCell>
                      <InputGroup>
                        <InputGroupAddon>$</InputGroupAddon>
                        <InputGroupInput
                          id={`new-entry-${l.key}-credit`}
                          inputMode="decimal"
                          aria-label={`Line ${i + 1} credit`}
                          aria-invalid={badAmount(l.credit) || (tried && lineGaps[i].amount) || undefined}
                          aria-describedby={
                            badAmount(l.credit)
                              ? `new-entry-${l.key}-credit-error`
                              : tried && lineGaps[i].amount
                                ? `new-entry-${l.key}-amount-error`
                                : undefined
                          }
                          className="text-right"
                          value={l.credit}
                          onChange={(e) =>
                            updateLine(l.key, { credit: e.target.value, debit: "" })
                          }
                          placeholder="0.00"
                        />
                      </InputGroup>
                      {badAmount(l.credit) && (
                        <FieldError id={`new-entry-${l.key}-credit-error`} className="mt-1 text-xs">
                          Enter an amount like 1,234.50
                        </FieldError>
                      )}
                    </TableCell>
                    <TableCell className="pr-0 text-right">
                      {lines.length > 2 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          data-remove
                          onClick={() => removeLine(l.key, i)}
                          aria-label={`Remove line ${i + 1}`}
                          className="text-muted-foreground"
                        >
                          <Trash2 />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <Button ref={addRef} type="button" variant="outline" size="sm" onClick={addLine}>
            <Plus />
            Add line
          </Button>
          <div className="flex flex-wrap items-center gap-4">
            <div>
              <span className="mr-2 text-xs font-medium text-muted-foreground">
                Debits
              </span>
              <span className="font-mono">{formatUSD(debitTotal)}</span>
            </div>
            <div>
              <span className="mr-2 text-xs font-medium text-muted-foreground">
                Credits
              </span>
              <span className="font-mono">{formatUSD(creditTotal)}</span>
            </div>
            {debitTotal === 0 && creditTotal === 0 ? (
              // Nothing entered yet — not a problem to flag.
              <Badge variant="outline">Δ {formatUSD(0)}</Badge>
            ) : (
              <Badge variant={balanced ? "positive" : "warning"}>
                {balanced ? <CircleCheck /> : <TriangleAlert />}
                {balanced ? (
                  "Balanced"
                ) : (
                  <>
                    Δ <Money cents={drift} />
                  </>
                )}
              </Badge>
            )}
            {/* Said when it flips, not on every keystroke as Δ would be: the
                totals beside it are there to read (R-M61). */}
            <span role="status" className="sr-only">
              {balanced ? "Balanced" : debitTotal || creditTotal ? "Not balanced" : ""}
            </span>
          </div>
        </div>

        {tried && allLinesValid && !balanced && (
          <FieldError>
            {debitTotal === 0 ? "Enter the amounts." : `Debits must equal credits: they're ${formatUSD(Math.abs(drift))} apart.`}
          </FieldError>
        )}

        {error && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>
            Cancel
          </Button>
          {/* Never disabled: pressed early it says what's missing (and while
              it runs, focus stays put if it's refused, R-M60). */}
          <Button type="submit" aria-disabled={pending}>
            {pending && <Spinner />}
            {pending ? "Posting…" : "Post entry"}
          </Button>
        </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
