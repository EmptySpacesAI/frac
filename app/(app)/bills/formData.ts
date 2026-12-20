import { accountOption } from "@/lib/accounts";
import { billable, vendorNames } from "@/lib/bills";
import type { TenantDb } from "@/lib/db";
import { itemChoices } from "@/lib/inventory";

/** What the bill form picks from. */
export async function billFormChoices(db: TenantDb, keepItemIds: Array<string | null> = []) {
  const [accounts, vendors, items] = await Promise.all([
    db.account.findMany({
      where: { type: { in: ["EXPENSE", "ASSET"] }, isArchived: false },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, type: true, isCash: true },
    }),
    vendorNames(db),
    itemChoices(db, keepItemIds),
  ]);
  return { accounts: accounts.filter(billable).map(accountOption), vendors, items };
}
