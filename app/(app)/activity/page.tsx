import Link from "next/link";
import { Bot, Code, History } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import { requireWorkspace } from "@/lib/auth/workspace";
import { listActivity } from "@/lib/activity";
import { formatDateTime } from "@/lib/period";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { single } from "@/lib/searchParams";

export const dynamic = "force-dynamic";

export const metadata = { title: "Activity" };

const HEAD = "h-9 text-xs font-medium tracking-wide text-muted-foreground uppercase";
const PAGE = 100;

type SP = Promise<{ before?: string; id?: string }>;

// Who changed the books, and how — a person in the app, or an assistant over
// MCP or a program over the REST API acting as one (lib/activity.ts, sweep S87). Syncs aren't listed: the
// bank's rows are the bank's; this is what people and their assistants did.
export default async function ActivityPage({ searchParams }: { searchParams: SP }) {
  const { db } = await requireWorkspace();
  const sp = single(await searchParams);
  const before = sp.before && !Number.isNaN(Date.parse(sp.before)) ? new Date(sp.before) : undefined;
  // One more than a page, to know whether there's an older one: with exactly
  // a page's worth, "Older" led to an empty page.
  const read = await listActivity(db, { limit: PAGE + 1, before, beforeId: before ? sp.id : undefined });
  const rows = read.slice(0, PAGE);
  const last = read.length > PAGE ? rows[rows.length - 1] : null;

  return (
    <div>
      <PageHeader title="Activity" subtitle="Who changed the books, and how" />
      <ReportIntro>
        Every change a person makes here — and every change an assistant makes through{" "}
        <Link href="/mcp" className="underline underline-offset-3">
          MCP
        </Link>{" "}
        or a program through the API on someone&rsquo;s behalf — newest first. Bank syncs aren&rsquo;t listed: those rows are the bank&rsquo;s.
      </ReportIntro>

      {rows.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <History />
              </EmptyMedia>
              {before ? (
                <EmptyTitle>No older changes</EmptyTitle>
              ) : (
                <>
                  <EmptyTitle>Nothing changed yet</EmptyTitle>
                  <EmptyDescription>Categorise a transaction or add one, and it shows up here.</EmptyDescription>
                </>
              )}
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <Table aria-label="Changes to the books">
            <TableHeader className="bg-muted/50">
              <TableRow className="hover:bg-transparent">
                <TableHead className={`${HEAD} w-48 pl-4`}>When</TableHead>
                <TableHead className={`${HEAD} w-56`}>Who</TableHead>
                <TableHead className={HEAD}>What</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="pl-4 align-top whitespace-nowrap text-muted-foreground">{formatDateTime(r.at)}</TableCell>
                  <TableCell className="align-top">
                    {/* A long address is cut short; the title has it whole (R-L92). */}
                    <div className="truncate" title={r.who}>
                      {r.who}
                    </div>
                    {r.via !== "web" && (
                      <Badge variant="secondary" className="mt-0.5">
                        {r.via === "api" ? <Code /> : <Bot />}
                        {r.client ?? (r.via === "api" ? "The API" : "An assistant")}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="align-top whitespace-normal">
                    <span className="font-medium">{r.action}</span>
                    {r.detail && <span className="text-muted-foreground"> · {r.detail}</span>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      {(last || before) && (
        <div className="mt-4 flex items-center justify-center gap-3">
          <Button variant="outline" asChild>
            {/* On the last page the link stays, a link to this page, dimmed
                and out of the tab order (as components/Pager.tsx does): taken
                away, it dropped the focus that followed it here to the top of
                the page. */}
            <Link
              href={
                last
                  ? `/activity?before=${encodeURIComponent(last.at.toISOString())}&id=${encodeURIComponent(last.id)}`
                  : `/activity?before=${encodeURIComponent(sp.before ?? "")}&id=${encodeURIComponent(sp.id ?? "")}`
              }
              aria-disabled={last ? undefined : true}
              tabIndex={last ? undefined : -1}
              prefetch={last ? undefined : false}
              scroll={last ? undefined : false}
            >
              Older
            </Link>
          </Button>
          {!last && rows.length > 0 && <span className="text-sm text-muted-foreground">No older changes</span>}
        </div>
      )}
    </div>
  );
}
