"use client";

import { useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { Banknote, CircleAlert, Landmark, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import { announce } from "@/components/Announcer";
import ConfirmButton from "@/components/ConfirmButton";
import { DateField, FormField } from "@/components/FormDialog";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { retryReference, type Unanswered } from "@/lib/documentMath";
import type { Candidate, PaymentRow } from "@/lib/documentPayments";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { dollarsInput, formatUSD, parseMoneyInput } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { ACTION_FAILED, runAction } from "@/lib/runAction";
import { cn, notesGo } from "@/lib/utils";

const BAD_AMOUNT = "Enter an amount like 1,234.50.";

/** What is wrong, and with which field: said beside it, and the field takes focus. */
type Problem<F extends string> = { field: F | null; message: string } | null;

/** After a refused press: focus on the first field marked as the one at fault. */
const focusInvalid = (form: HTMLElement | null) => form?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();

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
    found: (n: number) => `${n} ${n === 1 ? "deposit" : "deposits"} found.`,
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
    found: (n: number) => `${n} ${n === 1 ? "payment" : "payments"} found.`,
    groups: [
      { type: "ASSET" as const, label: "Cash or a bank" },
      { type: "LIABILITY" as const, label: "An owner paid it" },
    ],
  },
};

type Answer<T> = Promise<({ ok: true } & T) | { ok: false; error: string }>;
/** The server actions of the page it is on. */
type PaymentActions = {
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
        <CardTitle as="h2">Payments</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {payments.length === 0 && <p className="text-sm text-muted-foreground">Nothing paid yet.</p>}
        {payments.length > 0 && (
          <ul className="divide-y text-sm">
            {payments.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-2 py-2 first:pt-0">
                <div className="min-w-0">
                  <p className="font-mono"><Money cents={p.amountCents} /></p>
                  {/* Wrapped, not cut: the bank's words are how one payment is told from another. */}
                  <p className="break-words text-muted-foreground">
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
            <MatchPayment kind={kind} words={words} documentId={documentId} openCents={openCents} listed={candidates} actions={actions} />
            <RecordPayment words={words} documentId={documentId} openCents={openCents} funds={funds} today={today} actions={actions} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** `error`: what Save refused it for. A figure that can't be read yet is said so as it is typed, not only marked. */
function AmountField({ value, onChange, help, error }: { value: string; onChange: (v: string) => void; help?: string; error?: string | null }) {
  const unreadable = value !== "" && parseMoneyInput(value) === null;
  return (
    <FormField label="Amount" required hint={help} error={error ?? (unreadable ? BAD_AMOUNT : null)}>
      {(a) => (
        <InputGroup>
          <InputGroupAddon>$</InputGroupAddon>
          <InputGroupInput {...a} inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
        </InputGroup>
      )}
    </FormField>
  );
}

type Words = (typeof WORDS)["invoice" | "bill"];

function MatchPayment({ kind, words, documentId, openCents, listed, actions }: { kind: "invoice" | "bill"; words: Words; documentId: string; openCents: number; listed: Candidate[]; actions: PaymentActions }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [refile, setRefile] = useState(false);
  const [fee, setFee] = useState(false);
  const [problem, setProblem] = useState<Problem<"amount">>(null);
  const error = problem?.field ? null : (problem?.message ?? null);
  const setError = (message: string | null) => setProblem(message ? { field: null, message } : null);
  const [pending, start] = useTransition();
  const form = useRef<HTMLFormElement>(null);
  // Paid in full, the page drops this whole panel, the dialog and its button with it.
  const keep = useFocusFallback();
  const [search, setSearch] = useState("");
  // What a search found, in place of the page's own list.
  const [found, setFound] = useState<Candidate[] | null>(null);
  const [searching, startSearch] = useTransition();
  const shown = found ?? listed;
  const chosen = shown.find((d) => d.id === picked);
  // The whole of a payout, and still short of what is owed: the processor may
  // have kept the rest. Only of a deposit: nobody keeps a fee from a bill's payment.
  const keptCents = kind === "invoice" && chosen?.imported && parseMoneyInput(amount) === chosen.availableCents ? openCents - chosen.availableCents : 0;

  function look() {
    if (searching || pending) return;
    setPicked(null);
    setError(null);
    if (!search.trim()) return setFound(null);
    startSearch(async () => {
      const r = await runAction(() => actions.search({ documentId, search }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setFound(r.candidates);
      // The list changes in place, which a screen reader doesn't see happen.
      announce(r.candidates.length === 0 ? words.notFound : words.found(r.candidates.length));
    });
  }

  function pick(d: Candidate) {
    setPicked(d.id);
    setAmount(dollarsInput(Math.min(openCents, d.availableCents)));
    setRefile(d.refile === "suggest");
    setFee(false);
    setError(null);
  }

  function submit() {
    if (pending) return;
    if (!chosen) return setError(words.pick);
    const amountCents = parseMoneyInput(amount);
    if (!amountCents) {
      flushSync(() => setProblem({ field: "amount", message: BAD_AMOUNT }));
      return focusInvalid(form.current);
    }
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
        <Button ref={keep} type="button">
          <Landmark />
          {words.match}
        </Button>
      </DialogTrigger>
      <DialogContent ref={keep} className="max-h-[90svh] overflow-y-auto sm:max-w-lg">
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
            {searching ? "Finding…" : "Find"}
          </Button>
        </form>
        {error && shown.length === 0 ? (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : found?.length === 0 ? (
          <p className="text-sm text-muted-foreground">{words.notFound}</p>
        ) : shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {words.none}
          </p>
        ) : (
          <form
            ref={form}
            className="contents"
            noValidate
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
                    {/* Wrapped, not cut: two rows from one payer differ only at the end. */}
                    <span className="block break-words">{d.description}</span>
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
                <AmountField
                  value={amount}
                  onChange={(v) => {
                    setAmount(v);
                    setProblem(null);
                  }}
                  help={words.part}
                  error={problem?.field === "amount" ? problem.message : null}
                />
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
                {pending ? "Matching…" : "Match it"}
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
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(today);
  const [amount, setAmount] = useState(dollarsInput(openCents));
  const [fundsAccountId, setFunds] = useState(cash);
  const [problem, setProblem] = useState<Problem<"amount" | "funds">>(null);
  const [pending, start] = useTransition();
  const form = useRef<HTMLFormElement>(null);
  // Paid in full, the page drops this whole panel, the dialog and its button with it.
  const keep = useFocusFallback();
  // A press that got no answer may have been booked all the same. Its
  // reference is kept until the server answers, through closing the dialog
  // and opening it again, so the same payment sent again finds the first
  // booking instead of making a second.
  const unanswered = useRef<Unanswered>(null);

  function submit() {
    if (pending) return;
    const amountCents = parseMoneyInput(amount);
    const wrong: Problem<"amount" | "funds"> = !amountCents ? { field: "amount", message: BAD_AMOUNT } : !fundsAccountId ? { field: "funds", message: words.pickFunds } : null;
    if (!amountCents || wrong) {
      flushSync(() => setProblem(wrong));
      return focusInvalid(form.current);
    }
    const next = retryReference(unanswered.current, `${date}|${amountCents}|${fundsAccountId}`, () => crypto.randomUUID());
    if (next === "changed") {
      // A different payment from the one that got no answer. Under the old
      // reference the server would call it done and book nothing; under a new
      // one it could be a second payment. So the page is read again first
      // (nothing came back to bring it), and the next press is a new payment.
      unanswered.current = null;
      router.refresh();
      return setProblem({ field: null, message: "The last try got no answer, so it may have been recorded all the same. The payments on the page have been reloaded: check them, then press Record payment again if this one is still missing." });
    }
    setProblem(null);
    unanswered.current = next.unanswered;
    const clientReference = next.reference;
    start(async () => {
      const r = await runAction(() => actions.record({ documentId, date, amountCents, fundsAccountId, clientReference }), { quiet: true });
      // Answered either way, booked or refused: only silence leaves the question open.
      if (r.ok || r.error !== ACTION_FAILED) unanswered.current = null;
      if (!r.ok) return setProblem({ field: null, message: r.error });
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
          setAmount(dollarsInput(openCents));
          setFunds(cash);
          setProblem(null);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button ref={keep} type="button" variant="outline">
          <Banknote />
          Record a payment
        </Button>
      </DialogTrigger>
      <DialogContent ref={keep}>
        <DialogHeader>
          <DialogTitle>Record a payment</DialogTitle>
          <DialogDescription>
            {words.record}
          </DialogDescription>
        </DialogHeader>
        <form
          ref={form}
          className="contents"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <DateField label="Paid on" required value={date} onChange={setDate} />
            <AmountField
              value={amount}
              onChange={(v) => {
                setAmount(v);
                setProblem(null);
              }}
              error={problem?.field === "amount" ? problem.message : null}
            />
          </div>
          <FormField label={words.funds} required error={problem?.field === "funds" ? problem.message : null}>
            {(a) => (
              <AccountCombobox
                {...a}
                aria-label={words.funds}
                accounts={funds}
                value={fundsAccountId}
                onChange={(id) => {
                  setFunds(id);
                  setProblem(null);
                }}
                groups={words.groups}
                className="w-full"
              />
            )}
          </FormField>
          {problem && !problem.field && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{problem.message}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>Cancel</Button>
            <Button type="submit" aria-disabled={pending}>
              {pending && <Spinner />}
              {pending ? "Recording…" : "Record payment"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
