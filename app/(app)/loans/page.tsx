import Link from "next/link";
import { Landmark, Plus } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { accountOption, isReservedCode } from "@/lib/accounts";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { formatRate } from "@/lib/loanMath";
import { loanStandings } from "@/lib/loans";
import { formatDate, formatMonthYear, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import LoanDialog from "./LoanDialog";

export const dynamic = "force-dynamic";

export const metadata = { title: "Loans" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

export default async function LoansPage() {
  const { db, workspace, role } = await requireWorkspace();
  const canEdit = mayEdit(role);
  const today = await companyToday(db);
  const [standings, accounts] = await Promise.all([
    loanStandings(db, today),
    // The form's accounts, for someone who can use it.
    canEdit ? db.account.findMany({ where: { isArchived: false, type: { in: ["LIABILITY", "EXPENSE"] } }, orderBy: { code: "asc" } }) : [],
  ]);
  const add = canEdit && (
    <LoanDialog workspaceId={workspace.id} accounts={accounts.filter((a) => !isReservedCode(a.code)).map(accountOption)} today={toInputDate(today)}>
      <Button>
        <Plus />
        Add loan
      </Button>
    </LoanDialog>
  );

  return (
    <div>
      <PageHeader title="Loans" subtitle={standings.length ? `${standings.length} on the books` : undefined} actions={standings.length && add ? add : undefined} />
      <ReportIntro>
        The bank only reports a loan payment as one amount. Part of it is interest, which is an expense, and the rest pays
        down what you owe. Add a loan&apos;s terms and its payments are split for you.
      </ReportIntro>
      {standings.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Landmark />
              </EmptyMedia>
              <EmptyTitle>No loans yet</EmptyTitle>
              <EmptyDescription>Have the loan agreement at hand: the amount, the rate, the term and the first payment date.</EmptyDescription>
            </EmptyHeader>
            {add && <EmptyContent>{add}</EmptyContent>}
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Loans">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-4`}>Loan</TableHead>
                <TableHead className={`${HEAD} text-right`}>Owed now</TableHead>
                <TableHead className={`${HEAD} text-right`}>Payment</TableHead>
                <TableHead className={HEAD}>Next due</TableHead>
                <TableHead className={`${HEAD} pr-4`}>Paid off</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {standings.map(({ loan, ...s }) => {
                const open = s.payments.filter((p) => p.status === "OPEN").length;
                const next = s.remaining[0];
                return (
                  <TableRow key={loan.id}>
                    <TableCell className="pl-4">
                      <Link href={`/loans/${loan.id}`} className="font-medium hover:underline">
                        {loan.name}
                      </Link>
                      <div className="text-xs text-muted-foreground">
                        {formatRate(loan.rateMilli)} over {loan.termMonths} months
                      </div>
                      {open > 0 && (
                        <Badge variant="warning" className="mt-1">
                          {open} to split
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      <Money cents={s.ledgerCents} />
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      <Money cents={s.paymentCents} />
                    </TableCell>
                    <TableCell className="text-muted-foreground">{next ? formatDate(next.due) : "Nothing"}</TableCell>
                    <TableCell className="pr-4 text-muted-foreground">
                      {next ? formatMonthYear(s.remaining[s.remaining.length - 1].due) : "Yes"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
