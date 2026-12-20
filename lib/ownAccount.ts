import type { TenantDb } from "@/lib/db";
import { isReservedCode, NORMAL_BALANCE } from "@/lib/accounts";
import { Refused } from "@/lib/result";
import type { AccountType } from "@/lib/types";
import type { TaxCategory } from "@/lib/taxForms";

// The account a feature books to when nobody picked one: a loan's interest, an
// asset's depreciation, a year's mileage. A company's chart may already have
// it under its own code and name, or not at all (one from before business
// types), so it is found by what it is, and added only when there is none.

export type Wanted = {
  /** Where the standard chart has it, and where a new one goes: the first free code from here to `last`. */
  code: string;
  last: string;
  name: string;
  type: AccountType;
  description?: string;
  taxLine?: TaxCategory;
  /** What an account holding `code` must be called to be taken for this one. */
  like: RegExp;
  /** Words that name it wherever it is, for one with no tax line: a chart brought over from elsewhere has its own codes. */
  named?: string;
};

/** The account already on the chart that `want` describes, or null. An archived one isn't offered. */
export async function findOwnAccount(tx: TenantDb, want: Wanted) {
  const candidates = await tx.account.findMany({
    where: { type: want.type, isArchived: false, currency: "USD", OR: [{ code: want.code }, { name: want.name }, ...(want.taxLine ? [{ taxLine: want.taxLine }] : []), ...(want.named ? [{ name: { contains: want.named, mode: "insensitive" as const } }] : [])] },
    select: { id: true, code: true, name: true, taxLine: true },
    orderBy: { code: "asc" },
  });
  return (
    candidates.find((a) => a.code === want.code && (want.like.test(a.name) || (want.taxLine && a.taxLine === want.taxLine))) ??
    // One added earlier, its code on the chart having been somebody else's.
    candidates.find((a) => a.name === want.name) ??
    candidates.find((a) => a.code !== want.code && ((want.taxLine && a.taxLine === want.taxLine) || (want.named && a.name.toLowerCase().includes(want.named)))) ??
    null
  );
}

/** A new account at the first free code of `want`'s band. */
export async function addOwnAccount(tx: TenantDb, want: Omit<Wanted, "like" | "named">): Promise<{ id: string; code: string; name: string }> {
  const taken = new Set(
    (await tx.account.findMany({ where: { code: { gte: want.code, lte: want.last } }, select: { code: true } })).map((a) => a.code)
  );
  for (let n = Number(want.code); n <= Number(want.last); n++) {
    const code = String(n);
    if (taken.has(code) || isReservedCode(code)) continue;
    return tx.account.create({
      data: {
        code,
        name: want.name,
        type: want.type,
        normalBalance: NORMAL_BALANCE[want.type],
        description: want.description ?? null,
        taxLine: want.taxLine ?? null,
      },
      select: { id: true, code: true, name: true },
    });
  }
  throw new Refused(`There's no free code between ${want.code} and ${want.last} for “${want.name}”. Pick an account instead.`);
}

/** findOwnAccount, or else addOwnAccount. */
export async function ownAccount(tx: TenantDb, want: Wanted): Promise<{ id: string; code: string; name: string }> {
  return (await findOwnAccount(tx, want)) ?? addOwnAccount(tx, want);
}
