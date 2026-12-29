import Link from "next/link";
import type { AccountBalance } from "@/lib/balances";
import { bankOfAccount } from "@/lib/accounts";
import { formatUSD } from "@/lib/money";
import Money from "@/components/Money";
import { TriangleAlert } from "lucide-react";
import { formatDate, formatMonthLong } from "@/lib/period";
import { formatRunway, RUNWAY_CAP_MONTHS, type Runway } from "@/lib/runway";
import type { CashPoint } from "@/lib/timeseries";
import { cn } from "@/lib/utils";
import BankLogo from "@/components/BankLogo";
import { Card } from "@/components/ui/card";
import CashChart from "./CashChart";
import RunwayFuse from "./RunwayFuse";
import { BRAND } from "@/lib/brand";

// The two figures a founder opens the books for, side by side: cash on hand
// with the banks it sits in, and how long it lasts. Both figures come from
// lib/overview.ts, so the MCP tool says the same; the month ends under the
// cash are cashByMonth in lib/timeseries.ts, whose last point is that figure.

/** "$1,234,567" and ".89", so the cents can sit back. */
function splitCents(cents: number): [string, string] {
  const s = formatUSD(cents, { signed: true });
  const dot = s.lastIndexOf(".");
  return [s.slice(0, dot), s.slice(dot)];
}

