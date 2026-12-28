import { parseMoneyInput } from "@/lib/money";

/**
 * Something typed in an amount field that isn't an amount: the field is
 * marked and says "Enter an amount like 1,234.50". An empty field isn't bad,
 * only missing. The dialogs that add amounts up as they are typed read them
 * with amountOrZero (lib/money.ts) and mark them by this.
 */
export const badAmount = (raw: string): boolean => raw.trim() !== "" && parseMoneyInput(raw) === null;
