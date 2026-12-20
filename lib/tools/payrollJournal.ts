/** "Payroll Totals", "Totals for Department 100": a sum of rows that are in the file themselves. */
export const TOTAL = /\btotals?\b/i;

/**
 * Gusto's payroll journal as one table. It comes in sections, one a payroll,
 * each with its own headings under a "Pay day" line; a section leaves out the
 * columns nobody in it needs. Null when the file isn't one.
 */
export function payrollJournalTable(rows: string[][]): string[][] | null {
  const first = (r: string[] | undefined) => (r?.[0] ?? "").trim().toLowerCase();
  const headings: string[] = ["Pay day"];
  const out: string[][] = [];
  let payDay = "";
  let columns: number[] | null = null;
  for (const r of rows) {
    const label = first(r);
    if (label === "employee earnings") [payDay, columns] = ["", null];
    else if (label === "pay day") payDay = (r[1] ?? "").trim();
    else if (label === "last name" && payDay) {
      columns = r.map((h) => {
        const name = h.trim();
        const at = headings.indexOf(name);
        return at > 0 ? at : headings.push(name) - 1;
      });
    } else if (columns && !TOTAL.test(label) && r.some((c) => c.trim() !== "")) {
      const line: string[] = [payDay];
      // Cells past this section's headings stay past the table's, to be named as out of line.
      r.forEach((c, i) => {
        const at = columns![i] ?? (c.trim() ? 1000 + i : -1);
        if (at >= 0) line[at] = c;
      });
      out.push(line);
    }
  }
  if (out.length === 0) return null;
  return [headings, ...out.map((l) => Array.from({ length: Math.max(headings.length, l.length) }, (_, i) => l[i] ?? ""))];
}
