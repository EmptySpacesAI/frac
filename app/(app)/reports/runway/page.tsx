import PageHeader from "@/components/PageHeader";
import Money from "@/components/Money";
import { requireWorkspace } from "@/lib/auth/workspace";
import ReportIntro from "@/components/ReportIntro";
import { foreignCashNote } from "@/lib/accounts";
import { formatUSD, parseMoneyInput } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { cn } from "@/lib/utils";
import StatCard from "@/components/StatCard";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowHead,
} from "@/components/ui/table";
import RunwayForm from "./RunwayForm";
import { single } from "@/lib/searchParams";
import {
  activeBanks,
  BASELINE_LABEL,
  formatRunway,
  isBaselineId,
  NO_BANK,
  runwayFor,
  runwayScenarios,
  type BaselineId,
  type Runway,
} from "@/lib/runway";

export const dynamic = "force-dynamic";

export const metadata = { title: "Runway" };

const HEAD = "h-9 text-xs font-medium text-muted-foreground";

type SP = Promise<{
  baseline?: string;
  oneTime?: string;
  monthlyRevenue?: string;
}>;

// A dollar figure typed into the what-if form, in cents, read as every money
// field is: a link edited by hand to "5000abc" is no amount, not 5000.
// Anything unparseable, negative or absurd is 0 (L21).
function centsParam(s: string | undefined): number {
  const cents = parseMoneyInput(s ?? "");
  return cents !== null && cents > 0 && cents < 1e14 ? cents : 0;
}

// Past the longest runway shown there is no date to name, only how far off it is.
const outOfCash = (r: Runway) =>
  r.kind === "months" ? (r.outDate ? formatDate(r.outDate) : formatRunway(r)) : r.kind === "out" ? "Now" : "—";

