"use client";

import { useRef, useState, useTransition } from "react";
import { Banknote, CircleAlert, Landmark, X } from "lucide-react";
import Link from "next/link";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import ConfirmButton from "@/components/ConfirmButton";
import DatePicker from "@/components/DatePicker";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import type { Deposit, InvoicePaymentRow } from "@/lib/invoices";
import { formatUSD, parseMoneyInput } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { runAction } from "@/lib/runAction";
import { cn } from "@/lib/utils";
import { matchPayment, recordPayment, removePayment, searchDeposits } from "../actions";

const dollars = (cents: number) => (cents / 100).toFixed(2);
const FUNDS = [
  { type: "ASSET" as const, label: "Cash or a bank" },
  { type: "LIABILITY" as const, label: "An owner took it" },
];

export default function InvoicePayments({
  invoiceId,
  openCents,
  payments,
  deposits,
  funds,
  today,
  canEdit,
}: {
  invoiceId: string;
  openCents: number;
  payments: InvoicePaymentRow[];
  deposits: Deposit[];
  funds: AccountOption[];
  today: string;
  canEdit: boolean;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle><h2>Payments</h2></CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {payments.length === 0 && <p className="text-sm text-muted-foreground">Nothing paid yet.</p>}
        {payments.length > 0 && (
          <ul className="divide-y text-sm">
            {payments.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-2 py-2 first:pt-0">
                <div className="min-w-0">
                  <p className="font-mono"><Money cents={p.amountCents} /></p>
                  <p className="truncate text-muted-foreground">
                    {formatDate(p.date)} ·{" "}
                    <Link href={`/transactions?q=${encodeURIComponent(p.description)}`} className="hover:underline">{p.description}</Link>
                  </p>
                  {p.amountCents < p.matchedCents && (
                    <p className="text-xs text-warning">
                      {p.amountCents === 0
                        ? "Its deposit was reversed, deleted or matched as a transfer, so it no longer counts."
                        : `The deposit changed since: ${formatUSD(p.matchedCents)} was matched.`}
                    </p>
                  )}
                </div>
                {canEdit && !p.locked && (
                  <ConfirmButton
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Take off the payment of ${formatUSD(p.amountCents)}`}
                    title="Take this payment off?"
                    description={
                      p.recorded
                        ? `You recorded it here, so its transaction for ${formatUSD(p.matchedCents)} is deleted from the books too.`
                        : "The deposit stays in your books as it is. The invoice is owed again."
                    }
                    confirm="Take it off"
                    done="Payment taken off."
                    run={() => removePayment(p.id)}
                  >
                    <X />
                  </ConfirmButton>
                )}
              </li>
            ))}
          </ul>
        )}
        {canEdit && openCents > 0 && (
          <div className="grid gap-2">
            <MatchDeposit invoiceId={invoiceId} openCents={openCents} deposits={deposits} />
            <RecordPayment invoiceId={invoiceId} openCents={openCents} funds={funds} today={today} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function AmountField({ id, value, onChange, help }: { id: string; value: string; onChange: (v: string) => void; help?: string }) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>Amount</FieldLabel>
      <InputGroup>
        <InputGroupAddon>$</InputGroupAddon>
        <InputGroupInput id={id} inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={(value !== "" && parseMoneyInput(value) === null) || undefined} />
      </InputGroup>
      {help && <FieldDescription>{help}</FieldDescription>}
    </Field>
  );
}

function MatchDeposit({ invoiceId, openCents, deposits: listed }: { invoiceId: string; openCents: number; deposits: Deposit[] }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [refile, setRefile] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [search, setSearch] = useState("");
  // What a search found, in place of the page's own list.
  const [found, setFound] = useState<Deposit[] | null>(null);
  const [searching, startSearch] = useTransition();
  const deposits = found ?? listed;
  const deposit = deposits.find((d) => d.id === picked);

  function look() {
    if (searching || pending) return;
    setPicked(null);
    setError(null);
    if (!search.trim()) return setFound(null);
    startSearch(async () => {
      const r = await runAction(() => searchDeposits({ invoiceId, search }), { quiet: true });
      if (r.ok) setFound(r.deposits);
      else setError(r.error);
    });
  }

  function pick(d: Deposit) {
    setPicked(d.id);
    setAmount(dollars(Math.min(openCents, d.availableCents)));
    setRefile(d.refile === "suggest");
    setError(null);
  }

  function submit() {
    if (pending) return;
    if (!deposit) return setError("Pick the deposit that paid it.");
    const amountCents = parseMoneyInput(amount);
    if (!amountCents) return setError("Enter an amount like 1,234.50.");
    setError(null);
    start(async () => {
      const r = await runAction(() => matchPayment({ invoiceId, transactionId: deposit.id, amountCents, refile: refile && deposit.refile !== "no" }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setOpen(false);
      toast.success(r.openCents === 0 ? "Paid in full" : `${formatUSD(r.openCents)} still owed`);
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        setOpen(o);
        setPicked(null);
        setError(null);
        setSearch("");
        setFound(null);
        const exact = listed.filter((d) => d.exact);
        if (o && exact.length === 1) pick(exact[0]);
      }}
    >
      <DialogTrigger asChild>
        <Button type="button">
          <Landmark />
          Match a deposit
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Which deposit paid it?</DialogTitle>
          <DialogDescription>{formatUSD(openCents)} is owed. Matching books nothing: the deposit is already in your books.</DialogDescription>
        </DialogHeader>
        {listed.length > 0 && (
          <form
            role="search"
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              look();
            }}
          >
            <Input type="search" aria-label="Find a deposit" placeholder="Find by name or amount" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={200} />
            <Button type="submit" variant="outline" aria-disabled={searching}>
              {searching && <Spinner />}
              Find
            </Button>
          </form>
        )}
        {found?.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">No deposit like that is free to match. Empty the box to see the newest again.</p>
        ) : deposits.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No deposit to match yet. Once the bank sends it, it is listed here. Cash, or a check into an account that isn&rsquo;t
            connected: record the payment instead.
          </p>
        ) : (
          <form
            className="contents"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <div role="radiogroup" aria-label="Deposits" className="max-h-72 divide-y overflow-y-auto border">
              {deposits.map((d) => (
                <label key={d.id} className={cn("flex cursor-pointer items-start gap-3 px-3 py-2 text-sm hover:bg-muted/50", d.id === picked && "bg-muted")}>
                  <input type="radio" name="deposit" checked={d.id === picked} onChange={() => pick(d)} className="mt-1 accent-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{d.description}</span>
                    <span className="block text-xs text-muted-foreground">
                      {formatDate(d.date)} · {d.accounts.join(", ")}
                      {d.exact && " · exactly what is owed"}
                    </span>
                  </span>
                  <span className="font-mono"><Money cents={d.availableCents} /></span>
                </label>
              ))}
            </div>
            {deposit && (
              <>
                <AmountField id="match-amount" value={amount} onChange={setAmount} help="Less than the whole is a part payment; the rest of a larger deposit can pay another invoice." />
                {deposit.refile !== "no" && (
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" checked={refile} onChange={(e) => setRefile(e.target.checked)} className="mt-1 accent-foreground" />
                    <span>
                      File the deposit by this invoice&rsquo;s lines
                      <span className="block text-xs text-muted-foreground">
                        Moves it from {deposit.accounts.join(", ")} to what you sold, with any sales tax set apart as owed.
                      </span>
                    </span>
                  </label>
                )}
              </>
            )}
            {error && (
              <Alert variant="destructive">
                <CircleAlert />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>Cancel</Button>
              <Button type="submit" aria-disabled={pending}>
                {pending && <Spinner />}
                Match it
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RecordPayment({ invoiceId, openCents, funds, today }: { invoiceId: string; openCents: number; funds: AccountOption[]; today: string }) {
  const cash = funds.find((a) => a.code === "1080")?.id ?? "";
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(today);
  const [amount, setAmount] = useState(dollars(openCents));
  const [fundsAccountId, setFunds] = useState(cash);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // A retry after a lost response finds the first booking instead of making a second.
  const reference = useRef<string | null>(null);

  function submit() {
    if (pending) return;
    const amountCents = parseMoneyInput(amount);
    if (!amountCents) return setError("Enter an amount like 1,234.50.");
    if (!fundsAccountId) return setError("Pick where the money went.");
    setError(null);
    reference.current ??= crypto.randomUUID();
    const clientReference = reference.current;
    start(async () => {
      const r = await runAction(() => recordPayment({ invoiceId, date, amountCents, fundsAccountId, clientReference }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setOpen(false);
      toast.success(r.openCents === 0 ? "Paid in full" : `${formatUSD(r.openCents)} still owed`);
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        setOpen(o);
        if (o) {
          setDate(today);
          setAmount(dollars(openCents));
          setFunds(cash);
          setError(null);
          reference.current = null;
        }
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          <Banknote />
          Record a payment
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Record a payment</DialogTitle>
          <DialogDescription>
            For money no connected bank will show: cash, or a check into an account Frac doesn&rsquo;t see. It is added to your
            books as income, so don&rsquo;t use it for a deposit that will arrive by itself.
          </DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="record-date">Paid on</FieldLabel>
              <DatePicker id="record-date" aria-label="Paid on" value={date} onChange={setDate} className="w-full" />
            </Field>
            <AmountField id="record-amount" value={amount} onChange={setAmount} />
          </div>
          <Field>
            <FieldLabel htmlFor="record-funds">Where the money went</FieldLabel>
            <AccountCombobox id="record-funds" aria-label="Where the money went" accounts={funds} value={fundsAccountId} onChange={setFunds} groups={FUNDS} className="w-full" />
          </Field>
          {error && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>Cancel</Button>
            <Button type="submit" aria-disabled={pending}>
              {pending && <Spinner />}
              Record payment
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
