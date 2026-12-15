"use client";

import { useEffect, useRef, useState } from "react";
import { Area, AreaChart, XAxis, YAxis } from "recharts";
import type { CashPoint } from "@/lib/timeseries";
import { formatUSD } from "@/lib/money";
import { formatMonthShort, formatMonthYear } from "@/lib/period";
import Money from "@/components/Money";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";

// UTC, like every formatter in lib/period.ts (H11).

const config = { cash: { label: "Cash", color: "var(--foreground)" } } satisfies ChartConfig;

// Cash on hand at each month end, the last point being today: the shape of the
// balance behind the hero figure. One series, so no legend; no y-axis either —
// the figure above it and the tooltip carry the numbers, and the month-end
// list under it has them for a keyboard, a screen reader or a phone, which
// can't hover (R-L66).
export default function CashChart({ data }: { data: CashPoint[] }) {
  // Esc puts the hover tooltip away until the pointer leaves and comes back:
  // it can sit over the figures beneath (R-L66, WCAG 1.4.13). Only while the
  // pointer is over the chart, so Esc closing ⌘K or a dialog elsewhere doesn't
  // leave the next hover without its tooltip.
  const [dismissed, setDismissed] = useState(false);
  const hovering = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && hovering.current) setDismissed(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const rows = data.map((d, i) => ({
    month: formatMonthShort(d.month),
    label: i === data.length - 1 ? "Today" : `End of ${formatMonthYear(d.month)}`,
    cash: d.cashCents,
  }));
  const min = Math.min(0, ...rows.map((r) => r.cash));

  return (
    <>
      <ChartContainer
        config={config}
        className="aspect-auto h-32 w-full"
        role="img"
        // Signed, so an overdrawn month is read as minus, not as "(…)" (R-M54).
        aria-label={`Cash on hand at each month end, last ${data.length} months: from ${formatUSD(rows[0].cash, { signed: true })} to ${formatUSD(rows[rows.length - 1].cash, { signed: true })} today.`}
        onMouseEnter={() => {
          hovering.current = true;
          setDismissed(false);
        }}
        onMouseLeave={() => {
          hovering.current = false;
          setDismissed(false);
        }}
      >
        {/* No accessibility layer: the wrapper is role="img" with a label, so a
            focusable application inside it was an unnamed tab stop with its
            focus ring hidden (A6-6). */}
        <AreaChart accessibilityLayer={false} data={rows} margin={{ left: 0, right: 0, top: 6, bottom: 0 }}>
          <YAxis hide domain={[min, "auto"]} />
          <XAxis dataKey="month" tickLine={false} axisLine={false} tickMargin={8} interval="preserveStartEnd" minTickGap={16} />
          <ChartTooltip
            active={dismissed ? false : undefined}
            cursor={{ stroke: "var(--border)" }}
            content={
              <ChartTooltipContent
                hideIndicator
                labelFormatter={(_, payload) => payload?.[0]?.payload?.label}
                formatter={(value) => (
                  <span className="font-mono font-medium">
                    <Money cents={Number(value)} />
                  </span>
                )}
              />
            }
          />
          <Area
            dataKey="cash"
            type="linear"
            stroke="var(--color-cash)"
            strokeWidth={2}
            fill="var(--color-cash)"
            fillOpacity={0.07}
            // Fill down to the lowest point, not to zero: an overdrawn month
            // would otherwise shade above the line.
            baseValue="dataMin"
            isAnimationActive={false}
            activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--card)" }}
          />
        </AreaChart>
      </ChartContainer>
      <details className="mt-2 text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer hover:text-foreground">Month-end figures</summary>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 sm:max-w-xs">
          {rows.map((r) => (
            <div key={r.label} className="contents">
              <dt>{r.label}</dt>
              <dd className="text-right font-mono text-foreground">
                <Money cents={r.cash} />
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </>
  );
}