export default async function RunwayPage({ searchParams }: { searchParams: SP }) {
  const { db } = await requireWorkspace();
  const sp = single(await searchParams);
  // Last month by default — the basis of the Overview's figure, so "Model it"
  // opens on the number that was clicked.
  const baseline: BaselineId = isBaselineId(sp.baseline) ? sp.baseline : "lastMonth";
  const oneTime = centsParam(sp.oneTime);
  const monthlyRevenue = centsParam(sp.monthlyRevenue);

  // Months on the company's clock, as on the Overview (R-M17).
  const now = await companyNow(db);
  const { allBalances, cashOnHand, cardOwed, spendable, hasBank, scenarios } = await runwayScenarios(db, now);
  const bankCount = activeBanks(allBalances).length;
  const fxNote = foreignCashNote(allBalances);

  const active = scenarios.find((s) => s.id === baseline)!;
  const adjustedBurn = active.burnPerMonth === null ? null : active.burnPerMonth - monthlyRevenue;
  const adjustedCash = spendable - oneTime;
  const adjusted = hasBank ? runwayFor(adjustedCash, adjustedBurn, now) : NO_BANK;
  const runwayDelta =
    active.runway.kind === "months" && adjusted.kind === "months"
      ? adjusted.months - active.runway.months
      : null;

  return (
    <div>
      <PageHeader
        title="Runway"
        subtitle="How long your cash lasts at current burn, under different baselines."
      />

      <ReportIntro>
        Use this to answer &ldquo;can we afford X?&rdquo; — compare runway under
        different burn windows (last month / 3 mo / 6 mo / 12 mo / YTD) and
        model a one-time spend (bonus, hardware) or new monthly revenue to see
        the impact.
      </ReportIntro>

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="Cash on hand" value={<Money cents={cashOnHand} />}>
          Across {bankCount} bank {bankCount === 1 ? "account" : "accounts"} with activity
          {fxNote && <div className="mt-1">{fxNote}</div>}
        </StatCard>
        <StatCard label="Owed on cards" value={<Money cents={cardOwed} />}>
          Already in burn, still to leave the bank
        </StatCard>
        <StatCard label="Runway cash" value={<Money cents={spendable} />} emphasized>
          Cash on hand less what&rsquo;s owed on cards
        </StatCard>
      </div>

      <Card className="mb-6 gap-0 overflow-hidden py-0">
        <CardHeader className="border-b pt-4">
          <CardTitle as="h2">Runway under each baseline</CardTitle>
          <CardDescription>
            Gross burn = what was spent in the window ÷ the months the books cover. Depreciation isn&rsquo;t
            spending and is left out. Net burn takes sales revenue (4000–4099) off — what investors usually mean by
            burn; gross is the cautious figure, since an invoice may not repeat. A window the books cover less than half a month of reads &ldquo;—&rdquo;.
          </CardDescription>
        </CardHeader>
        <Table aria-label="Runway under each baseline">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={`${HEAD} pl-4`}>Baseline</TableHead>
              <TableHead className={`${HEAD} text-right`}>Gross burn / mo</TableHead>
              <TableHead className={`${HEAD} text-right`}>Runway</TableHead>
              <TableHead className={`${HEAD} text-right`}>Net burn / mo</TableHead>
              <TableHead className={`${HEAD} text-right`}>Runway (net)</TableHead>
              <TableHead className={`${HEAD} pr-4 text-right`}>Out of cash</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {scenarios.map((s) => (
              <TableRow key={s.id}>
                <TableRowHead className="py-2.5 pl-4">{BASELINE_LABEL[s.id]}</TableRowHead>
                <TableCell className="py-2.5 text-right font-mono">
                  {s.burnPerMonth === null ? "—" : <Money cents={s.burnPerMonth} />}
                </TableCell>
                <TableCell className={cn("py-2.5 text-right font-mono", s.runway.kind === "out" && "text-negative")}>
                  {formatRunway(s.runway)}
                </TableCell>
                <TableCell className="py-2.5 text-right font-mono">
                  {s.netBurnPerMonth === null ? "—" : formatUSD(s.netBurnPerMonth, { signed: true })}
                </TableCell>
                <TableCell className={cn("py-2.5 text-right font-mono", s.netRunway.kind === "out" && "text-negative")}>
                  {formatRunway(s.netRunway)}
                </TableCell>
                <TableCell className="py-2.5 pr-4 text-right text-muted-foreground">{outOfCash(s.runway)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle as="h2">What if?</CardTitle>
          <CardDescription>
            Tweak the inputs to see how a one-off spend or new revenue changes runway.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <RunwayForm
            initialBaseline={baseline}
            initialOneTime={oneTime / 100}
            initialMonthlyRevenue={monthlyRevenue / 100}
          />
        </CardContent>
      </Card>

      <Card className="gap-0 overflow-hidden py-0">
        <CardHeader className="border-b pt-4">
          <CardTitle as="h2">Adjusted scenario</CardTitle>
          <CardDescription>
            {BASELINE_LABEL[baseline]} gross burn
            {oneTime > 0 ? `, minus ${formatUSD(oneTime)} one-time` : ""}
            {monthlyRevenue > 0 ? `, plus ${formatUSD(monthlyRevenue)}/mo income` : ""}
            .
          </CardDescription>
        </CardHeader>
        {/* What Apply changed, said to a screen reader (R-M58). */}
        <p className="sr-only" aria-live="polite">
          {adjusted.kind === "unknown"
            ? "Adjusted runway can't be worked out yet."
            : `Adjusted runway ${formatRunway(adjusted)}${adjusted.kind === "months" && adjusted.outDate ? `, out of cash ${formatDate(adjusted.outDate)}` : ""}.`}
        </p>
        {/* gap-px over bg-border draws the dividers between cells at any column count. */}
        <div className="grid grid-cols-2 gap-px bg-border lg:grid-cols-4">
          <Stat
            label="Adjusted cash"
            value={<Money cents={adjustedCash} />}
            sub={oneTime > 0 ? `After −${formatUSD(oneTime)} one-time` : "No one-time spend"}
            tone={adjustedCash < 0 ? "negative" : undefined}
          />
          <Stat
            label="Adjusted burn / mo"
            value={
              adjustedBurn === null
                ? "—"
                : adjustedBurn < 0
                  ? `+${formatUSD(-adjustedBurn)}`
                  : formatUSD(adjustedBurn)
            }
            sub={
              adjustedBurn === null
                ? "Not enough history for this baseline"
                : monthlyRevenue > 0
                  ? `After +${formatUSD(monthlyRevenue)}/mo revenue`
                  : "Same as baseline"
            }
            tone={adjustedBurn !== null && adjustedBurn < 0 ? "positive" : undefined}
          />
          <Stat
            label="Adjusted runway"
            value={formatRunway(adjusted)}
            sub={
              adjusted.kind === "unknown"
                ? adjusted.noBank
                  ? "No bank in the books yet"
                  : "Pick a baseline the books cover"
                : adjusted.kind === "infinite"
                  ? "Profitable at this rate"
                  : adjusted.kind === "out"
                    ? oneTime > 0
                      ? "The one-time spend uses up the cash"
                      : "No cash left at this rate"
                    : runwayDelta === null
                      ? active.runway.kind === "out"
                        ? "The baseline is out of cash"
                        : "vs a baseline with no burn"
                      : `${runwayDelta >= 0 ? "+" : ""}${runwayDelta.toFixed(1)} mo vs baseline`
            }
            tone={
              adjusted.kind === "infinite"
                ? "positive"
                : adjusted.kind === "out" || (runwayDelta !== null && runwayDelta < 0)
                  ? "negative"
                  : undefined
            }
          />
          <Stat
            label="Out of cash"
            value={outOfCash(adjusted)}
            sub={adjusted.kind === "infinite" ? "Never (at this rate)" : "Approximate"}
          />
        </div>
      </Card>
    </div>
  );
}

// A figure inside the adjusted-scenario card: StatCard's type scale, but no card
// chrome (the cells share one) and an optional positive/negative tone.
function Stat({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  sub?: string;
  tone?: "positive" | "negative";
}) {
  return (
    <div className="flex flex-col gap-1 bg-card p-4">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div
        className={cn(
          "text-2xl font-medium tracking-[-0.045em]",
          tone === "positive" && "text-positive",
          tone === "negative" && "text-negative"
        )}
      >
        {value}
      </div>
      {sub && <div className="text-xs text-muted-foreground">{sub}</div>}
    </div>
  );
}
