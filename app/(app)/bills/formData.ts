import { accountOption } from "@/lib/accounts";
import { billable, vendorNames } from "@/lib/bills";
import type { TenantDb } from "@/lib/db";

/** What the bill form picks from. */
export async function billFormChoices(db: TenantDb) {
  const [accounts, vendors] = await Promise.all([
    db.account.findMany({
      where: { type: { in: ["EXPENSE", "ASSET"] }, isArchived: false },
      orderBy: { code: "asc" },
      select: { id: true, code: true, name: true, type: true, isCash: true },
    }),
    vendorNames(db),
  ]);
  return { accounts: accounts.filter(billable).map(accountOption), vendors };
}
