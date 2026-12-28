import { House, Pencil, Plus } from "lucide-react";
import Money from "@/components/Money";
import PageHeader from "@/components/PageHeader";
import ReportIntro from "@/components/ReportIntro";
import StatCard from "@/components/StatCard";
import YearNav from "@/components/YearNav";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { requireWorkspace } from "@/lib/auth/workspace";
import { companyToday } from "@/lib/companyClock";
import { carriedInto, homeOfficeBasis, homeOfficeDeduction, homeOfficeYears, type HomeOfficeYear } from "@/lib/homeOffice";
import { COSTS, homeOfficeFigure, SIMPLIFIED_MAX_SQFT, type CostKey } from "@/lib/homeOfficeMath";
import { formatUSD } from "@/lib/money";
import { formatDate, toInputDate } from "@/lib/period";
import { mayEdit } from "@/lib/roles";
import { single } from "@/lib/searchParams";
import HomeOfficeDialog from "./HomeOfficeDialog";
import { OpenSettingsButton, RemoveHomeOfficeButton } from "./HomeOfficeButtons";

export const dynamic = "force-dynamic";

export const metadata = { title: "Home office" };

export default async function HomeOfficePage({ searchParams }: { searchParams: Promise<{ year?: string }> }) {
  const { db, workspace, role } = await requireWorkspace();
  const canEdit = mayEdit(role);
  // The business type is read once here, for the year shown and each earlier one carriedInto works out.
  const [today, basis] = await Promise.all([companyToday(db), homeOfficeBasis(db)]);
  const years = await homeOfficeYears(db, today);
  const asked = Number(single(await searchParams).year);
  const year = years.includes(asked) ? asked : years[0];
  const h = await homeOfficeDeduction(db, year, { basis });
  // Only a form asks for it, and after the year itself: its earlier years are each a profit and loss too.
  const carriedIn = canEdit && h.basis !== null && h.basis !== "REIMBURSE" ? await carriedInto(db, year, basis) : {};
  if (h.basis === null || h.basis === "REIMBURSE") {
    return (
      <div>
        <PageHeader title="Home office" />
        {h.basis === null ? <NoType /> : <PayItBack />}
      </div>
    );
  }
  const partner = h.basis === "PARTNER";
  const changed = h.offices.length > 0 && basis !== h.basis;
  const dialog = { workspaceId: workspace.id, year, partner, carriedIn };
  const add = canEdit && (
    <HomeOfficeDialog {...dialog}>
      <Button>
        <Plus />
        Add home office
      </Button>
    </HomeOfficeDialog>
  );

  return (
    <div>
      <PageHeader
        title="Home office"
        subtitle={h.offices.length ? `${formatUSD(h.deductionCents)} for ${year}` : undefined}
        actions={
          <>
            <YearNav years={years.slice(0, 6)} year={year} href={(y) => `/home-office?year=${y}`} />
            {partner && h.offices.length > 0 && !changed && add}
          </>
        }
      />
      <ReportIntro>
        {partner
          ? "Each partner deducts their own home office on their own return (Schedule E), when the partnership agreement has them pay for it themselves. So it isn't in these books."
          : "A room used regularly, and only, for the business is a deduction on the owner's return: Schedule C, line 30. It is worked out from the profit, so it isn't in these books."}
        {changed && ` This is ${year} as it was saved: the business type has changed since.`}
      </ReportIntro>
      {h.offices.length === 0 ? (
        <Card>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <House />
              </EmptyMedia>
              <EmptyTitle>No home office in {year}</EmptyTitle>
              <EmptyDescription>
                Either $5 a square foot, up to {SIMPLIFIED_MAX_SQFT} square feet, or the office&apos;s share of what the home cost. You can change the method each year.
              </EmptyDescription>
            </EmptyHeader>
            {add && <EmptyContent>{add}</EmptyContent>}
          </Empty>
        </Card>
      ) : (
        <div className="flex flex-col gap-8">
          {h.offices.map((o) => (
            <Office key={o.office.id} {...o} year={h} soFar={year === today.getUTCFullYear()} dialog={dialog} canEdit={canEdit} />
          ))}
        </div>
      )}
    </div>
  );
}

