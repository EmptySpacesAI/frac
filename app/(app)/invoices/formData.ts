import { UNCATEGORIZED_CODES, accountOption } from "@/lib/accounts";
import type { TenantDb } from "@/lib/db";
import { itemChoices } from "@/lib/inventory";

// Income no invoice is for: cashback, other income, FX, and the bucket for what nobody has decided.
const NOT_SALES = new Set(["4100", "4900", "4950", ...UNCATEGORIZED_CODES]);

/** What the invoice form picks from: the customers, income accounts and items, and the account a new line starts on. */
export async function invoiceFormChoices(db: TenantDb, keepCustomerId?: string, keepItemIds: Array<string | null> = []) {
  const [customers, accounts, items] = await Promise.all([
    db.customer.findMany({
      where: { OR: [{ isArchived: false }, ...(keepCustomerId ? [{ id: keepCustomerId }] : [])] },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    db.account.findMany({ where: { type: "INCOME", isArchived: false }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, type: true } }),
    itemChoices(db, keepItemIds),
  ]);
  const sales = accounts.filter((a) => !UNCATEGORIZED_CODES.has(a.code));
  return { customers, items, accounts: sales.map(accountOption), defaultAccountId: sales.find((a) => !NOT_SALES.has(a.code))?.id ?? sales[0]?.id ?? "" };
}
