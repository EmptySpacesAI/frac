import type { TenantDb } from "@/lib/db";
import { companyNow } from "@/lib/companyClock";
import { fiscalYearOf } from "@/lib/fiscalYear";
import { fiscalStartMonth } from "@/lib/settings";
import { yearEndYears } from "@/lib/reports";
import { NO_LABEL } from "@/lib/labelKinds";
import { labelByName } from "@/lib/mcp/shared";
import { endOfDay, formatDate, parseInputDate, resolvePeriod } from "@/lib/period";

// Where a figure in the chat came from: a link to the page that shows the same
// thing, worked out from the lookup that ran and what it returned. The model
// writes none of these, so it can't send anyone to a page that doesn't say what
// it said, or off the site.

export type Source = { label: string; href: string };

type Args = Record<string, unknown>;
type Out = Record<string, unknown>;

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The period a lookup reported, as its page's address and in words. */
function periodOfResult(out: Out) {
  const p = out.period as { from?: string; to?: string } | undefined;
  if (!parseInputDate(p?.from) || !parseInputDate(p?.to)) return null;
  const period = resolvePeriod(p!.from, p!.to);
  return { params: new URLSearchParams({ from: p!.from!, to: p!.to! }), label: period.label };
}

function report(href: string, name: string, out: Out, extra: Record<string, string> = {}): Source {
  const period = periodOfResult(out);
  const params = period?.params ?? new URLSearchParams();
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  const query = params.toString();
  return { label: period ? `${name}, ${period.label}` : name, href: query ? `${href}?${query}` : href };
}

/** A statement read on accrual opens on accrual (components/BasisSwitch.tsx). */
const onBasis = (args: Args): Record<string, string> => (args.basis === "accrual" ? { basis: "accrual" } : {});

function asOf(href: string, name: string, out: Out, extra: Record<string, string> = {}): Source {
  const day = parseInputDate(text(out.as_of) ?? undefined);
  return day ? { label: `${name}, ${formatDate(endOfDay(day))}`, href: `${href}?${new URLSearchParams({ asOf: String(out.as_of), ...extra })}` } : { label: name, href };
}

async function accountByCode(db: TenantDb, code: unknown) {
  return typeof code === "string" ? db.account.findFirst({ where: { code }, select: { id: true, code: true, name: true } }) : null;
}

/** The class, location and tag a lookup filtered by, as the Transactions page's own filters. */
async function labelParams(db: TenantDb, args: Args): Promise<Record<string, string>> {
  const params: Record<string, string> = args.without === "class" || args.without === "location" ? { [args.without]: NO_LABEL } : {};
  for (const [param, kind] of [["class", "CLASS"], ["location", "LOCATION"], ["tag", "TAG"]] as const) {
    const name = text(args[param]);
    if (name) params[param] = await labelByName(db, kind, name);
  }
  return params;
}

/** The Runway page, with the same what-ifs filled in. */
function runway(args: Args): Source {
  const params = new URLSearchParams();
  if (typeof args.one_time_spend === "number") params.set("oneTime", String(args.one_time_spend));
  if (typeof args.monthly_revenue === "number") params.set("monthlyRevenue", String(args.monthly_revenue));
  const query = params.toString();
  return { label: query ? "Runway, with that filled in" : "Runway", href: query ? `/reports/runway?${query}` : "/reports/runway" };
}

/** Year-end for a year, where the page has one: it opens on another for a year the books don't cover. */
async function yearEnd(db: TenantDb, year: number): Promise<Source[]> {
  const { first, current } = await yearEndYears(db, await companyNow(db), await fiscalStartMonth(db));
  return year >= first && year <= current ? [{ label: `Year-end ${year}`, href: `/reports/year-end?year=${year}` }] : [];
}

/** The pages behind one lookup that worked. */
export async function sourcesOf(db: TenantDb, tool: string, args: Args, out: Out): Promise<Source[]> {
  switch (tool) {
    case "get_company_overview":
      return [{ label: "Overview", href: "/" }];
    case "list_accounts":
      // The chart has no date of its own; the trial balance is the same balances on a day.
      return [args.as_of ? asOf("/reports/trial-balance", "Trial balance", out) : { label: "Chart of accounts", href: "/accounts" }];
    case "list_transactions": {
      // The page filters by these and no more: where the lookup asked for
      // something else as well, the page shows a few rows around it.
      const account = await accountByCode(db, args.account_code);
      const status = args.uncategorized_only ? "review" : text(args.direction);
      const q = text(args.search) ?? (typeof args.amount === "number" ? String(args.amount) : null);
      return [
        report("/transactions", account ? `Transactions on ${account.code} ${account.name}` : "Transactions", out, {
          ...(account ? { account: account.id } : {}),
          ...(status ? { status } : {}),
          ...(q ? { q } : {}),
          ...(await labelParams(db, args)),
        }),
      ];
    }
    case "list_journal_entries":
      return [report("/journal", "Journal", out, text(args.search) ? { q: text(args.search)! } : {})];
    case "get_account_ledger": {
      const account = await accountByCode(db, args.account_code);
      return account ? [report(`/accounts/${account.id}`, `${account.code} ${account.name}`, out)] : [];
    }
    case "get_profit_and_loss":
      return [report("/reports/pnl", "Profit & loss", out, { ...(args.by_month ? { view: "month" } : args.compare ? { view: "compare" } : args.by_label ? { view: String(args.by_label) } : {}), ...onBasis(args) })];
    case "get_cash_flow":
      return [report("/reports/cash-flow", "Cash flow", out)];
    case "get_balance_sheet":
      return [asOf("/reports/balance-sheet", "Balance sheet", out, onBasis(args))];
    case "get_trial_balance":
      return [asOf("/reports/trial-balance", "Trial balance", out, onBasis(args))];
    case "get_runway":
      return [runway(args)];
    case "get_year_end":
      return yearEnd(db, Number(out.year));
    case "get_close_checklist": {
      // The page checks a fiscal year at a time: the one this close is in.
      const through = parseInputDate(text(out.through) ?? undefined);
      return through ? yearEnd(db, fiscalYearOf(through, await fiscalStartMonth(db))) : [];
    }
    case "get_payments_by_payee": {
      const codes = Array.isArray(args.account_codes) ? args.account_codes.slice(0, 3) : ["5300", "5800"];
      const accounts = await Promise.all(codes.map((c) => accountByCode(db, c)));
      return accounts.flatMap((a) => (a ? [report(`/accounts/${a.id}`, `${a.code} ${a.name}`, out)] : []));
    }
    case "list_category_rules":
      return [{ label: "Rules", href: "/rules" }];
    case "list_labels":
      return [{ label: "Classes & tags", href: "/classes" }];
    case "get_reconciliation":
      return [{ label: "Reconcile", href: "/reconcile" }];
    case "list_invoices":
      return [{ label: "Invoices", href: "/invoices" }];
    case "list_bills":
      return [{ label: "Bills", href: "/bills" }];
    case "list_items":
      return [{ label: "Inventory", href: "/inventory" }];
    default:
      return [];
  }
}