function Office({
  office: o,
  figure: f,
  year: h,
  soFar,
  dialog,
  canEdit,
}: HomeOfficeYear["offices"][number] & { year: HomeOfficeYear; soFar: boolean; canEdit: boolean; dialog: { workspaceId: string; year: number; partner: boolean; carriedIn: Record<string, number> } }) {
  const name = o.person ? `${o.person}'s home office` : "The home office";
  const loss = !dialog.partner && (h.profitCents ?? 0) < 0;
  const limited = f.deductionCents < f.beforeLimitCents;
  const simplified = o.method === "ACTUAL" ? homeOfficeFigure({ ...o, method: "SIMPLIFIED" }, f.limitCents) : null;
  const costs = (Object.keys(COSTS) as CostKey[]).filter((k) => o.costs[k] > 0);
  return (
    <section aria-label={name}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-medium">{o.person ? name : o.method === "SIMPLIFIED" ? "Simplified method" : "Actual costs"}</h2>
        {canEdit && (
        <div className="flex gap-2">
          <HomeOfficeDialog
            {...dialog}
            office={{
              id: o.id,
              person: o.person,
              method: o.method,
              officeSqft: o.officeSqft,
              homeSqft: o.homeSqft,
              startedOn: o.startedOn && toInputDate(o.startedOn),
              endedOn: o.endedOn && toInputDate(o.endedOn),
              costs: { ...o.costs },
              itemizes: o.itemizes,
              carriedInCents: o.carriedInCents,
              incomeCents: o.incomeCents,
            }}
          >
            <Button variant="outline" size="sm">
              <Pencil />
              Edit
            </Button>
          </HomeOfficeDialog>
          <RemoveHomeOfficeButton id={o.id} name={name} />
        </div>
        )}
      </div>
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Deduction" value={<Money cents={f.deductionCents} />} emphasized>
          {limited ? "Held to the limit" : f.limitCents === null ? "Before the limit" : undefined}
        </StatCard>
        <StatCard label="Before the limit" value={<Money cents={f.beforeLimitCents} />}>
          {f.share === null ? `${Math.min(o.officeSqft, SIMPLIFIED_MAX_SQFT)} sq ft at $5${f.months === 12 ? "" : `, ${f.months} of 12 months`}` : `${(f.share * 100).toFixed(1)}% of the home`}
        </StatCard>
        <StatCard
          label={dialog.partner ? "Their income from it" : `${loss ? "Loss" : "Profit"} before it${soFar ? ", so far" : ""}`}
          value={f.limitCents === null ? "Not given" : <Money cents={dialog.partner ? f.limitCents : Math.abs(h.profitCents ?? 0)} />}
        >
          {loss ? "So the limit is nothing" : "The deduction can't be more"}
        </StatCard>
        <StatCard label="Carried to a later year" value={<Money cents={f.carriedOutCents} />}>
          {o.method === "SIMPLIFIED" && limited ? "None, on this method" : undefined}
        </StatCard>
      </div>
      <Card>
        <CardContent>
          <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-2 text-sm">
            <Row label="Floor area">
              {o.officeSqft.toLocaleString("en-US")} sq ft{o.homeSqft ? ` of ${o.homeSqft.toLocaleString("en-US")}` : ""}
            </Row>
            <Row label="In use">
              {o.startedOn || o.endedOn ? `${formatDate(o.startedOn ?? new Date(Date.UTC(h.year, 0, 1)))} to ${formatDate(o.endedOn ?? new Date(Date.UTC(h.year, 11, 31)))}` : "The whole year"}
            </Row>
            {costs.map((k) => (
              <Row key={k} label={COSTS[k]}>
                <Money cents={o.costs[k]} />
              </Row>
            ))}
            {o.carriedInCents > 0 && (
              <Row label="Carried over from an earlier year">
                <Money cents={o.carriedInCents} />
              </Row>
            )}
          </dl>
          {h.addedBackCents > 0 && (
            <p className="mt-4 text-sm text-muted-foreground">
              The profit counts back in <Money cents={h.addedBackCents} /> the books have as a cost and Schedule C doesn&apos;t deduct: half of meals, gifts to charity, and
              what is marked not deductible.
            </p>
          )}
          {h.assetGainsCents > 0 && (
            <p className="mt-4 text-sm text-muted-foreground">
              The profit leaves out <Money cents={h.assetGainsCents} /> gained on equipment sold: that goes on Form 4797, not Schedule C.
            </p>
          )}
          {simplified && (
            <p className="mt-4 text-sm text-muted-foreground">
              The simplified method would give <Money cents={simplified.deductionCents} />. Depreciation of the home isn&apos;t counted here: if you own it, your
              preparer can add it on Form 8829.
            </p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-mono tabular-nums">{children}</dd>
    </>
  );
}

function NoType() {
  return (
    <Card>
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <House />
          </EmptyMedia>
          <EmptyTitle>What kind of business is it?</EmptyTitle>
          <EmptyDescription>A sole proprietor or a partner can deduct a home office. A corporation can&apos;t, but it can pay for one. Set the business type to go on.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <OpenSettingsButton />
        </EmptyContent>
      </Empty>
    </Card>
  );
}

// IRS Publication 463, "Accountable Plans".
function PayItBack() {
  return (
    <Card className="max-w-2xl">
      <CardHeader>
        <CardTitle as="h2">The company pays it back</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm leading-relaxed">
        <p>
          A corporation or a nonprofit has no home office deduction, and neither do the people it employs, owners included. It can pay someone back for the
          office instead. Done under an accountable plan, that is the company&apos;s expense and not their pay.
        </p>
        <ol className="list-decimal space-y-1 pl-5">
          <li>The company writes down what it will pay back, and how, before it pays.</li>
          <li>The person works out the office&apos;s share of rent, utilities, insurance and the like by floor area, and hands that in with the bills, within a reasonable time.</li>
          <li>The company pays that amount. Anything paid over it goes back.</li>
        </ol>
        <p>File each payment to the expense it is for, such as rent or utilities, with what they handed in attached to it. An amount paid without any of that is wages.</p>
      </CardContent>
    </Card>
  );
}
