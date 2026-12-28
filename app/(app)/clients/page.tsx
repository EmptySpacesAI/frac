import { redirect } from "next/navigation";
import { cn } from "@/lib/utils";
import { BANK_LABEL } from "@/components/BankLogo";
import PageHeader from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { requireWorkspace } from "@/lib/auth/workspace";
import { clientCompanies, needsAttention, type ClientCompany } from "@/lib/clients";
import { formatAgo, formatDate } from "@/lib/period";
import { ROLE_LABEL } from "@/lib/roles";
import OpenCompany from "./OpenCompany";

export const dynamic = "force-dynamic";

export const metadata = { title: "Clients" };

// Every company of someone who keeps the books of several, and what each is
// waiting for. With one company there is nothing to compare: the sidebar has no
// link to it, and the address goes to the Overview.
export default async function ClientsPage() {
  const { userId, workspace, workspaces } = await requireWorkspace();
  if (workspaces.length < 2) redirect("/");
  const companies = await clientCompanies(userId);
  const waiting = companies.filter(needsAttention).length;
  const now = new Date();

  return (
    <div>
      <PageHeader
        title="Clients"
        subtitle={`${companies.length} companies · ${waiting === 0 ? "none needs you" : waiting === 1 ? "1 needs you" : `${waiting} need you`}`}
      />
      <Card className="gap-0 overflow-hidden py-0">
        <Table aria-label="Companies">
          <TableHeader>
            <TableRow>
              <TableHead>Company</TableHead>
              <TableHead className="text-right">To review</TableHead>
              <TableHead className="max-md:hidden">Banks</TableHead>
              <TableHead className="max-md:hidden">Closed through</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {companies.map((c) => (
              <TableRow key={c.id}>
                <TableRowHead className="whitespace-normal">
                  <OpenCompany id={c.id} next="/" label={`Open ${c.name}`} className="font-medium">
                    {c.name}
                  </OpenCompany>
                  <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                    {ROLE_LABEL[c.role]}
                    {c.id === workspace.id && <Badge variant="secondary">Open now</Badge>}
                  </div>
                  {/* A phone has no room for the last two columns: they sit under the name. */}
                  {c.unavailable ? (
                    <div className="mt-1 text-xs text-muted-foreground md:hidden">{UNAVAILABLE}</div>
                  ) : (
                    <div className="mt-1 space-y-0.5 text-xs md:hidden">
                      <Banks company={c} now={now} />
                      <div className="text-muted-foreground">{c.closedThrough ? `Closed through ${formatDate(c.closedThrough)}` : "Never closed"}</div>
                    </div>
                  )}
                </TableRowHead>
                <TableCell className="text-right tabular-nums">
                  {c.unavailable ? (
                    <span className="text-muted-foreground">
                      <span aria-hidden>—</span>
                      <span className="sr-only">Not known</span>
                    </span>
                  ) : c.toReview > 0 ? (
                    <OpenCompany
                      id={c.id}
                      next="/transactions?status=review"
                      label={`${c.toReview} to review in ${c.name}`}
                      className="justify-end font-medium text-warning max-md:min-h-11 max-md:min-w-11"
                    >
                      {c.toReview.toLocaleString("en-US")}
                    </OpenCompany>
                  ) : (
                    <span className="text-muted-foreground">0</span>
                  )}
                </TableCell>
                {c.unavailable ? (
                  <TableCell colSpan={2} className="text-muted-foreground max-md:hidden">
                    {UNAVAILABLE}
                  </TableCell>
                ) : (
                  <>
                    <TableCell className="max-md:hidden">
                      <Banks company={c} now={now} />
                    </TableCell>
                    <TableCell className="max-md:hidden">
                      {c.closedThrough ? formatDate(c.closedThrough) : <span className="text-muted-foreground">Never closed</span>}
                    </TableCell>
                  </>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

/** A company whose figures couldn't be read; the rest of the list still shows. */
const UNAVAILABLE = "Couldn't load this company's figures. Reload to try again.";

// The same three states, in the same words, as the Overview's feed line. The
// text says it too, so the dot is never the only signal.
function Banks({ company: c, now }: { company: ClientCompany; now: Date }) {
  if (c.banks === 0) return <span className="text-muted-foreground">No bank connected</span>;
  const fresh = c.syncedAt !== null && now.getTime() - c.syncedAt.getTime() < 24 * 60 * 60 * 1000;
  const dot = <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", c.failing.length ? "bg-negative" : fresh ? "bg-positive" : "bg-warning")} />;
  if (c.failing.length) {
    const names = c.failing.map((t) => BANK_LABEL[t]).join(", ");
    return (
      <OpenCompany id={c.id} next="/integrations" label={`${names} in ${c.name}: the last sync had a problem`} className="text-negative">
        {dot}
        {names}: last sync had a problem
      </OpenCompany>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {dot}
      {c.syncedAt ? `Synced ${formatAgo(c.syncedAt, now)}` : "Not synced yet"}
    </span>
  );
}
