import type { TenantDb } from "@/lib/db";
import { companyTimeZone } from "@/lib/settings";
import { bankDay, zonedNow } from "@/lib/period";

// The company's clock. Dates here are UTC-pinned (lib/period.ts), so "today"
// and "this month" are wherever the company is, not wherever the server is:
// at 9 pm in New York on Oct 31 it is still October (R-M16, R-M17).

/** Now on the company's wall clock — what presets, "as of today" and month windows are worked out from. */
export async function companyNow(db: TenantDb, now = new Date()): Promise<Date> {
  return zonedNow(await companyTimeZone(db), now);
}

/**
 * Today where the company is, as a ledger day (UTC midnight, lib/period.ts →
 * bankDay) — what an entry made "today" is dated: at 8 pm in New York on
 * Dec 31 it is still Dec 31, not Jan 1 of next year.
 */
export async function companyToday(db: TenantDb, now = new Date()): Promise<Date> {
  return bankDay(now, await companyTimeZone(db));
}
