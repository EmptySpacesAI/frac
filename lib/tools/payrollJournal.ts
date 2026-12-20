/** "Payroll Totals", "Totals for Department 100", "Department 100 total": a sum of rows that are in the file themselves. Not "Total Fitness LLC". */
export const TOTAL = /^((grand|report|payroll|company|department|dept|employee|sub)[\s-]*)?totals?\s*(:|-|$|\d|(for|of|all|company|department|dept|division|location|employees?|hourly|salaried|salary|payroll)\b)|\btotals?\s*:?$/i;

/**
 * Headings the table may have, as many as are read (lib/tools/read.ts). Every
 * row is filled out to them, so a file with new ones in each of its thousands
 * of sections was billions of cells.
 */
export const MAX_COLUMNS = 300;

/**
 * Gusto's payroll journal as one table. It comes in sections, one a payroll,
 * each with its own headings under a "Pay day" line; a section leaves out the
 * columns nobody in it needs. Null when the file isn't one.
 */
export function payrollJournalTable(rows: string[][]): string[][] | null {
  const first = (r: string[] | undefined) => (r?.[0] ?? "").trim().toLowerCase();
  const headings: string[] = ["Pay day"];
  const placeOf = new Map<string, number>();
  const out: string[][] = [];
  // Never blank: a payroll with no pay day is named, not given the one before it.
  const NONE = "no pay day";
  let payDay = NONE;
  let inside = false;
  let columns: Array<number | undefined> | null = null;
  for (const r of rows) {
    const label = first(r);
    if (label === "employee earnings") [payDay, columns, inside] = [NONE, null, true];
    else if (label === "pay day") payDay = (r[1] ?? "").trim() || NONE;
    else if (label === "last name" && inside) {
      columns = r.map((h) => {
        const name = h.trim();
        // Past the last heading there is no column, and a cell there is out of line.
        if (!name) return undefined;
        if (!placeOf.has(name) && headings.length < MAX_COLUMNS) placeOf.set(name, headings.push(name) - 1);
        return placeOf.get(name);
      });
    } else if (columns && !TOTAL.test(label) && r.some((c) => c.trim() !== "")) {
      const line: string[] = [payDay];
      // Cells past this section's headings stay past the table's, to be named as out of line.
      r.forEach((c, i) => {
        const at = columns![i] ?? (c.trim() ? MAX_COLUMNS + i : -1);
        if (at >= 0) line[at] = c;
      });
      out.push(line);
    }
  }
  if (out.length === 0) return null;
  return [headings, ...out.map((l) => Array.from({ length: Math.max(headings.length, l.length) }, (_, i) => l[i] ?? ""))];
}
