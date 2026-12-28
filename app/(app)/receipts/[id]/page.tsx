import Link from "next/link";
import { redirect } from "next/navigation";
import { FileText, Paperclip } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { requireWorkspace } from "@/lib/auth/workspace";
import { formatUSD } from "@/lib/money";
import { bankDay, formatDate, toInputDate } from "@/lib/period";
import { matchesFor, readReceipt } from "@/lib/receipts";
import { mayEdit } from "@/lib/roles";
import { single } from "@/lib/searchParams";
import { companyTimeZone } from "@/lib/settings";
import { AttachButton, DeleteReceiptButton, ReceiptDetails } from "./ReceiptDetails";

export const dynamic = "force-dynamic";

type Params = Promise<{ id: string }>;

// The file's own name, so two open tabs can be told apart.
export async function generateMetadata({ params }: { params: Params }) {
  const { db } = await requireWorkspace();
  const r = await readReceipt(db, (await params).id);
  return { title: r ? r.filename : "Receipt" };
}

export default async function ReceiptPage({ params, searchParams }: { params: Params; searchParams: Promise<{ q?: string }> }) {
  const { id } = await params;
  const { db, role } = await requireWorkspace();
  const r = await readReceipt(db, id);
  // Attached or deleted: this is also where the button that did it lands.
  if (!r) redirect("/receipts");
  const search = single(await searchParams).q?.trim().slice(0, 200) || undefined;
  const [timeZone, matches] = await Promise.all([companyTimeZone(db), matchesFor(db, r, search)]);
  const added = bankDay(r.createdAt, timeZone);
  const canEdit = mayEdit(role);
  const known = r.amountCents !== null || r.date !== null;
  const file = `/api/receipts/${id}`;

  return (
    <div>
      <PageHeader
        title="Receipt"
        subtitle={
          <>
            <Link href="/receipts" className="underline underline-offset-3">All receipts</Link> · Added {formatDate(added)}
          </>
        }
        actions={canEdit && <DeleteReceiptButton id={id} />}
      />
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_26rem]">
        <Card className="gap-0 overflow-hidden py-0">
          <a href={file} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center justify-center bg-muted/40 text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
            {r.contentType === "application/pdf" ? (
              <span className="flex min-w-0 items-center gap-2 px-4 py-10 underline underline-offset-3">
                <FileText className="size-4 shrink-0" />
                <span className="truncate">{r.filename}</span>
              </span>
            ) : (
              // Its own bytes behind a session: nothing for Next's image optimizer.
              <img src={file} alt={`The receipt, ${r.filename}`} className="max-h-64 max-w-full object-contain lg:max-h-[70svh]" />
            )}
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        </Card>
        <div className="min-w-0 space-y-6">
          {canEdit && (
            <Card>
              <CardHeader>
                <CardTitle><h2>What it says</h2></CardTitle>
              </CardHeader>
              <CardContent>
                <ReceiptDetails id={id} amountCents={r.amountCents} date={toInputDate(r.date ?? added)} searched={!!search} />
              </CardContent>
            </Card>
          )}
          <Card className="gap-4">
            <CardHeader>
              <CardTitle><h2>{search ? "Found" : known ? "Likely transactions" : "Latest spending without a file"}</h2></CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <form role="search" className="flex gap-2">
                <Input type="search" name="q" aria-label="Find by name or amount" placeholder="Find by name or amount" defaultValue={search} key={search} maxLength={200} />
                <Button type="submit" variant="outline">Find</Button>
              </form>
              {matches.length === 0 ? (
                <p role="status" className="text-sm text-muted-foreground">
                  {search
                    ? "No transaction like that."
                    : known
                      ? "Nothing like it in your books yet. A card charge can take a few days to arrive; the receipt waits here until you attach it."
                      : "Nothing to attach it to yet."}
                </p>
              ) : (
                <ul className="divide-y border">
                  {matches.map((m) => (
                    <li key={m.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate" title={m.description}>{m.description}</span>
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          {formatDate(m.date)} · <Money cents={m.cents} signed />
                          {m.files > 0 && (
                            <span className="inline-flex items-center gap-0.5">
                              <Paperclip className="size-3" aria-hidden />
                              {m.files} {m.files === 1 ? "file" : "files"}
                            </span>
                          )}
                          {m.why && <Badge variant={m.why === "same" ? "positive" : "outline"}>{m.why === "same" ? "Same amount" : "With a tip?"}</Badge>}
                        </span>
                      </span>
                      {canEdit && <AttachButton receiptId={id} transactionId={m.id} label={`${m.description}, ${formatDate(m.date)}, ${formatUSD(m.cents, { signed: true })}`} />}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
