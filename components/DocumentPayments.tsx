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
import type { Candidate, PaymentRow } from "@/lib/documentPayments";
import { formatUSD, parseMoneyInput } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { runAction } from "@/lib/runAction";
import { cn, notesGo } from "@/lib/utils";

const dollars = (cents: number) => (cents / 100).toFixed(2);

// The same panel pays an invoice and a bill; only the words differ.
const WORDS = {
  invoice: {
    match: "Match a deposit",
    which: "Which deposit paid it?",
    already: "Matching books nothing: the deposit is already in your books.",
    none: "No deposit to match yet. Once the bank sends it, it is listed here. Cash, or a check into an account that isn’t connected: record the payment instead.",
    notFound: "No deposit like that is free to match. Empty the box to see the newest again.",
    gone: "Its deposit was reversed, deleted or matched as a transfer, so it no longer counts.",
    changed: "The deposit changed since",
    stays: "The deposit stays in your books as it is. The invoice is owed again.",
    part: "Less than the whole is a part payment; the rest of a larger deposit can pay another invoice.",
    refile: "File the deposit by this invoice’s lines",
    refileTo: "to what you sold, with any sales tax set apart as owed",
    record: "For money no connected bank will show: cash, or a check into an account Frac doesn’t see. It is added to your books as income, so don’t use it for a deposit that will arrive by itself.",
    funds: "Where the money went",
    pickFunds: "Pick where the money went.",
    pick: "Pick the deposit that paid it.",
    groups: [
      { type: "ASSET" as const, label: "Cash or a bank" },
      { type: "LIABILITY" as const, label: "An owner took it" },
    ],
  },
  bill: {
    match: "Match a payment",
    which: "Which payment paid it?",
    already: "Matching books nothing: the payment is already in your books.",
    none: "No payment to match yet. Once the bank or the card sends it, it is listed here. Paid in cash, or by an owner personally: record the payment instead.",
    notFound: "No payment like that is free to match. Empty the box to see the newest again.",
    gone: "Its payment was reversed, deleted or matched as a transfer, so it no longer counts.",
    changed: "The payment changed since",
    stays: "The payment stays in your books as it is. The bill is owed again.",
    part: "Less than the whole is a part payment; the rest of a larger payment can pay another bill.",
    refile: "File the payment by this bill’s lines",
    refileTo: "to what the bill was for",
    record: "For money no connected bank or card will show: cash, or an owner who paid personally. It is added to your books as spending, so don’t use it for a payment that will arrive by itself.",
    funds: "Paid from",
    pickFunds: "Pick what it was paid from.",
    pick: "Pick the payment that paid it.",
    groups: [
      { type: "ASSET" as const, label: "Cash or a bank" },
      { type: "LIABILITY" as const, label: "An owner paid it" },
    ],
  },
};

type Answer<T> = Promise<({ ok: true } & T) | { ok: false; error: string }>;
/** The server actions of the page it is on. */
export type PaymentActions = {
  search: (raw: { documentId: string; search: string }) => Answer<{ candidates: Candidate[] }>;
  match: (raw: { documentId: string; transactionId: string; amountCents: number; feeCents?: number; refile: boolean }) => Answer<{ amountCents: number; openCents: number }>;
  record: (raw: { documentId: string; date: string; amountCents: number; fundsAccountId: string; clientReference: string }) => Answer<{ openCents: number }>;
  remove: (paymentId: string) => Answer<{ deletedTransaction: boolean }>;
};

