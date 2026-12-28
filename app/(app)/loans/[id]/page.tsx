import Link from "next/link";
import { notFound } from "next/navigation";
import { Pencil, TriangleAlert } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import StatCard from "@/components/StatCard";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { accountOption, isReservedCode } from "@/lib/accounts";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { formatRate } from "@/lib/loanMath";
import { loanStandings, type LoanPaymentRow } from "@/lib/loans";
import { formatUSD } from "@/lib/money";
import { formatDate, formatMonthYear, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import LoanDialog from "../LoanDialog";
import { InterestButton, RemoveLoanButton, SplitPaymentsButton } from "../LoanButtons";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;

export async function generateMetadata({ params }: { params: Params }) {
  const { db } = await requireWorkspace();
  const loan = await db.loan.findUnique({ where: { id: (await params).id }, select: { name: true } });
  return { title: loan?.name ?? "Loan" };
}

const HEAD = "h-9 text-xs font-medium text-muted-foreground";
const NUM = "text-right font-mono tabular-nums";

const STATUS: Record<LoanPaymentRow["status"], { label: string; variant: "secondary" | "warning" | "outline" } | null> = {
  SPLIT: null,
  OPEN: { label: "Not split yet", variant: "warning" },
  LOCKED: { label: "Closed period", variant: "outline" },
  RETURNED: { label: "Returned: check its interest", variant: "warning" },
  OVERPAID: { label: "More than was owed", variant: "warning" },
};

export default async function LoanPage({ params }: { params: Params }) {
  const { db, workspace, role } = await requireWorkspace();
  const canEdit = mayEdit(role);
  const { id } = await params;
  const today = await companyToday(db);
  const [[standing], accounts] = await Promise.all([
    loanStandings(db, today, id),
    // The form's accounts, for someone who can use it.
    canEdit ? db.account.findMany({ where: { isArchived: false, type: { in: ["LIABILITY", "EXPENSE"] } }, orderBy: { code: "asc" } }) : [],
  ]);
  if (!standing) notFound();
  const { loan, payments, remaining, state } = standing;
  const open = payments.filter((p) => p.status === "OPEN").length;
  const last = remaining[remaining.length - 1];
  const late = remaining.filter((r) => r.due.getTime() < today.getTime()).length;
  // What isn't split yet leaves the books short by its interest, which the
  // payments below already show; anything past that needs a look.
  const unbooked = payments.filter((p) => p.status === "OPEN" || p.status === "LOCKED").reduce((s, p) => s + p.interestCents, 0);
  const apart = standing.ledgerCents + unbooked - state.balanceCents;

  return (
    <div>
      <PageHeader
        title={loan.name}
        subtitle={`${formatUSD(loan.amountCents)} at ${formatRate(loan.rateMilli)} over ${loan.termMonths} months, interest by the ${loan.interestMethod === "DAILY" ? "day" : "month"}`}
        actions={
          canEdit && (
          <>
            {open > 0 && <SplitPaymentsButton loanId={loan.id} count={open} />}
            <LoanDialog
              workspaceId={workspace.id}
              loan={{
                id: loan.id,
                name: loan.name,
                amountCents: loan.amountCents,
                rateMilli: loan.rateMilli,
                termMonths: loan.termMonths,
                startedOn: loan.startedOn,
                firstPaymentOn: loan.firstPaymentOn,
                paymentCents: loan.paymentCents,
                interestMethod: loan.interestMethod,
                openingBalanceCents: loan.openingBalanceCents,
                openingOn: loan.openingOn,
                autoSplit: loan.autoSplit,
                liabilityAccountId: loan.liabilityAccountId,
                interestAccountId: loan.interestAccountId,
              }}
              accounts={accounts.filter((a) => !isReservedCode(a.code)).map(accountOption)}
              today={toInputDate(today)}
            >
              <Button variant="outline">
                <Pencil />
                Edit
              </Button>
            </LoanDialog>
            <RemoveLoanButton id={loan.id} name={loan.name} />
          </>
          )
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Owed now" value={<Money cents={standing.ledgerCents} />} emphasized>
          On{" "}
          <Link href={`/accounts/${loan.liabilityAccountId}`} className="underline underline-offset-3">
            {loan.liabilityAccount.code} {loan.liabilityAccount.name}
          </Link>
        </StatCard>
        <StatCard label="Monthly payment" value={<Money cents={standing.paymentCents} />}>
          {remaining[0] ? `Next due ${formatDate(remaining[0].due)}` : "Nothing left to pay"}
        </StatCard>
        <StatCard label="Interest so far" value={<Money cents={standing.interestPaidCents} />}>
          On{" "}
          <Link href={`/accounts/${loan.interestAccountId}`} className="underline underline-offset-3">
            {loan.interestAccount.code} {loan.interestAccount.name}
          </Link>
        </StatCard>
        <StatCard label="Paid off" value={last ? formatMonthYear(last.due) : "Yes"}>
          {last ? (
            <>
              <Money cents={remaining.reduce((s, r) => s + r.interestCents, 0)} /> interest still to come
            </>
          ) : null}
        </StatCard>
      </div>

      {apart !== 0 && (
        <Alert className="mb-6">
          <TriangleAlert />
          <AlertTitle>
            The books and the loan&apos;s terms are <Money cents={Math.abs(apart)} /> apart
          </AlertTitle>
          <AlertDescription>
            <p>
              The books have <Money cents={standing.ledgerCents} /> owed on {loan.liabilityAccount.code}, the payments below leave{" "}
              <Money cents={state.balanceCents} />. Usually the money borrowed isn&apos;t filed to {loan.liabilityAccount.code} yet (for a loan
              that paid a seller directly, or began before these books, write it in the Journal), or a payment is still in another
              category.
            </p>
          </AlertDescription>
        </Alert>
      )}
      {late > 0 && (
        <Alert className="mb-6">
          <TriangleAlert />
          <AlertTitle>
            {late === 1 ? "A payment was due and isn't here" : `${late} payments were due and aren't here`}
          </AlertTitle>
          <AlertDescription>
            <p>
              Change the payment&apos;s category to {loan.liabilityAccount.code} {loan.liabilityAccount.name} on{" "}
              <Link href="/transactions" className="underline underline-offset-3">
                Transactions
              </Link>{" "}
              and it shows up below. The next ones are filed there by themselves.
            </p>
          </AlertDescription>
        </Alert>
      )}

      <h2 className="mb-2 font-heading text-lg font-medium">Paid</h2>
      <Card className="mb-8 gap-0 overflow-hidden py-0">
        {payments.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">
            No payments yet. File one to {loan.liabilityAccount.code} {loan.liabilityAccount.name} on Transactions.
          </p>
        ) : (
          <Table aria-label="Payments made">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-4`}>Date</TableHead>
                <TableHead className={HEAD}>Payment</TableHead>
                <TableHead className={`${HEAD} text-right`}>Paid</TableHead>
                <TableHead className={`${HEAD} text-right`}>Principal</TableHead>
                <TableHead className={`${HEAD} text-right`}>Interest</TableHead>
                <TableHead className={`${HEAD} text-right`}>Owed after</TableHead>
                <TableHead className="w-12 pr-4">
                  <span className="sr-only">Change</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {payments.map((p) => {
                const status = STATUS[p.status];
                return (
                  <TableRow key={p.id}>
                    <TableCell className="pl-4 whitespace-nowrap">{formatDate(p.date)}</TableCell>
                    <TableCell className="max-w-36 sm:max-w-64">
                      <div className="truncate" title={p.description}>
                        {p.description}
                      </div>
                      {status && (
                        <Badge variant={status.variant} className="mt-1">
                          {status.label}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={p.amountCents} />
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={p.principalCents} />
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={p.interestCents} />
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={p.balanceCents} />
                    </TableCell>
                    <TableCell className="pr-4 text-right">
                      {canEdit && p.transactionId && p.amountCents > 0 && p.status !== "LOCKED" && !p.hasOtherParts && (
                        <InterestButton
                          loanId={loan.id}
                          transactionId={p.transactionId}
                          amountCents={p.amountCents}
                          interestCents={p.interestCents}
                          date={formatDate(p.date)}
                        />
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Card>

      {remaining.length > 0 && (
        <>
          <h2 className="mb-2 font-heading text-lg font-medium">Still to pay</h2>
          <Card className="gap-0 overflow-hidden py-0">
            <Table aria-label="Amortization schedule">
              <TableHeader className="bg-muted/50">
                <TableRow className="hover:bg-transparent">
                  <TableHead className={`${HEAD} pl-4`}>No.</TableHead>
                  <TableHead className={HEAD}>Due</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Payment</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Principal</TableHead>
                  <TableHead className={`${HEAD} text-right`}>Interest</TableHead>
                  <TableHead className={`${HEAD} pr-4 text-right`}>Owed after</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {remaining.map((r) => (
                  <TableRow key={r.n}>
                    <TableCell className="pl-4 font-mono text-muted-foreground tabular-nums">{r.n}</TableCell>
                    <TableCell className="whitespace-nowrap">
                      {formatDate(r.due)}
                      {r.due.getTime() < today.getTime() && (
                        <Badge variant="warning" className="ml-2">
                          Not seen
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={r.paymentCents} />
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={r.principalCents} />
                    </TableCell>
                    <TableCell className={NUM}>
                      <Money cents={r.interestCents} />
                    </TableCell>
                    <TableCell className={`${NUM} pr-4`}>
                      <Money cents={r.balanceCents} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </>
      )}
    </div>
  );
}
