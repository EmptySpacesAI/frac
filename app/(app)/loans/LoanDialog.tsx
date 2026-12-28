"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import FormDialog, { CheckField, DateField, FormField, TextField } from "@/components/FormDialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { amortizationSchedule, addMonths, monthlyPaymentCents, parseRate, termsProblem, type InterestMethod, type LoanTerms } from "@/lib/loanMath";
import { dollarsInput, formatUSD, parseMoneyInput } from "@/lib/money";
import { formatMonthYear, ledgerDay, toInputDate } from "@/lib/period";
import { saveLoan } from "./actions";

/** What the form edits: a plain object, as a loan read through Prisma can't cross to the browser. */
type LoanDraft = LoanTerms & {
  id: string;
  name: string;
  autoSplit: boolean;
  liabilityAccountId: string;
  interestAccountId: string;
};

const dollars = (cents: number | null) => (cents === null ? "" : dollarsInput(cents));

// Add a loan, or change its terms. The payment the terms work out to is shown
// as they're typed, so a wrong rate or term is seen against the lender's letter.
export default function LoanDialog({
  workspaceId,
  loan,
  accounts,
  today,
  children,
}: {
  workspaceId: string;
  loan?: LoanDraft;
  accounts: AccountOption[];
  today: string;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const seed = () => ({
    name: loan?.name ?? "",
    amount: dollars(loan?.amountCents ?? null),
    rate: loan ? String(loan.rateMilli / 1000) : "",
    term: loan ? String(loan.termMonths) : "",
    started: loan ? toInputDate(loan.startedOn) : today,
    first: loan ? toInputDate(loan.firstPaymentOn) : toInputDate(addMonths(ledgerDay(today)!, 1)),
    payment: dollars(loan?.paymentCents ?? null),
    method: (loan?.interestMethod ?? "MONTHLY") as InterestMethod,
    underWay: !!loan?.openingOn,
    owed: dollars(loan?.openingBalanceCents ?? null),
    owedOn: loan?.openingOn ? toInputDate(loan.openingOn) : today,
    liability: loan?.liabilityAccountId ?? "",
    interest: loan?.interestAccountId ?? "",
    auto: loan?.autoSplit ?? true,
  });
  const [f, setF] = useState(seed);
  const [tried, setTried] = useState(false);
  const set = <K extends keyof typeof f>(k: K) => (v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  const term = /^\d{1,3}$/.test(f.term.trim()) ? Number(f.term) : 0;
  const terms: LoanTerms = {
    amountCents: parseMoneyInput(f.amount) ?? 0,
    rateMilli: parseRate(f.rate) ?? -1,
    termMonths: term,
    startedOn: ledgerDay(f.started)!,
    firstPaymentOn: ledgerDay(f.first)!,
    paymentCents: f.payment.trim() ? parseMoneyInput(f.payment) : null,
    interestMethod: f.method,
    openingBalanceCents: f.underWay ? parseMoneyInput(f.owed) : null,
    openingOn: f.underWay ? ledgerDay(f.owedOn)! : null,
  };
  const wrong = {
    name: f.name.trim() ? null : "Give it a name.",
    amount: terms.amountCents > 0 ? null : "Type an amount, like 25,000.",
    rate: terms.rateMilli >= 0 ? null : "Type a percentage, like 6.875.",
    term: term >= 1 && term <= 600 ? null : "A number of months, up to 600.",
    payment: !f.payment.trim() || (terms.paymentCents ?? 0) > 0 ? null : "Type an amount, or leave it empty.",
    owed: !f.underWay || terms.openingBalanceCents !== null ? null : "Type what was owed that day.",
  };
  const complete = Object.values(wrong).every((w) => w === null);
  const problem = complete ? termsProblem(terms) : null;
  const plan = complete && !problem ? amortizationSchedule(terms) : null;
  const said = (k: keyof typeof wrong) => (tried ? wrong[k] : null);

  return (
    <FormDialog
      trigger={children}
      title={loan ? "Edit loan" : "Add a loan"}
      description="From the loan agreement. Payments filed to the loan are then split into principal and interest."
      submitLabel={loan ? "Save" : "Add loan"}
      wide
      onOpen={() => {
        if (loan) setF(seed());
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (!complete) return null;
        return async () => {
          const r = await saveLoan(workspaceId, loan?.id ?? null, {
            ...terms,
            name: f.name,
            startedOn: f.started,
            firstPaymentOn: f.first,
            openingOn: f.underWay ? f.owedOn : null,
            liabilityAccountId: f.liability || null,
            interestAccountId: f.interest || null,
            autoSplit: f.auto,
          });
          if (r.ok) {
            toast.success(loan ? "Loan saved." : `Added ${f.name.trim()}.`);
            if (!loan) {
              setF(seed());
              router.push(`/loans/${r.id}`);
            }
          }
          return r;
        };
      }}
    >
      <TextField label="Name" value={f.name} onChange={set("name")} required placeholder="Van loan" maxLength={80} error={said("name")} />
      <div className="grid gap-4 sm:grid-cols-3">
        <TextField label="Amount borrowed" value={f.amount} onChange={set("amount")} required placeholder="25,000" numeric error={said("amount")} />
        <TextField label="Yearly rate, %" value={f.rate} onChange={set("rate")} required placeholder="6.875" numeric error={said("rate")} hint="0 if there is none" />
        <TextField label="Term in months" value={f.term} onChange={set("term")} required placeholder="60" numeric error={said("term")} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <DateField label="Borrowed on" value={f.started} onChange={set("started")} required />
        <DateField label="First payment due" value={f.first} onChange={set("first")} required />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Monthly payment"
          value={f.payment}
          onChange={set("payment")}
          numeric
          placeholder={complete ? dollars(monthlyPaymentCents({ ...terms, paymentCents: null })) : "Worked out"}
          error={said("payment")}
          hint="Only if the lender's is different. Without escrow or fees."
        />
        <FormField label="Interest is charged" hint={f.method === "DAILY" ? "Paying late costs more. Common for vehicle and SBA loans." : "The same whatever day you pay. Common for mortgages and bank loans."}>
          {(a) => (
            <Select value={f.method} onValueChange={(v) => set("method")(v as InterestMethod)}>
              <SelectTrigger {...a} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="MONTHLY">By the month</SelectItem>
                <SelectItem value="DAILY">By the day</SelectItem>
              </SelectContent>
            </Select>
          )}
        </FormField>
      </div>
      <CheckField
        label="Already paying it when these books began"
        hint="Then give what was still owed, from a lender statement. Payments up to that day aren't counted here."
        checked={f.underWay}
        onChange={set("underWay")}
      />
      {f.underWay && (
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Still owed" value={f.owed} onChange={set("owed")} required placeholder="18,400" numeric error={said("owed")} />
          <DateField label="At the end of" value={f.owedOn} onChange={set("owedOn")} required />
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField label="Loan account" hint="Each loan needs its own. File its payments here.">
          {(a) => (
            <AccountCombobox
              {...a}
              accounts={accounts}
              groups={[{ type: "LIABILITY" }]}
              value={f.liability}
              onChange={set("liability")}
              emptyOption={loan ? undefined : "A new account for it"}
              className="w-full"
            />
          )}
        </FormField>
        <FormField label="Interest account">
          {(a) => (
            <AccountCombobox
              {...a}
              accounts={accounts}
              groups={[{ type: "EXPENSE" }]}
              value={f.interest}
              onChange={set("interest")}
              emptyOption={loan ? undefined : "Interest Expense"}
              className="w-full"
            />
          )}
        </FormField>
      </div>
      <CheckField
        label="Split its payments after each sync"
        hint="Turn this off if the payment also carries escrow or fees, and split those on Transactions."
        checked={f.auto}
        onChange={set("auto")}
      />
      {problem && <p className="text-sm text-destructive">{problem}</p>}
      {plan && plan.length > 0 && (
        <p className="rounded-md bg-muted/60 px-3 py-2 text-sm" aria-live="polite">
          <span className="font-mono">{formatUSD(monthlyPaymentCents(terms))}</span> a month until {formatMonthYear(plan[plan.length - 1].due)},{" "}
          <span className="font-mono">{formatUSD(plan.reduce((s, r) => s + r.interestCents, 0))}</span> interest {f.underWay ? "still to pay" : "in all"}.
        </p>
      )}
    </FormDialog>
  );
}
