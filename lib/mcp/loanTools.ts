import { z } from "zod";
import { companyToday } from "@/lib/companyClock";
import { addMonths, formatRate, parseRate } from "@/lib/loanMath";
import { loanStandings, saveLoan, setPaymentInterest, splitLoanPayments } from "@/lib/loans";
import { toCents } from "@/lib/money";
import { Refused } from "@/lib/result";
import { Code, Day, Dollars, accountByCode, day, parseDay, unchanged, unwrap, usd, type McpContext, type Registrar } from "./shared";

// Loans over MCP: the same lib/loans.ts the Loans page calls.

export function registerLoanTools(tool: Registrar, { db }: McpContext) {
  tool(
    "list_loans",
    {
      title: "List loans",
      status: ["Reading the loans…", "Loans ready"],
      description:
        "The loans on the register: terms, what is owed, the next payment and when it is paid off. With loan_id, also " +
        "every payment split into principal and interest, and the schedule still to come. A payment with status OPEN " +
        "hasn't been split yet: its figures are what split_loan_payment would book. owed is what the books say; " +
        "owed_by_terms is what the terms and the payments say, and the two differ when something is filed elsewhere.",
      input: { loan_id: z.string().min(1).optional().describe("One loan, with its payments and schedule.") },
      kind: "read",
    },
    async ({ loan_id }) => {
      const standings = await loanStandings(db, await companyToday(db), loan_id);
      if (loan_id && standings.length === 0) throw new Refused("No loan with that id. list_loans without one shows them all.");
      return {
        loans: standings.map(({ loan, ...s }) => ({
          loan_id: loan.id,
          name: loan.name,
          borrowed: usd(loan.amountCents),
          rate: formatRate(loan.rateMilli),
          term_months: loan.termMonths,
          started_on: day(loan.startedOn),
          interest_charged: loan.interestMethod === "DAILY" ? "by the day" : "by the month",
          monthly_payment: usd(s.paymentCents),
          loan_account: `${loan.liabilityAccount.code} ${loan.liabilityAccount.name}`,
          interest_account: `${loan.interestAccount.code} ${loan.interestAccount.name}`,
          splits_after_sync: loan.autoSplit,
          owed: usd(s.ledgerCents),
          owed_by_terms: usd(s.state.balanceCents),
          interest_paid: usd(s.interestPaidCents),
          payments_not_split: s.payments.filter((p) => p.status === "OPEN").length,
          next_due: s.remaining[0] ? day(s.remaining[0].due) : null,
          paid_off: s.remaining.length ? day(s.remaining[s.remaining.length - 1].due) : null,
          ...(loan_id
            ? {
                payments: s.payments.map((p) => ({
                  transaction_id: p.transactionId,
                  date: day(p.date),
                  description: p.description,
                  paid: usd(p.amountCents),
                  principal: usd(p.principalCents),
                  interest: usd(p.interestCents),
                  owed_after: usd(p.balanceCents),
                  status: p.status,
                })),
                schedule: s.remaining.map((r) => ({
                  number: r.n,
                  due: day(r.due),
                  payment: usd(r.paymentCents),
                  principal: usd(r.principalCents),
                  interest: usd(r.interestCents),
                  owed_after: usd(r.balanceCents),
                })),
              }
            : {}),
        })),
      };
    }
  );

  tool(
    "add_loan",
    {
      title: "Add a loan",
      status: ["Adding the loan…", "Loan added"],
      description:
        "Puts a loan on the register, from its agreement. It gets an account of its own unless loan_account_code names " +
        "one; file its payments there (categorize_transaction, which teaches the rule) and each is split into principal " +
        "and interest after the next sync. This books nothing: the money borrowed is a bank transaction to file to the " +
        "loan's account, or a journal entry when it never reached the bank.",
      input: {
        name: z.string().min(1).max(80),
        amount: Dollars().describe("What was borrowed, US dollars."),
        rate_percent: z.number().min(0).max(100).describe("The yearly rate: 6.875 for 6.875%. 0 for an interest-free loan."),
        term_months: z.number().int().min(1).max(600),
        first_payment_on: Day(),
        started_on: Day().optional().describe("The day it was borrowed. Defaults to a month before the first payment."),
        monthly_payment: Dollars().optional().describe("Only if the lender's differs from what the terms work out to. Without escrow or fees."),
        interest_by_the_day: z.boolean().optional().describe("true for a simple-interest loan, where paying late costs more. Defaults to by the month."),
        owed: Dollars().optional().describe("For a loan already being paid when the books began: what was still owed at the end of owed_on."),
        owed_on: Day().optional(),
        split_after_sync: z.boolean().optional().describe("false when the payment also carries escrow or fees. Defaults to true."),
        loan_account_code: Code().optional().describe("An existing liability account no other loan uses."),
        interest_account_code: Code().optional().describe("An existing expense account. Defaults to the interest account."),
      },
      kind: "write",
    },
    async (a) => {
      const rateMilli = parseRate(String(a.rate_percent));
      if (rateMilli === null) throw new Refused("Give the rate with at most three decimals, like 6.875.");
      const first = parseDay(a.first_payment_on);
      // A call repeated because its answer was lost isn't a second one.
      const same = await db.loan.findFirst({
        where: { name: a.name.trim(), amountCents: toCents(a.amount), firstPaymentOn: first },
        select: { id: true, liabilityAccount: { select: { code: true, name: true } } },
      });
      if (same) return unchanged({ loan_id: same.id, file_payments_to: `${same.liabilityAccount.code} ${same.liabilityAccount.name}`, already_there: true });
      const r = unwrap(
        await saveLoan(db, {
          name: a.name.trim(),
          amountCents: toCents(a.amount),
          rateMilli,
          termMonths: a.term_months,
          firstPaymentOn: first,
          startedOn: a.started_on ? parseDay(a.started_on) : addMonths(first, -1),
          paymentCents: a.monthly_payment === undefined ? null : toCents(a.monthly_payment),
          interestMethod: a.interest_by_the_day ? "DAILY" : "MONTHLY",
          openingBalanceCents: a.owed === undefined ? null : toCents(a.owed),
          openingOn: a.owed_on ? parseDay(a.owed_on) : null,
          autoSplit: a.split_after_sync ?? true,
          liabilityAccountId: a.loan_account_code ? (await accountByCode(db, a.loan_account_code)).id : null,
          interestAccountId: a.interest_account_code ? (await accountByCode(db, a.interest_account_code)).id : null,
        })
      );
      return { loan_id: r.id, file_payments_to: r.liabilityAccount };
    }
  );

  tool(
    "split_loan_payment",
    {
      title: "Split loan payments",
      status: ["Splitting the payments…", "Payments split"],
      description:
        "Splits payments filed to a loan into principal and interest. Without transaction_id: every one nobody has " +
        "split yet, by the loan's terms. With it: that one, by the terms, or with the interest the lender's statement " +
        "gives (0 makes it all principal). Leaves the closed period alone. A payment that also carries escrow or a fee " +
        "is split with split_transaction instead.",
      input: {
        loan_id: z.string().min(1),
        transaction_id: z.string().min(1).optional(),
        interest: z.number().min(0).max(1e10).optional().describe("US dollars of the payment that were interest. Only with transaction_id."),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async ({ loan_id, transaction_id, interest }) => {
      if (!transaction_id) {
        if (interest !== undefined) throw new Refused("Say which payment that interest is for: transaction_id, from list_loans.");
        if (!(await db.loan.findUnique({ where: { id: loan_id }, select: { id: true } }))) throw new Refused("No loan with that id.");
        const r = await splitLoanPayments(db, { loanId: loan_id });
        return r.split > 0 ? r : unchanged(r);
      }
      const r = unwrap(await setPaymentInterest(db, loan_id, transaction_id, interest === undefined ? null : toCents(interest)));
      return { principal: usd(r.principalCents), interest: usd(r.interestCents) };
    }
  );
}
