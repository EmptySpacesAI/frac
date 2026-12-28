"use client";

import { runAction } from "@/lib/runAction";
import { useCallback, useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { CircleAlert, CircleCheck, Plus, Split as SplitIcon, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { splitTransaction } from "./journalActions";
import { CATEGORY_GROUPS } from "./CategoryCell";
import { amountOrZero, dollarsInput, formatUSD } from "@/lib/money";
import { badAmount } from "./amountField";
import type { AccountType } from "@/lib/types";
import { cn } from "@/lib/utils";
import AccountCombobox from "@/components/AccountCombobox";
import Money from "@/components/Money";
import { FieldError } from "@/components/ui/field";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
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
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type Option = { id: string; code: string; name: string; type: AccountType };
type Split = { key: string; accountId: string; amount: string };

function newSplit(): Split {
  return { key: Math.random().toString(36).slice(2), accountId: "", amount: "" };
}

// `totalCents` is the sum of the entry's category lines — not the transaction
// amount, which for a transfer primary with a fee line would never balance
// (M12). `initialSplits` pre-fills the current allocation so an existing
// split can be edited from its badge.
export default function SplitButton({
  transactionId,
  totalCents,
  initialSplits,
  options,
  label = "Split",
  subject,
}: {
  transactionId: string;
  totalCents: number;
  initialSplits: Array<{ accountId: string; amountCents: number }>;
  options: Option[];
  label?: string;
  /** What the row is, for the button's accessible name (D2-16). */
  subject?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  // Seeded from the row each time the dialog opens: the row's category can
  // change while this stays mounted, and a cancelled draft shouldn't come
  // back (A5-17).
  const seed = (): Split[] => {
    const seeded = initialSplits.map((s) => ({
      ...newSplit(),
      accountId: s.accountId,
      amount: initialSplits.length > 1 ? dollarsInput(s.amountCents) : "",
    }));
    return seeded.length > 1 ? seeded : [...seeded, newSplit()];
  };
  const [splits, setSplits] = useState<Split[]>(seed);
  const [error, setError] = useState<string | null>(null);
  // Set once Save was pressed with something missing: from then on each gap
  // says so beside its field.
  const [tried, setTried] = useState(false);
  const partsRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  // In To review a saved split has left the list, taking this button and its
  // dialog with it: focus goes on to the next row's category, not to the top
  // of the page. Found as Save is pressed, while this row is still there.
  const trigger = useRef<HTMLButtonElement | null>(null);
  const next = useRef<HTMLElement | null>(null);
  const keep = useFocusFallback(() => next.current);
  const triggerRef = useCallback(
    (n: HTMLButtonElement | null) => {
      trigger.current = n;
      return keep(n);
    },
    [keep]
  );

  const target = Math.abs(totalCents);
  const sum = splits.reduce((s, p) => s + amountOrZero(p.amount), 0);
  const remaining = target - sum;
  const gaps = splits.map((s) => ({ account: !s.accountId, amount: !badAmount(s.amount) && amountOrZero(s.amount) <= 0 }));
  const balanced = sum === target && splits.every((s, i) => !gaps[i].account && !gaps[i].amount && !badAmount(s.amount));

  function update(key: string, patch: Partial<Split>) {
    setSplits((ls) => ls.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  }
  function add() {
    setSplits((ls) => [...ls, newSplit()]);
  }
  function remove(key: string, i: number) {
    // Down to one: saving a single row puts the transaction back to one
    // category (S53).
    flushSync(() => setSplits((ls) => (ls.length > 1 ? ls.filter((s) => s.key !== key) : ls)));
    // The pressed button is gone: focus the one now in its place, or "Add
    // split" once none are left, not the top of the dialog (R-M60).
    const left = partsRef.current?.querySelectorAll<HTMLButtonElement>("[data-remove]") ?? [];
    (left[Math.min(i, left.length - 1)] ?? addRef.current)?.focus();
  }
  function fillRemaining(key: string) {
    if (remaining <= 0) return;
    const current = amountOrZero(splits.find((s) => s.key === key)?.amount || "0");
    flushSync(() => update(key, { amount: dollarsInput(current + remaining) }));
    // Nothing left to fill, so every Fill — the pressed one too — is gone:
    // land on the amount it filled (R-M60).
    partsRef.current?.querySelector<HTMLInputElement>(`[data-amount="${key}"]`)?.focus();
  }

  function submit() {
    if (pending) return;
    if (!balanced) {
      // Not a disabled button that never says why: each gap is named beside
      // its field, and the first takes focus.
      setTried(true);
      const gap = splits.findIndex((s, i) => gaps[i].account || gaps[i].amount || badAmount(s.amount));
      if (gap >= 0) {
        const key = splits[gap].key;
        partsRef.current?.querySelector<HTMLElement>(gaps[gap].account ? `[data-account="${key}"] button` : `[data-amount="${key}"]`)?.focus();
      }
      return;
    }
    setError(null);
    const row = trigger.current?.closest("tr");
    next.current = null;
    for (let r = row?.nextElementSibling; r && !next.current; r = r.nextElementSibling) {
      next.current = r.querySelector<HTMLElement>("[data-category-cell] button");
    }
    start(async () => {
      const r = await runAction(
        () =>
          splitTransaction({
            transactionId,
            splits: splits.map((s) => ({
              accountId: s.accountId,
              amountCents: amountOrZero(s.amount),
            })),
          }),
        { quiet: true }
      );
      if (!r.ok) return setError(r.error);
      setOpen(false);
      toast.success("Split saved");
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        if (o) {
          setSplits(seed());
          setError(null);
          setTried(false);
        }
        setOpen(o);
      }}
    >
      <DialogTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="xs"
          aria-label={subject ? `${label} ${subject}` : `${label} this transaction`}
          className="text-muted-foreground"
        >
          <SplitIcon />
          {label}
        </Button>
      </DialogTrigger>

      <DialogContent ref={keep} className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Split transaction</DialogTitle>
          <DialogDescription>
            Allocate {formatUSD(target)} across multiple categories. Sum must match.
          </DialogDescription>
        </DialogHeader>

        <div ref={partsRef}>
        <Table className="table-fixed" aria-label="Split parts">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-0 text-xs font-medium text-muted-foreground">
                Category
              </TableHead>
              <TableHead className="w-48 text-right text-xs font-medium text-muted-foreground">
                Amount
              </TableHead>
              <TableHead className="w-10 pr-0">
                <span className="sr-only">Remove</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {splits.map((s, i) => (
              <TableRow key={s.key} className="hover:bg-transparent">
                <TableCell className="pl-0">
                  <span data-account={s.key} className="contents">
                    <AccountCombobox
                      accounts={options}
                      groups={CATEGORY_GROUPS}
                      value={s.accountId}
                      onChange={(accountId) => update(s.key, { accountId })}
                      placeholder="Select…"
                      aria-label={`Split ${i + 1} category`}
                      aria-required
                      aria-invalid={tried && gaps[i].account}
                      aria-describedby={tried && gaps[i].account ? `split-${s.key}-account-error` : undefined}
                      className="w-full"
                    />
                  </span>
                  {tried && gaps[i].account && (
                    <FieldError id={`split-${s.key}-account-error`} className="mt-1 text-xs">
                      Pick a category.
                    </FieldError>
                  )}
                </TableCell>
                <TableCell>
                  <InputGroup>
                    <InputGroupAddon>$</InputGroupAddon>
                    <InputGroupInput
                      inputMode="decimal"
                      data-amount={s.key}
                      aria-label={`Split ${i + 1} amount`}
                      aria-invalid={badAmount(s.amount) || (tried && gaps[i].amount) || undefined}
                      aria-describedby={badAmount(s.amount) || (tried && gaps[i].amount) ? `split-${s.key}-amount-error` : undefined}
                      className="text-right"
                      placeholder="0.00"
                      value={s.amount}
                      onChange={(e) => update(s.key, { amount: e.target.value })}
                    />
                    {remaining > 0 && (
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          onClick={() => fillRemaining(s.key)}
                          title="Fill remaining"
                          aria-label={`Fill split ${i + 1} with the remaining ${formatUSD(remaining)}`}
                        >
                          Fill
                        </InputGroupButton>
                      </InputGroupAddon>
                    )}
                  </InputGroup>
                  {badAmount(s.amount) ? (
                    <FieldError id={`split-${s.key}-amount-error`} className="mt-1 text-xs">
                      Enter an amount like 1,234.50
                    </FieldError>
                  ) : (
                    tried &&
                    gaps[i].amount && (
                      <FieldError id={`split-${s.key}-amount-error`} className="mt-1 text-xs">
                        Enter an amount.
                      </FieldError>
                    )
                  )}
                </TableCell>
                <TableCell className="pr-0 text-right">
                  {splits.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      data-remove
                      onClick={() => remove(s.key, i)}
                      aria-label={`Remove split ${i + 1}`}
                      className="text-muted-foreground"
                    >
                      <Trash2 />
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <Button ref={addRef} type="button" variant="outline" size="sm" onClick={add}>
            <Plus />
            Add split
          </Button>
          <div className="flex flex-wrap items-center gap-4">
            <div>
              <span className="mr-2 text-xs font-medium text-muted-foreground">
                Allocated
              </span>
              <span className="font-mono">
                <Money cents={sum} />
              </span>
            </div>
            <div>
              <span className="mr-2 text-xs font-medium text-muted-foreground">
                Remaining
              </span>
              <span
                className={cn(
                  "font-mono",
                  remaining < 0 && "text-negative",
                  remaining > 0 && "text-warning"
                )}
              >
                <Money cents={remaining} />
              </span>
            </div>
            {/* Said when it flips, not on every keystroke: the figures beside
                it are there to read (R-M61). */}
            <span role="status">
              <Badge variant={balanced ? "positive" : "warning"}>
                {balanced ? <CircleCheck /> : <TriangleAlert />}
                {balanced ? "Balanced" : "Off"}
              </Badge>
            </span>
          </div>
        </div>

        {tried && remaining !== 0 && (
          <FieldError>
            The parts must add up to {formatUSD(target)}:{" "}
            {remaining > 0 ? `${formatUSD(remaining)} is left to allocate.` : `they're ${formatUSD(-remaining)} over.`}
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
          <Button type="button" onClick={submit} aria-disabled={pending}>
            {pending && <Spinner />}
            {pending ? "Saving…" : splits.length === 1 ? "Save as one category" : "Save split"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
