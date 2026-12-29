import Link from "next/link";
import { Camera, ChevronRight, FileText, ImageIcon } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import Pager from "@/components/Pager";
import ReportIntro from "@/components/ReportIntro";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatUSD } from "@/lib/money";
import { bankDay, formatDate } from "@/lib/period";
import { listReceipts } from "@/lib/receipts";
import { mayEdit } from "@/lib/roles";
import { pageParam, single } from "@/lib/searchParams";
import { companyTimeZone } from "@/lib/settings";
import AddReceipt from "./AddReceipt";

export const dynamic = "force-dynamic";
export const metadata = { title: "Receipts" };

const PER_PAGE = 50;

export default async function ReceiptsPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  const page = pageParam(single(await searchParams).page);
  const [{ rows, total }, timeZone] = await Promise.all([listReceipts(db, { skip: (page - 1) * PER_PAGE, take: PER_PAGE }), companyTimeZone(db)]);

  return (
    <div>
      <PageHeader title="Receipts" subtitle={total ? `${total} waiting for ${total === 1 ? "its transaction" : "their transactions"}` : undefined} actions={mayEdit(role) && <AddReceipt workspaceId={workspace.id} />} />
      {total === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Camera />
              </EmptyMedia>
              <EmptyTitle>No receipts waiting</EmptyTitle>
              <EmptyDescription>
                Photograph a receipt with your phone when you get it. Attach it to its transaction now, or leave it here until the bank sends the
                charge.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Card>
      ) : (
        <>
          <ReportIntro>Photos and files that aren&rsquo;t on a transaction yet. Open one to say how much and when, and pick the transaction it belongs to.</ReportIntro>
          <Card className="gap-0 overflow-hidden py-0">
            <ul className="divide-y">
              {rows.map((r) => (
                <li key={r.id}>
                  <Link href={`/receipts/${r.id}`} className="flex min-w-0 items-center gap-3 px-4 py-3 hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                    {r.contentType === "application/pdf" ? <FileText className="size-4 shrink-0 text-muted-foreground" /> : <ImageIcon className="size-4 shrink-0 text-muted-foreground" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm" title={r.amountCents !== null ? undefined : r.filename}>
                        {r.amountCents !== null ? <span className="font-mono">{formatUSD(r.amountCents)}</span> : r.filename}
                        {r.date && ` · ${formatDate(r.date)}`}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground" title={r.amountCents !== null ? r.filename : undefined}>
                        {r.amountCents !== null && `${r.filename} · `}Added {formatDate(bankDay(r.createdAt, timeZone))}
                      </span>
                    </span>
                    {r.likely && <Badge variant="positive">Likely match</Badge>}
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
          <Pager page={page} hasMore={total > page * PER_PAGE} href={(p) => `/receipts?page=${p}`} />
        </>
      )}
    </div>
  );
}
