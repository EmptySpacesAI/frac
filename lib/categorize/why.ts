import { isBalanceSheetType, isCategoryType, pickBankLine, TREASURY_CODE } from "@/lib/accounts";
import { directionOf } from "@/lib/feedSigns";
import { explain, reasonText, type Knowledge } from "./decide";
import { RAMP_HINT_CODES } from "./rampCategories";

type Line = {
  id: string;
  debitCents?: number;
  creditCents?: number;
  account: { id: string; code: string; type: string; isCash?: boolean | null };
};

/**
 * Why a transaction's category is what it is, in words — the Transactions
 * row's second line and list_transactions' `why` (sweep S27). Null when there
 * is no single category to explain: a matched transfer, a split, a row with
 * no entry.
 */
export function whyCategorized(
  t: {
    source: string;
    amountCents: number;
    description: string;
    transferPairId: string | null;
    journalEntry: { lines: Line[] } | null;
  },
  knowledge: Knowledge,
  /** The account the bank's own category files the row to (lib/syncMercury.ts → mercuryCategoryCodes). */
  bankCategoryCode?: string
): string | null {
  const lines = t.journalEntry?.lines ?? [];
  if (t.transferPairId || lines.length === 0) return null;
  if (t.source === "MANUAL") return "Added by hand";
  const bank = pickBankLine(t.source, lines, t.amountCents);
  const categories = lines.filter((l) => isCategoryType(l.account.type));
  if (categories.length > 1) return "Split by hand";
  const line = categories[0] ?? lines.find((l) => isBalanceSheetType(l.account.type) && l.id !== bank?.id);
  if (!line) return null;
  const reason = explain(
    { description: t.description, direction: directionOf(t.source, t.amountCents) },
    knowledge,
    { code: line.account.code, accountId: line.account.id }
  );
  // A Ramp charge filed by Ramp's own spend category (lib/syncRamp.ts) has no
  // rule, vendor or person behind it, so explain() can only call it "by
  // hand". Without the payload here, an account the category map files to is
  // the best evidence there is.
  if (reason.via === "hand" && t.source === "RAMP_CARD" && RAMP_HINT_CODES.has(line.account.code)) {
    return "Ramp's category";
  }
  // A Mercury row on 1200 is a sweep to Treasury, by the bank's own word (its
  // kind, lib/syncMercury.ts), as 5900 and 4900 read for every feed.
  if (reason.via === "hand" && t.source === "MERCURY_CHECKING" && line.account.code === TREASURY_CODE) {
    return "Marked by the bank";
  }
  // Mercury's category, read from the row's own payload — unlike Ramp's
  // above, not guessed from the account, since most Mercury rows aren't card
  // charges and a person's pick would read as the bank's.
  if (reason.via === "hand" && bankCategoryCode === line.account.code && t.source.startsWith("MERCURY_")) {
    return "Mercury's category";
  }
  return reasonText(reason);
}
