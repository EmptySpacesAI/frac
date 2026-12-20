import { formatUSD } from "@/lib/money";
import type { ToolDef } from "@/lib/tools/formats";
import { TOTAL } from "@/lib/tools/payrollJournal";
import {
  dateOrder,
  hash,
  misreadProblem,
  MIXED_DATES,
  openFile,
  outOfLine,
  some,
  toolCents,
  toolDay,
  toolPrefix,
  type Choices,
  type PlannedEntry,
  type Slot,
  type ToolFile,
  type ToolFileResult,
} from "@/lib/tools/read";

// Reads a payroll tool's report, a row for each employee, into one entry for
// each pay date. Never one a person: the books need what the payroll cost and
// what is owed on it, not who earned what, so no name leaves the file.
//
// Every row must come to its own net pay: gross, less the taxes withheld and
// the deductions, plus reimbursements. Net pay is booked as owed on the tool's
// clearing account, and the withdrawals from the bank pay it off.

const MONEY = ["gross", "tips", "reimbursements", "employeeTaxes", "deductions", "net", "employerTaxes", "employerBenefits", "cost"] as const;
type Money = (typeof MONEY)[number];
type Pay = { n: number; day: Date; who: string; money: Record<Money, number> };

/** What net pay a row comes to, with taxes and deductions taken off whichever way they are signed. */
function netOf(m: Pay["money"], taxes: 1 | -1, deductions: 1 | -1): number {
  return m.gross + m.reimbursements + taxes * m.employeeTaxes + deductions * m.deductions;
}

export function readPayrollFile(tool: ToolDef, file: string[][], choices: Choices = {}): ToolFileResult {
  const opened = openFile(tool, file, choices);
  if (!opened.ok) return opened;
  const { headings, preset, body, columns, mapping, cell } = opened;
  const typedDay = !mapping.date && choices.payDay ? toolDay(choices.payDay) : null;

  const out: ToolFile = {
    ok: true,
    known: !!preset,
    columns,
    mapping,
    types: [],
    statuses: [],
    asksIncludes: false,
    asksPayDay: !mapping.date,
    includes: { tax: false, tips: false, shipping: false },
    entries: [],
    leftOut: [],
    notes: [...(preset?.notes ?? [])],
    problems: [],
  };
  if (!mapping.date && !typedDay) out.problems.push("Pick the column with the pay date, or give the date if the file has none.");
  if (!mapping.gross) out.problems.push("Pick the column with gross pay.");
  // Without it nothing says the rest was read right, nor what to expect from the bank.
  if (!mapping.net) out.problems.push("Pick the column with net pay.");
  out.problems.push(...opened.problems);
  if (out.problems.length) return out;

  const order = dateOrder(body.flatMap((r) => cell(r, "date")));
  if (!order) {
    out.problems.push(MIXED_DATES);
    return out;
  }
  const needed = Math.max(...Object.values(mapping).flat()) + 1;
  const misread: string[] = [];
  const undated: string[] = [];
  const unread: string[] = [];
  const rows: Pay[] = [];
  let lastDay = "";
  body.forEach((r, i) => {
    const start = (r.find((c) => c.trim() !== "") ?? "").trim();
    const who = cell(r, "employee");
    if (!start || TOTAL.test(start) || TOTAL.test(who)) return;
    const where = `row ${i + 1}`;
    const money = {} as Pay["money"];
    let bad = "";
    for (const role of MONEY) {
      money[role] = 0;
      for (const c of mapping[role] ?? []) {
        const cents = toolCents(r[c] ?? "");
        if (cents === null) bad ||= `${columns[c].heading} is “${(r[c] ?? "").trim().slice(0, 30)}”`;
        else money[role] += cents;
      }
    }
    const nothing = !bad && MONEY.every((k) => money[k] === 0);
    if (outOfLine(r, headings, needed, !nothing)) return void misread.push(where);
    const raw = cell(r, "date");
    // A heading between people ("Department 100"), or one who wasn't paid.
    if (nothing) {
      lastDay = raw || lastDay;
      return;
    }
    if (bad) return void unread.push(`${where}: ${bad}`);
    // Some reports write the date on the first row of a payroll only.
    if (raw) lastDay = raw;
    const day = typedDay ?? toolDay(lastDay, order);
    if (!day) return void undated.push(where);
    rows.push({ n: i + 1, day, who, money });
  });
  if (misread.length) out.problems.push(misreadProblem(misread));
  if (undated.length) out.problems.push(`These rows have no pay date that can be read: ${some(undated, String)}.`);
  if (unread.length) out.problems.push(`These amounts can't be read: ${some(unread, String)}.`);

  // Withheld amounts are written as a minus by some, and not by others. The way every row comes to its net is the way it is.
  type Signs = [1 | -1, 1 | -1];
  const wrongFor = ([t, d]: Signs) => rows.filter((r) => netOf(r.money, t, d) !== r.money.net);
  let signs: Signs = [-1, -1];
  let wrong = wrongFor(signs);
  for (const other of [[1, 1], [-1, 1], [1, -1]] as Signs[]) {
    if (wrong.length === 0) break;
    const w = wrongFor(other);
    if (w.length < wrong.length) [signs, wrong] = [other, w];
  }
  if (wrong.length) {
    out.problems.push(
      `${wrong.length === 1 ? "A row doesn't" : `${wrong.length.toLocaleString("en-US")} rows don't`} come to the file's own net pay: ${some(
        wrong,
        (r) => `row ${r.n} comes to ${formatUSD(netOf(r.money, ...signs))}, the file says ${formatUSD(r.money.net)}`
      )}. A tax, a deduction or a reimbursement is in a column that isn't picked.`
    );
  }
  const own = (r: Pay) => Math.abs(r.money.employerTaxes) + Math.abs(r.money.employerBenefits);
  const short = mapping.cost ? rows.filter((r) => ![0, r.money.reimbursements].some((x) => r.money.gross + own(r) + x === r.money.cost)) : [];
  if (short.length) {
    out.problems.push(
      `${short.length === 1 ? "A row doesn't" : `${short.length.toLocaleString("en-US")} rows don't`} come to the file's own total cost: ${some(
        short,
        (r) => `row ${r.n} comes to ${formatUSD(r.money.gross + own(r))}, the file says ${formatUSD(r.money.cost)}`
      )}. An employer tax or benefit is in a column that isn't picked.`
    );
  }
  if (!mapping.employeeTaxes) out.notes.push("No column is picked for taxes withheld.");
  if (!mapping.employerTaxes) out.notes.push("No column is picked for your own payroll taxes. If the file doesn't have them, the cost of this payroll is short by that much.");

  const days = new Map<number, Pay[]>();
  for (const r of rows) days.set(r.day.getTime(), [...(days.get(r.day.getTime()) ?? []), r]);
  for (const pays of days.values()) {
    const entry = entryFor(tool, pays, signs);
    if (entry) out.entries.push(entry);
  }
  if (out.problems.length === 0 && out.entries.length === 0) out.problems.push("There is nothing to import in that file: nobody in it was paid.");
  return out;
}

