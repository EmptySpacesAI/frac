"use client";

import { Bar, BarChart, CartesianGrid, XAxis } from "recharts";
import type { MonthlyFlowPoint } from "@/lib/timeseries";
import { formatUSD } from "@/lib/money";
import { formatMonthLong, formatMonthShort, formatMonthYear } from "@/lib/period";
import Money from "@/components/Money";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHead } from "@/components/ui/table";
import { useTooltipDismiss } from "./useTooltipDismiss";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

// UTC, like every formatter in lib/period.ts: the months are UTC buckets and
// this renders on both server and client (H11).

const config = {
  income: { label: "Income", color: "var(--positive)" },
  // Ink, not red: green against red was 1.17:1, one bar to a colour-blind
  // eye (D2-25); income keeps its green.
  expense: { label: "Expense", color: "var(--foreground)" },
} satisfies ChartConfig;

// Income against expense by month — the P&L's shape over time, not the
// cash-flow statement (which is /reports/cash-flow and counts bank movement).
// The same figures as a table are one tab over, for anyone who can't read the
// bars or wants the numbers.
export default function MonthlyFlow({ data }: { data: MonthlyFlowPoint[] }) {
  // Esc puts the hover tooltip away: it can sit over the bars beside it.
  const { dismissed, hover } = useTooltipDismiss();
  if (data.length === 0) return null;

  const totalIncome = data.reduce((s, d) => s + d.incomeCents, 0);
  const totalExpense = data.reduce((s, d) => s + d.expenseCents, 0);
  const totalNet = totalIncome - totalExpense;
  // Recharts plots numbers; the tooltip formats them back to dollars.
  const rows = data.map((d) => ({
    month: formatMonthShort(d.month),
    label: formatMonthLong(d.month),
    income: d.incomeCents,
    expense: d.expenseCents,
  }));

  return (
    <Card className="gap-0 pb-0">
      <Tabs defaultValue="chart" className="gap-0">
        <CardHeader>
          <CardTitle as="h2">Income vs expense</CardTitle>
          <CardDescription>Last {data.length} months</CardDescription>
          <CardAction>
            <TabsList>
              <TabsTrigger value="chart">Chart</TabsTrigger>
              <TabsTrigger value="table">Table</TabsTrigger>
            </TabsList>
          </CardAction>
        </CardHeader>
        <div className="mt-4 flex flex-wrap gap-x-8 gap-y-2 px-(--card-spacing) text-sm">
          {/* Keyed to the bars' own colours: a red Expense swatch keyed bars drawn in ink (R-L61). */}
          {/* Through Money: refunds can take either total below zero, and a
              screen reader reads "($1,200.00)" as positive (R-M54). */}
          <Total label="Income" color={config.income.color} value={<Money cents={totalIncome} />} />
          <Total label="Expense" color={config.expense.color} value={<Money cents={totalExpense} />} />
          <div className="flex flex-col">
            <span className="text-xs text-muted-foreground">Net</span>
            <span
              className={cn("font-mono font-medium", totalNet > 0 ? "text-positive" : totalNet < 0 && "text-negative")}
            >
              {formatUSD(totalNet, { signed: "always" })}
            </span>
          </div>
        </div>
        <TabsContent value="chart">
          <CardContent className="pt-4 pb-(--card-spacing)">
            <ChartContainer
              config={config}
              className="aspect-auto h-44 w-full"
              role="img"
              aria-label={`Income and expense by month, last ${data.length} months. The Table tab has the same figures.`}
              {...hover}
            >
              <BarChart accessibilityLayer={false} data={rows} barGap={2} margin={{ left: 0, right: 0, top: 4 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="month" tickLine={false} axisLine={false} tickMargin={8} />
                <ChartTooltip
                  active={dismissed ? false : undefined}
                  cursor={false}
                  content={
                    <ChartTooltipContent
                      labelFormatter={(_, payload) => payload?.[0]?.payload?.label}
                      formatter={(value, name) => (
                        <div className="flex w-full items-center justify-between gap-4">
                          <span className="text-muted-foreground">
                            {config[name as keyof typeof config]?.label ?? name}
                          </span>
                          <span className="font-mono font-medium">
                            <Money cents={Number(value)} />
                          </span>
                        </div>
                      )}
                    />
                  }
                />
                <Bar dataKey="income" fill="var(--color-income)" maxBarSize={14} isAnimationActive={false} />
                <Bar dataKey="expense" fill="var(--color-expense)" maxBarSize={14} isAnimationActive={false} />
              </BarChart>
            </ChartContainer>
          </CardContent>
        </TabsContent>
        <TabsContent value="table" className="mt-4 border-t">
          <Table aria-label="Money in and out by month">
            <TableHeader className="bg-muted/50">
              <TableRow className="text-xs hover:bg-transparent">
                <TableHead className="pl-4 text-muted-foreground">Month</TableHead>
                <TableHead className="text-right text-muted-foreground">Income</TableHead>
                <TableHead className="text-right text-muted-foreground">Expense</TableHead>
                <TableHead className="pr-4 text-right text-muted-foreground">Net</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {[...data].reverse().map((m) => {
                const empty = m.incomeCents === 0 && m.expenseCents === 0;
                return (
                  <TableRow key={m.month.toISOString()}>
                    <TableRowHead className="pl-4">{formatMonthYear(m.month)}</TableRowHead>
                    {/* P&L figures (refunds can take a month below zero), so any
                        non-zero value shows — the row adds up to Net (A6-24). */}
                    <TableCell className={cn("text-right font-mono", m.incomeCents > 0 && "text-positive")}>
                      {m.incomeCents !== 0 ? <Money cents={m.incomeCents} /> : "—"}
                    </TableCell>
                    <TableCell className="text-right font-mono">
                      {m.expenseCents !== 0 ? <Money cents={m.expenseCents} /> : "—"}
                    </TableCell>
                    <TableCell
                      className={cn(
                        "pr-4 text-right font-mono",
                        empty ? "text-muted-foreground" : m.netCents > 0 ? "text-positive" : m.netCents < 0 && "text-negative"
                      )}
                    >
                      {empty ? "—" : formatUSD(m.netCents, { signed: "always" })}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TabsContent>
      </Tabs>
    </Card>
  );
}

function Total({ label, color, value }: { label: string; color: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-col">
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span className="size-2" style={{ backgroundColor: color }} />
        {label}
      </span>
      <span className="font-mono font-medium">{value}</span>
    </div>
  );
}