export default function CashHero({
  cash,
  banks,
  fxNote,
  currentLiabilities,
  series,
  runway,
  netRunway,
  burn,
  netBurn,
  burnLabel,
  cardOwed,
  average,
  mismatches = [],
  unpaidCard = null,
  foundersOverpaid = null,
}: {
  cash: number;
  banks: AccountBalance[];
  fxNote: string | null;
  currentLiabilities: number;
  series: CashPoint[];
  /** Cash less what's owed on the cards, at last month's gross burn (lib/overview.ts). */
  runway: Runway;
  /** The same at net burn. */
  netRunway: Runway;
  /**
   * The burn runway divides by — last complete month's spending, scaled to a
   * month when the books cover only part of it — its net of sales revenue,
   * and its month ("Sep 2026"). Null under half a month (lib/overview.ts).
   */
  burn: number | null;
  netBurn: number | null;
  burnLabel: string;
  /** Owed on the cards, taken off the cash runway divides. */
  cardOwed: number;
  /** Runway on the last three months' average burn; null while the books are younger than that. */
  average: Runway | null;
  /** Banks whose reported balance the books disagree with (lib/reconcile.ts). */
  mismatches?: Array<{ accountId: string; name: string; currency: string; differenceCents: number | null }>;
  /** The Brex card owes money but no payment onto it has been booked lately (lib/overview.ts). */
  unpaidCard?: { owedCents: number; lastPaidAt: Date | null } | null;
  /** 2600 Due to Founders the wrong way round: founders paid more than they were owed (lib/overview.ts). */
  foundersOverpaid?: { accountId: string; cents: number } | null;
}) {
  const [dollars, cents] = splitCents(cash);
  // This month's move: today against the end of last month.
  const change = series.length > 1 ? series[series.length - 1].cashCents - series[series.length - 2].cashCents : 0;

  return (
    <Card className="gap-0 py-0 lg:grid lg:grid-cols-[minmax(0,1fr)_21rem]">
      <section aria-labelledby="cash-title" className="min-w-0 p-5 sm:p-6">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="cash-title" className="text-sm text-muted-foreground">
            Cash on hand
          </h2>
          <Link href="/reports/balance-sheet" className="text-xs text-muted-foreground hover:text-foreground hover:underline">
            Balance sheet
          </Link>
        </div>
        <p className="mt-2 text-4xl font-medium tracking-[-0.05em] sm:text-5xl">
          {dollars}
          <span className="text-[0.78em] tracking-[-0.04em] text-muted-foreground">{cents}</span>
        </p>
        <p className="mt-2 text-sm">
          {change === 0 ? (
            <span className="text-muted-foreground">No change this month</span>
          ) : (
            <>
              <span className={cn("font-mono", change > 0 ? "text-positive" : "text-negative")}>
                {formatUSD(change, { signed: "always" })}
              </span>{" "}
              <span className="text-muted-foreground">this month</span>
            </>
          )}
        </p>

        <div className="mt-5">
          <CashChart data={series} />
        </div>

        {banks.length > 0 && (
          <ul className="mt-5 flex flex-wrap gap-x-8 gap-y-2 border-t pt-4 text-sm">
            {banks.map((b) => {
              const bank = bankOfAccount(b.code, b);
              return (
                <li key={b.id} className="flex min-w-0 items-center gap-2">
                  {bank ? (
                    <BankLogo target={bank} className="size-4" />
                  ) : (
                    <span aria-hidden className="size-4 shrink-0 bg-muted" />
                  )}
                  <Link href={`/accounts/${b.id}`} className="min-w-0 truncate text-muted-foreground hover:text-foreground hover:underline">
                    {b.name}
                  </Link>
                  <span className="shrink-0 font-mono"><Money cents={b.signedCents} /></span>
                </li>
              );
            })}
          </ul>
        )}
        {mismatches.length > 0 && (
          <p className="mt-3 flex items-start gap-1.5 text-sm text-warning">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              The books and{" "}
              {mismatches.map((m, i) => (
                <span key={m.accountId}>
                  {i > 0 && (i === mismatches.length - 1 ? " and " : ", ")}
                  {m.name} (<span className="font-mono"><Money cents={m.differenceCents ?? 0} currency={m.currency} /></span>)
                </span>
              ))}{" "}
              disagree, so cash on hand may be off.{" "}
              <Link href="/integrations" className="underline underline-offset-2 hover:text-foreground">
                See why
              </Link>
            </span>
          </p>
        )}
        {foundersOverpaid && (
          <p className="mt-3 flex items-start gap-1.5 text-sm text-warning">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              The owners have been paid back <span className="font-mono">{formatUSD(foundersOverpaid.cents)}</span> more than
              the company owed them, so 2600 reads as a loan to them. Usually a payment that was part repayment, part
              pay or a draw: split it between 2600 and the account for that.{" "}
              <Link href={`/accounts/${foundersOverpaid.accountId}`} className="underline underline-offset-2 hover:text-foreground">
                See 2600
              </Link>
            </span>
          </p>
        )}
        {unpaidCard && (
          <p className="mt-3 flex items-start gap-1.5 text-sm text-warning">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              The Brex card shows <span className="font-mono">{formatUSD(unpaidCard.owedCents)}</span> owed, and{" "}
              {unpaidCard.lastPaidAt
                ? `no payment onto it has been booked since ${formatDate(unpaidCard.lastPaidAt)}`
                : "no payment onto it has ever been booked"}
              . Paid from a bank {BRAND.name} doesn&rsquo;t sync? Add those payments as money out of that bank, categorised to
              2000 Brex Card — or categorise one to it if it&rsquo;s already here.{" "}
              <Link href="/transactions?status=out" className="underline underline-offset-2 hover:text-foreground">
                Money out
              </Link>
            </span>
          </p>
        )}
        {(currentLiabilities > 0 || fxNote) && (
          <div className="mt-3 space-y-1 text-xs text-muted-foreground">
            {currentLiabilities > 0 && (
              // The cash free once near-term dues (cards, money owed back to
              // owners, sales tax and tips held) are paid; a loan isn't one
              // (lib/accounts.ts → isLongTermLiability). Not called working capital: the
              // balance sheet's counts every current asset, not only cash (A6-21).
              <p>
                <span className="font-mono text-foreground"><Money cents={cash - currentLiabilities} /></span> left after{" "}
                <span className="font-mono">{formatUSD(currentLiabilities)}</span> owed on cards, to owners and in other short-term debts.
              </p>
            )}
            {fxNote && <p>{fxNote}</p>}
          </div>
        )}
      </section>

      <section
        aria-labelledby="runway-title"
        className="flex flex-col border-t p-5 sm:p-6 lg:border-t-0 lg:border-l"
      >
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="runway-title" className="text-sm text-muted-foreground">
            Runway
          </h2>
          <Link href="/reports/runway" className="text-xs text-muted-foreground hover:text-foreground hover:underline">
            Model it
          </Link>
        </div>
        <p
          className={cn(
            "mt-2 text-4xl font-medium tracking-[-0.05em] sm:text-5xl",
            runway.kind === "out" && "text-negative",
            runway.kind === "infinite" && "text-positive",
            runway.kind === "unknown" && "text-muted-foreground"
          )}
        >
          {runway.kind === "infinite" ? (
            "∞"
          ) : runway.kind === "out" ? (
            "0"
          ) : runway.kind === "unknown" ? (
            "—"
          ) : (
            <>
              {runway.months > RUNWAY_CAP_MONTHS ? `${RUNWAY_CAP_MONTHS}+` : runway.months.toFixed(1)}
              <span className="ml-2 font-sans text-xl text-muted-foreground">months</span>
            </>
          )}
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          {runway.kind === "infinite"
            ? "Nothing spent last month."
            : runway.kind === "out"
              ? "Out of cash, with spending still going."
              : runway.kind === "unknown"
                ? runway.noBank
                  ? "No bank in the books yet — runway reads once one is connected."
                  : "The books don't cover a full month yet — runway reads once they do."
                : (
                  <>
                    {runway.outDate ? (
                      <>
                        Cash lasts until{" "}
                        <span className="text-foreground">{formatMonthLong(runway.outDate)}</span>
                      </>
                    ) : (
                      "Cash lasts more than ten years"
                    )}{" "}
                    at last month&rsquo;s spending
                    {cardOwed > 0 && (
                      <>
                        , once the <span className="font-mono">{formatUSD(cardOwed)}</span> owed on cards is paid
                      </>
                    )}
                    .
                  </>
                )}
        </p>

        <div className="mt-6">
          <RunwayFuse runway={runway} />
        </div>
        <dl className="mt-6 space-y-1.5 border-t pt-4 text-sm lg:mt-auto">
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">Gross burn, {burnLabel}</dt>
            <dd className="font-mono">{burn === null ? "—" : `${formatUSD(burn)}/mo`}</dd>
          </div>
          {netBurn !== null && netBurn !== burn && (
            <>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">Net of revenue</dt>
                <dd className="font-mono">{formatUSD(netBurn, { signed: true })}/mo</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">Runway on net burn</dt>
                <dd className="font-mono">{formatRunway(netRunway)}</dd>
              </div>
            </>
          )}
          {average && (
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">On the 3-month average</dt>
              <dd className="font-mono">{formatRunway(average)}</dd>
            </div>
          )}
        </dl>
      </section>
    </Card>
  );
}