export default function DocumentPayments({
  kind,
  documentId,
  openCents,
  payments,
  candidates,
  funds,
  today,
  canEdit,
  actions,
}: {
  kind: "invoice" | "bill";
  documentId: string;
  openCents: number;
  payments: PaymentRow[];
  candidates: Candidate[];
  funds: AccountOption[];
  today: string;
  canEdit: boolean;
  actions: PaymentActions;
}) {
  const words = WORDS[kind];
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
                  {p.feeCents > 0 && (
                    <p className="text-xs text-muted-foreground">{formatUSD(p.amountCents - p.feeCents)} paid out, after a {formatUSD(p.feeCents)} fee.</p>
                  )}
                  {p.amountCents < p.matchedCents && (
                    <p className="text-xs text-warning">
                      {p.amountCents === 0
                        ? words.gone
                        : `${words.changed}: ${formatUSD(p.matchedCents)} was matched.`}
                    </p>
                  )}
                </div>
                {canEdit && !p.locked && (
                  <ConfirmButton
                    action={() => actions.remove(p.id)}
                    confirm={{
                      title: "Take this payment off?",
                      description: p.recorded
                        ? `You recorded it here, so its transaction for ${formatUSD(p.matchedCents)} is deleted from the books too.${notesGo(p.notes)}`
                        : words.stays,
                      yes: "Take it off", destructive: true,
                    }}
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Take off the payment of ${formatUSD(p.amountCents)}`}
                    done="Payment taken off."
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
            <MatchPayment words={words} documentId={documentId} openCents={openCents} listed={candidates} actions={actions} />
            <RecordPayment words={words} documentId={documentId} openCents={openCents} funds={funds} today={today} actions={actions} />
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

type Words = (typeof WORDS)["invoice" | "bill"];

function MatchPayment({ words, documentId, openCents, listed, actions }: { words: Words; documentId: string; openCents: number; listed: Candidate[]; actions: PaymentActions }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [refile, setRefile] = useState(false);
  const [fee, setFee] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [search, setSearch] = useState("");
  // What a search found, in place of the page's own list.
  const [found, setFound] = useState<Candidate[] | null>(null);
  const [searching, startSearch] = useTransition();
  const shown = found ?? listed;
  const chosen = shown.find((d) => d.id === picked);
  // The whole of a payout, and still short of what is owed: the processor may have kept the rest.
  const keptCents = chosen?.imported && parseMoneyInput(amount) === chosen.availableCents ? openCents - chosen.availableCents : 0;

  function look() {
    if (searching || pending) return;
    setPicked(null);
    setError(null);
    if (!search.trim()) return setFound(null);
    startSearch(async () => {
      const r = await runAction(() => actions.search({ documentId, search }), { quiet: true });
      if (r.ok) setFound(r.candidates);
      else setError(r.error);
    });
  }

  function pick(d: Candidate) {
    setPicked(d.id);
    setAmount(dollars(Math.min(openCents, d.availableCents)));
    setRefile(d.refile === "suggest");
    setFee(false);
    setError(null);
  }

  function submit() {
    if (pending) return;
    if (!chosen) return setError(words.pick);
    const amountCents = parseMoneyInput(amount);
    if (!amountCents) return setError("Enter an amount like 1,234.50.");
    setError(null);
    start(async () => {
      const r = await runAction(() => actions.match({ documentId, transactionId: chosen.id, amountCents, ...(fee && keptCents > 0 ? { feeCents: keptCents } : {}), refile: refile && chosen.refile !== "no" }), { quiet: true });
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
          {words.match}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{words.which}</DialogTitle>
          <DialogDescription>{formatUSD(openCents)} is owed. {words.already}</DialogDescription>
        </DialogHeader>
        <form
          role="search"
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            look();
          }}
        >
          <Input type="search" aria-label="Find by name or amount" placeholder="Find by name or amount" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={200} />
          <Button type="submit" variant="outline" aria-disabled={searching}>
            {searching && <Spinner />}
            Find
          </Button>
        </form>
        {error && shown.length === 0 ? (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : found?.length === 0 ? (
          <p role="status" className="text-sm text-muted-foreground">{words.notFound}</p>
        ) : shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {words.none}
          </p>
        ) : (
          <form
            className="contents"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <div role="radiogroup" aria-label={words.which} className="max-h-72 divide-y overflow-y-auto border">
              {shown.map((d) => (
                <label key={d.id} className={cn("flex cursor-pointer items-start gap-3 px-3 py-2 text-sm hover:bg-muted/50", d.id === picked && "bg-muted")}>
                  <input type="radio" name="paid-by" checked={d.id === picked} onChange={() => pick(d)} className="mt-1 accent-foreground" />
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
            {chosen && (
              <>
                <AmountField id="match-amount" value={amount} onChange={setAmount} help={words.part} />
                {keptCents > 0 && (
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" checked={fee} onChange={(e) => setFee(e.target.checked)} className="mt-1 accent-foreground" />
                    <span>
                      The other {formatUSD(keptCents)} is the fee that was kept
                      <span className="block text-xs text-muted-foreground">
                        Pays the invoice in full. The sale and the fee are in your books already, from the file you imported.
                      </span>
                    </span>
                  </label>
                )}
                {chosen.refile !== "no" && (
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" checked={refile} onChange={(e) => setRefile(e.target.checked)} className="mt-1 accent-foreground" />
                    <span>
                      {words.refile}
                      <span className="block text-xs text-muted-foreground">
                        Moves it from {chosen.accounts.join(", ")} {words.refileTo}.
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

function RecordPayment({
  words,
  documentId,
  openCents,
  funds,
  today,
  actions,
}: {
  words: Words;
  documentId: string;
  openCents: number;
  funds: AccountOption[];
  today: string;
  actions: PaymentActions;
}) {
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
    if (!fundsAccountId) return setError(words.pickFunds);
    setError(null);
    reference.current ??= crypto.randomUUID();
    const clientReference = reference.current;
    start(async () => {
      const r = await runAction(() => actions.record({ documentId, date, amountCents, fundsAccountId, clientReference }), { quiet: true });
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
            {words.record}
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
            <FieldLabel htmlFor="record-funds">{words.funds}</FieldLabel>
            <AccountCombobox id="record-funds" aria-label={words.funds} accounts={funds} value={fundsAccountId} onChange={setFunds} groups={words.groups} className="w-full" />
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
