"use client";

import { useMemo, useState, useTransition } from "react";
import { CircleAlert, Plus } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import { addTransaction } from "./manualActions";
import { amountOrZero } from "@/lib/money";
import { badAmount } from "./amountField";
import { useDraftReference } from "./draftReference";
import { calendarDay } from "@/lib/period";
import { DUE_TO_FOUNDERS_CODE, isCashAccount } from "@/lib/accounts";
import type { AccountType } from "@/lib/types";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import DatePicker from "@/components/DatePicker";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

type Direction = "OUT" | "IN";
type Payer = "company" | "founder";

// What the money was for, in the order a founder would look: the usual case
// first, the balance-sheet cases (a SAFE received, a loan repaid) after.
const CATEGORY_GROUPS: Record<Direction, Array<{ type: AccountType; label: string }>> = {
  OUT: [
    { type: "EXPENSE", label: "Expense" },
    { type: "LIABILITY", label: "Paying down a liability" },
    { type: "ASSET", label: "Moving to another account" },
    { type: "EQUITY", label: "Equity" },
    { type: "INCOME", label: "Refunding income" },
  ],
  IN: [
    { type: "INCOME", label: "Income" },
    { type: "EQUITY", label: "Investment · SAFE, stock" },
    { type: "LIABILITY", label: "A loan" },
    { type: "ASSET", label: "Moving from another account" },
    { type: "EXPENSE", label: "Refund of an expense" },
  ],
};

// Hoisted: an inline array would defeat AccountCombobox's useMemo (L18).
// Every liability but Due to founders is offered, a loan as well as a card (R-L70).
const FUNDS_GROUPS: Array<{ type: AccountType; label: string }> = [
  { type: "ASSET", label: "Bank" },
  { type: "LIABILITY", label: "Card or other liability" },
];

/** What the dialog needs of an account — not the whole row (A5-27). */
type AddTransactionAccount = AccountOption & { isCash: boolean; currency: string };

/**
 * A transaction the bank feeds don't have, without a debit/credit grid: money
 * out or in, how much, what for, and whether the company or an owner paid.
 * The journal-entry form on the Journal page remains for everything else.
 */
