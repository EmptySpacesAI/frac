import Link from "next/link";
import { Sparkles } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatDate } from "@/lib/period";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import Pager from "@/components/Pager";
import { mayEdit } from "@/lib/roles";
import { pageParam, single } from "@/lib/searchParams";
import ForgetRuleButton from "./ForgetRuleButton";

export const dynamic = "force-dynamic";

export const metadata = { title: "Rules" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

// Rules to a page, as the other lists: a company years in has thousands, and
// each row carries a confirmation dialog to hydrate.
const PAGE_SIZE = 100;

// What the books have been taught: one row per counterparty and direction,
// learned every time someone changes a category on Transactions. Visible so a
// wrong click can be found and forgotten instead of quietly steering every
// future transaction from that counterparty.
export default async function RulesPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const { db, role } = await requireWorkspace();
  // A viewer, the demo's visitor included, reads the rules and forgets none.
  const canEdit = mayEdit(role);
  const page = pageParam(single(await searchParams).page);
  const [total, read] = await Promise.all([
    db.categoryRule.count(),
    db.categoryRule.findMany({
      include: { account: { select: { id: true, code: true, name: true } } },
      // The id too: rules learned in one sweep share a time, and a page's
      // edge must not fall differently from one read to the next.
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE + 1,
    }),
  ]);
  const hasMore = read.length > PAGE_SIZE;
  const rules = hasMore ? read.slice(0, PAGE_SIZE) : read;

  return (
    <div>
      <PageHeader title="Rules" subtitle={`${total.toLocaleString("en-US")} learned`} />

      <ReportIntro>
        Every time you change a category on{" "}
        <Link href="/transactions" className="underline underline-offset-3">
          Transactions
        </Link>
        , the books learn: money in that direction from that counterparty goes
        to that account, on every future sync. Forget a rule here if it was a
        wrong click; lines it already moved stay put.
      </ReportIntro>

      {rules.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Sparkles />
              </EmptyMedia>
              {page > 1 ? (
                <>
                  <EmptyTitle>Nothing on this page</EmptyTitle>
                  <EmptyDescription>
                    <Link href="/rules">Back to the first page</Link>
                  </EmptyDescription>
                </>
              ) : (
                <>
                  <EmptyTitle>Nothing learned yet</EmptyTitle>
                  <EmptyDescription>Change a category on a transaction and it shows up here.</EmptyDescription>
                </>
              )}
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Category rules">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} pl-4`}>Counterparty</TableHead>
                <TableHead className={`${HEAD} w-24`}>Money</TableHead>
                <TableHead className={HEAD}>Goes to</TableHead>
                <TableHead className={`${HEAD} w-32`}>Learned</TableHead>
                {canEdit && (
                  <TableHead className="w-12 pr-4">
                    <span className="sr-only">Forget</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rules.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="pl-4 font-medium">{r.matchKey}</TableCell>
                  <TableCell>
                    <Badge variant={r.direction === "IN" ? "positive" : "secondary"}>
                      {r.direction === "IN" ? "In" : "Out"}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Link href={`/accounts/${r.account.id}`} className="hover:underline">
                      <span className="mr-2 text-muted-foreground">{r.account.code}</span>
                      {r.account.name}
                    </Link>
                  </TableCell>
                  <TableCell className={canEdit ? "text-muted-foreground" : "pr-4 text-muted-foreground"}>{formatDate(r.updatedAt)}</TableCell>
                  {canEdit && (
                    <TableCell className="pr-4 text-right">
                      <ForgetRuleButton id={r.id} label={r.matchKey} direction={r.direction === "IN" ? "in" : "out"} />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <Pager page={page} hasMore={hasMore} href={(p) => (p > 1 ? `/rules?page=${p}` : "/rules")} />
    </div>
  );
}