/** One pay date's entry. Its key is the date alone: figures that differ are a payroll corrected since, or a second one that day. */
function entryFor(tool: ToolDef, pays: Pay[], [taxes, deductions]: [1 | -1, 1 | -1]): PlannedEntry | null {
  const sum = (k: Money) => pays.reduce((n, r) => n + r.money[k], 0);
  const withheld = -taxes * sum("employeeTaxes");
  const deducted = -deductions * sum("deductions");
  // Employer amounts have no net to check their sign by: a cost is a cost, however it is written.
  const cost = (k: "employerTaxes" | "employerBenefits") => Math.abs(sum(k));
  const amounts: Partial<Record<Slot, number>> = {};
  const put = (slot: Slot, cents: number) => {
    if (cents) amounts[slot] = cents;
  };
  put("wages", sum("gross") - sum("tips"));
  put("tipsPaid", sum("tips"));
  put("reimbursed", sum("reimbursements"));
  put("employerTaxes", cost("employerTaxes"));
  put("benefits", cost("employerBenefits"));
  put("taxesOwed", -withheld - cost("employerTaxes"));
  put("deductionsOwed", -deducted - cost("employerBenefits"));
  put("clearing", -sum("net"));
  if (Object.keys(amounts).length === 0) return null;
  const day = pays[0].day;
  const people = new Set(pays.map((r) => r.who || `row ${r.n}`)).size;
  const rowKey = `${toolPrefix(tool.id)}payroll:${hash(day.toISOString().slice(0, 10))}`;
  return {
    date: day,
    memo: `${tool.name} payroll, ${people} ${people === 1 ? "person" : "people"}`,
    amounts,
    rowKey,
    reference: `${rowKey}:${hash(Object.entries(amounts).sort(([a], [b]) => (a < b ? -1 : 1)))}`,
  };
}