export default function AddTransactionButton({ accounts }: { accounts: AddTransactionAccount[] }) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [direction, setDirection] = useState<Direction>("OUT");
  const [payer, setPayer] = useState<Payer>("company");
  // Null until a date is picked: an untouched draft is dated today when it is
  // opened, not the day the page was loaded — a tab left open overnight
  // defaulted to yesterday.
  const [pickedDate, setDate] = useState<string | null>(null);
  const date = pickedDate ?? calendarDay(new Date());
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [fundsAccountId, setFundsAccountId] = useState("");
  const [categoryAccountId, setCategoryAccountId] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Set once Add was pressed with something missing: from then on each
  // missing field says so.
  const [tried, setTried] = useState(false);
  // A retry after a response that never arrived gets the first booking back
  // instead of adding it twice; changed since, the server says the first landed.
  const reference = useDraftReference();

  const options = useMemo<AccountOption[]>(
    () => accounts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type })),
    [accounts]
  );
  const founders = accounts.find((a) => a.code === DUE_TO_FOUNDERS_CODE);
  // The company's own money: its banks — any marked as one, not only the
  // feeds' — and its card. A foreign-currency Wise account is left out: this
  // takes a USD amount, and booking one into a EUR account would leave its
  // native balance off from Wise's (A5-30).
  const fundsOptions = useMemo(
    () =>
      accounts
        .filter(
          (a) =>
            (a.type === "ASSET" && isCashAccount(a) && a.currency === "USD") ||
            (a.type === "LIABILITY" && a.code !== DUE_TO_FOUNDERS_CODE)
        )
        .map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type })),
    [accounts]
  );
  const funds = payer === "founder" ? founders?.id ?? "" : fundsAccountId;
  const categoryOptions = useMemo(
    () => options.filter((a) => a.id !== funds),
    [options, funds]
  );

  // Only a pick still on offer: the category picked before the same account
  // became the funds one (or the founder's 2600 was chosen) shows as
  // "Pick a category…", and must count as nothing picked.
  const category = categoryOptions.some((o) => o.id === categoryAccountId) ? categoryAccountId : "";

  // 0 for an empty or malformed amount: Add then says what's missing, and a
  // malformed one is marked as it is typed (L3).
  const amountCents = amountOrZero(amount);
  const missing = {
    amount: amountCents === 0 && !badAmount(amount),
    description: !description.trim(),
    funds: !funds,
    category: !category,
  };
  const ready = amountCents > 0 && !missing.description && !missing.funds && !missing.category && !!date;

  function reset() {
    setDirection("OUT");
    setPayer("company");
    setDate(null);
    setAmount("");
    setDescription("");
    setFundsAccountId("");
    setCategoryAccountId("");
    setError(null);
    setTried(false);
    reference.clear();
  }

  function submit() {
    if (pending) return;
    if (!ready) {
      // Not a disabled button that never says why: each gap is named beside
      // its field, and the first takes focus.
      setTried(true);
      const first = badAmount(amount) || missing.amount ? "add-txn-amount" : missing.description ? "add-txn-description" : missing.funds ? "add-txn-funds" : "add-txn-category";
      document.getElementById(first)?.focus();
      return;
    }
    setError(null);
    const clientReference = reference.current();
    start(async () => {
      const r = await runAction(
        () =>
          addTransaction({
            direction,
            date,
            description: description.trim(),
            amountCents,
            fundsAccountId: funds,
            categoryAccountId: category,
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
      toast.success(r.repeated ? "Already added — the first try went through" : "Transaction added");
    });
  }

  const out = direction === "OUT";

  return (
    <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
      <DialogTrigger asChild>
        <Button type="button">
          <Plus />
          Add transaction
        </Button>
      </DialogTrigger>

      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a transaction</DialogTitle>
          <DialogDescription>
            Something the bank feeds don&rsquo;t have: paid by an owner personally, from an
            account that isn&rsquo;t connected, or before the first bank existed.
          </DialogDescription>
        </DialogHeader>

        {/* A form, so Enter in the amount or description adds it (R-L70);
            `contents` keeps the dialog's spacing. */}
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
        <ToggleGroup
          type="single"
          spacing={0}
          variant="outline"
          value={direction}
          onValueChange={(v) => {
            if (!v) return;
            setDirection(v as Direction);
            setCategoryAccountId("");
          }}
          aria-label="Direction"
          className="w-full [&>*]:flex-1"
        >
          <ToggleGroupItem value="OUT">Money out</ToggleGroupItem>
          <ToggleGroupItem value="IN">Money in</ToggleGroupItem>
        </ToggleGroup>

        <div className="grid gap-4 sm:grid-cols-[11rem_1fr]">
          <Field>
            <FieldLabel htmlFor="add-txn-date">Date</FieldLabel>
            <DatePicker id="add-txn-date" value={date} onChange={setDate} className="w-full" aria-label="Date" />
          </Field>
          <Field>
            <FieldLabel htmlFor="add-txn-amount">Amount</FieldLabel>
            <InputGroup>
              <InputGroupAddon>$</InputGroupAddon>
              <InputGroupInput
                id="add-txn-amount"
                inputMode="decimal"
                placeholder="0.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                required
                aria-required
                aria-invalid={badAmount(amount) || (tried && missing.amount) || undefined}
                aria-describedby={badAmount(amount) || (tried && missing.amount) ? "add-txn-amount-error" : undefined}
              />
            </InputGroup>
            {badAmount(amount) ? (
              <FieldError id="add-txn-amount-error">Enter an amount like 1,234.50</FieldError>
            ) : (
              tried && missing.amount && <FieldError id="add-txn-amount-error">Enter the amount.</FieldError>
            )}
          </Field>
        </div>

        <Field>
          <FieldLabel htmlFor="add-txn-description">Description</FieldLabel>
          <Input
            id="add-txn-description"
            placeholder={out ? "Delaware registered agent, 2026" : "Wire from investor — SAFE"}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={200}
            required
            aria-required
            aria-invalid={(tried && missing.description) || undefined}
            aria-describedby={tried && missing.description ? "add-txn-description-error" : undefined}
          />
          {tried && missing.description && <FieldError id="add-txn-description-error">Say what it was.</FieldError>}
        </Field>

        <Field>
          {/* Labels the account picker, which isn't there when a founder paid. */}
          <FieldLabel htmlFor={payer === "company" ? "add-txn-funds" : undefined}>{out ? "Paid from" : "Received into"}</FieldLabel>
          <ToggleGroup
            type="single"
            spacing={0}
            variant="outline"
            size="sm"
            value={payer}
            onValueChange={(v) => v && setPayer(v as Payer)}
            aria-label={out ? "Paid from" : "Received into"}
          >
            <ToggleGroupItem value="company">A company account</ToggleGroupItem>
            <ToggleGroupItem value="founder" disabled={!founders}>
              An owner personally
            </ToggleGroupItem>
          </ToggleGroup>
          {payer === "company" ? (
            <AccountCombobox
              id="add-txn-funds"
              accounts={fundsOptions}
              value={fundsAccountId}
              onChange={setFundsAccountId}
              groups={FUNDS_GROUPS}
              placeholder="Which account…"
              aria-label={out ? "Paid from which account" : "Received into which account"}
              aria-required
              aria-invalid={tried && missing.funds}
              aria-describedby={tried && missing.funds ? "add-txn-funds-error" : undefined}
              className="w-full"
            />
          ) : (
            <FieldDescription>
              Booked to {founders?.code} {founders?.name}: the company owes it back.
              {out
                ? " Repaying them later is money out, paid down against the same account."
                : ""}
            </FieldDescription>
          )}
          {tried && missing.funds && <FieldError id="add-txn-funds-error">Pick the account.</FieldError>}
        </Field>

        <Field>
          <FieldLabel htmlFor="add-txn-category">What for</FieldLabel>
          <AccountCombobox
            id="add-txn-category"
            accounts={categoryOptions}
            value={category}
            onChange={setCategoryAccountId}
            groups={CATEGORY_GROUPS[direction]}
            placeholder="Pick a category…"
            aria-label="What for"
            aria-required
            aria-invalid={tried && missing.category}
            aria-describedby={tried && missing.category ? "add-txn-category-error" : undefined}
            className="w-full"
          />
          {tried && missing.category && <FieldError id="add-txn-category-error">Pick what it was for.</FieldError>}
        </Field>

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
          {/* Never disabled: while it runs focus stays put if it's refused
              (R-M60), and pressed early it says what's missing. */}
          <Button type="submit" aria-disabled={pending}>
            {pending && <Spinner />}
            {pending ? "Adding…" : out ? "Add money out" : "Add money in"}
          </Button>
        </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
