import Link from "next/link";
import { Download, Info, TriangleAlert } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import YearNav from "@/components/YearNav";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyNow } from "@/lib/companyClock";
import { year1099, type Contractor, type ContractorStatus } from "@/lib/form1099";
import { form1099Notes, maskedTin, necFileNote, partyName } from "@/lib/form1099Fields";
import { formatUSD } from "@/lib/money";
import { NO_PAYEE } from "@/lib/reports";
import { single } from "@/lib/searchParams";
import DetailsButton, { type PayeeChoice } from "./DetailsButton";

export const dynamic = "force-dynamic";

export const metadata = { title: "1099s" };

type SP = Promise<{ year?: string }>;

const STATUS: Record<ContractorStatus, { label: string; variant: "positive" | "warning" | "secondary" }> = {
  ready: { label: "Ready", variant: "positive" },
  incomplete: { label: "Needs details", variant: "warning" },
  unnamed: { label: "Nobody named", variant: "warning" },
  "by-hand": { label: "Work out by hand", variant: "warning" },
  "not-needed": { label: "None needed", variant: "secondary" },
  under: { label: "Paid less", variant: "secondary" },
};

/** Through March the year being filed is last year's. */
const FILING_MONTHS = 3;

// Who gets a 1099-NEC for a calendar year, what is still missing to send it,
// and the file to send it from (lib/form1099.ts).
export default async function Form1099Page({ searchParams }: { searchParams: SP }) {
  const { db, workspace, role } = await requireWorkspace();
  const sp = single(await searchParams);
  const [now, first] = await Promise.all([companyNow(db), db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } })]);
  const current = now.getFullYear();
  const began = Math.min(first?.date.getFullYear() ?? current, current);
  const years = Array.from({ length: Math.min(current - began + 1, 6) }, (_, i) => current - i);
  const asked = years.find((y) => String(y) === sp.year);
  const year = asked ?? (now.getMonth() < FILING_MONTHS && years.length > 1 ? current - 1 : current);

  const list = await year1099(db, year);
  const canEdit = role !== "VIEWER";
  // Payments that name nobody stay with the small ones when they are small.
  const isUnder = (c: Contractor) => c.status === "under" || (c.status === "unnamed" && c.totalCents < list.thresholdCents);
  const owed = list.contractors.filter((c) => !isUnder(c));
  const under = list.contractors.filter(isUnder);
  const ready = owed.filter((c) => c.status === "ready").length;
  const waiting = owed.filter((c) => c.status === "incomplete" || c.status === "unnamed" || c.status === "by-hand").length;
  const free: PayeeChoice[] = list.contractors.filter((c) => !c.party).flatMap((c) => c.payees).filter((p) => p.payee !== NO_PAYEE).map((p) => ({ payee: p.payee, totalCents: p.totalCents }));
  const line = `$${(list.thresholdCents / 100).toLocaleString("en-US")}`;

  const row = (c: Contractor) => (
    <li key={c.party?.id ?? c.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <span className="min-w-0 flex-1 basis-48">
        <span className="block truncate font-medium">{c.name}</span>
        <span className="block text-xs text-muted-foreground">
          {c.payments === 0 ? `Nothing booked in ${year}` : `${c.payments} ${c.payments === 1 ? "payment" : "payments"}`}
          {/* The bank's own words, so two people under one name can be told apart. */}
          {c.payees.length === 1 && c.status !== "unnamed" && ` · e.g. ${c.payees[0].example}`}
          {c.payees.length > 1 && ` · paid as ${c.payees.map((p) => p.payee).join(", ")}`}
          {canEdit && c.party?.tinLast4 && c.party.tinType && ` · ${c.party.tinType} ${maskedTin(c.party.tinType, c.party.tinLast4)}`}
          {c.status === "incomplete" && ` · missing: ${c.missing.join(", ")}`}
          {c.billedCents !== 0 && ` · ${formatUSD(c.billedCents)} of it is bills or prepayments, not money paid that day: count what was paid in ${year}`}
          {c.billedBeforeCents !== 0 && ` · and ${formatUSD(c.billedBeforeCents)} billed in ${year - 1} may have been paid in ${year}`}
          {c.status === "unnamed" && " · the bank's description doesn't say who was paid, so work these out by hand: they may be someone else's on this page"}
        </span>
      </span>
      <span className="font-mono">
        <Money cents={c.totalCents} />
      </span>
      <span className="flex w-full items-center justify-between gap-3 sm:w-56 sm:justify-end">
        <Badge variant={STATUS[c.status].variant}>{STATUS[c.status].label}</Badge>
        {canEdit && c.status !== "unnamed" && (c.party || c.payees[0]?.payee !== NO_PAYEE) && (
          <DetailsButton
            who="contractor"
            workspaceId={workspace.id}
            party={c.party}
            payee={c.name}
            choices={[...(c.party ? c.payees.map((p) => ({ payee: p.payee, totalCents: p.totalCents })) : []), ...free]}
            label={c.party ? "Edit" : "Add details"}
            about={c.name}
          />
        )}
      </span>
    </li>
  );

  return (
    <div>
      <PageHeader
        title="1099s"
        subtitle={`Contractors paid in ${year}${year === current ? " to date" : ""}`}
        actions={<YearNav years={years} year={year} current={current} fiscalStart={1} href={(y) => `/reports/1099?year=${y}`} />}
      />
      <ReportIntro>
        A US contractor or firm you paid {line} or more in {year} usually gets a 1099-NEC, and so does the IRS, by January 31, {year + 1}.
        Ask each of them for a W-9 and type in what it says.
      </ReportIntro>

      {list.unread.length > 0 && (
        <Alert variant="warning" className="mb-6">
          <TriangleAlert />
          <AlertTitle>{list.unread.length === 1 ? "One expense account isn't read here" : `${list.unread.length} expense accounts aren't read here`}</AlertTitle>
          <AlertDescription>
            <p>
              {list.unread.slice(0, 6).map((a) => `${a.code} ${a.name}`).join(", ")}
              {list.unread.length > 6 && ` and ${list.unread.length - 6} more`}: no tax line says what {list.unread.length === 1 ? "it is" : "they are"}. If
              contractors are paid from one, give it the contract labor line on the{" "}
              <Link href="/accounts" className="underline underline-offset-3">
                chart of accounts
              </Link>
              .
            </p>
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle as="h2">Paid {line} or more</CardTitle>
            <CardDescription>From {list.accounts.map((a) => `${a.code} ${a.name}`).join(", ") || "no account yet"}, added up by person.</CardDescription>
          </CardHeader>
          <CardContent>
            {owed.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nobody yet{under.some((c) => c.totalCents > 0) ? `: ${under.filter((c) => c.totalCents > 0).length} paid less, below` : ""}.
              </p>
            ) : (
              <ul className="divide-y text-sm">{owed.map(row)}</ul>
            )}
          </CardContent>
        </Card>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle as="h2">Your company</CardTitle>
              <CardDescription>The payer on every form.</CardDescription>
            </CardHeader>
            <CardContent className="flex-row items-center justify-between gap-4 text-sm">
              <span className="min-w-0">
                <span className="block font-medium">{(list.payer && partyName(list.payer)) || workspace.name}</span>
                <span className="block text-xs text-muted-foreground">
                  {list.payerMissing.length > 0
                    ? `Missing: ${list.payerMissing.join(", ")}`
                    : canEdit && list.payer?.tinType && list.payer.tinLast4
                      ? `${list.payer.tinType} ${maskedTin(list.payer.tinType, list.payer.tinLast4)} · ${list.payer.city}, ${list.payer.state}`
                      : "Complete"}
                </span>
              </span>
              {canEdit && (
                <DetailsButton who="company" workspaceId={workspace.id} party={list.payer} companyName={workspace.name} label={list.payer ? "Edit" : "Add details"} about="your company" />
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle as="h2">The file to send from</CardTitle>
              <CardDescription>
                {ready} ready{waiting > 0 ? `, ${waiting} still waiting` : ""}. One row a person, with whole taxpayer numbers: keep it somewhere safe and
                delete it once you have filed.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {role !== "OWNER" ? (
                <p className="text-sm text-muted-foreground">Only an owner can download it.</p>
              ) : ready > 0 && list.payerMissing.length === 0 ? (
                <Button asChild>
                  <a href={`/api/export/1099-nec?year=${year}&ws=${workspace.id}`}>
                    <Download />
                    Download {ready} {ready === 1 ? "row" : "rows"} (.csv)
                  </a>
                </Button>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {ready === 0 ? "There is something to download once one contractor is ready." : "Add your company's details to download it."}
                </p>
              )}
              <p className="text-xs text-muted-foreground">{necFileNote(year)}</p>
            </CardContent>
          </Card>
        </div>

        {under.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle as="h2">Paid less</CardTitle>
              <CardDescription>No form on these totals alone. If two of them are one person, tick both in their details and they are added up.</CardDescription>
            </CardHeader>
            <CardContent>
              <ul className="divide-y text-sm">{under.map(row)}</ul>
            </CardContent>
          </Card>
        )}
      </div>

      <ul className="mt-6 space-y-2 text-xs text-muted-foreground">
        {form1099Notes(year, formatUSD).map((n) => (
          <li key={n} className="flex gap-2">
            <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {n}
          </li>
        ))}
      </ul>
    </div>
  );
}
