import type { Categorizer } from "@/lib/categorize";
import type { JournalLineInput } from "@/lib/journal";

// On its own, with type-only imports, so the rebuild (lib/rebuild.ts) can
// replay a statement row without importing the importer, which imports the
// transfer matcher, which imports the rebuild.

/**
 * The lines a statement row books to: the bank one side, the categoriser's
 * pick the other. Also the rebuild's replay, and a hand-added row coming back
 * out of a matched transfer (lib/transfers.ts). A rule may point at a bank
 * with no feed; met on a row of that same bank, its pick would book DR bank /
 * CR bank and erase the row, so the row waits in Uncategorized instead — the
 * guard the rule sweeps have (lib/categorize/rules.ts).
 */
export function statementLines(
  row: { description: string; amountCents: number },
  bankAccountId: string,
  categorizer: Categorizer
): JournalLineInput[] {
  const abs = Math.abs(row.amountCents);
  if (row.amountCents < 0) {
    const pick = categorizer.outflow(row.description, undefined, abs);
    return [
      { accountId: pick === bankAccountId ? categorizer.uncategorized("OUT") : pick, debitCents: abs },
      { accountId: bankAccountId, creditCents: abs },
    ];
  }
  const pick = categorizer.inflow(row.description, undefined, abs);
  return [
    { accountId: bankAccountId, debitCents: abs },
    { accountId: pick === bankAccountId ? categorizer.uncategorized("IN") : pick, creditCents: abs },
  ];
}
