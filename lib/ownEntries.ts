import { Prisma } from "@prisma/client";
import { RECLASS_PREFIX } from "@/lib/reclassify";
import { QBO_REFERENCE_PREFIX } from "@/lib/accounts";

// Entries the app writes and keeps right by itself are found again by their
// clientReference, "<prefix><what it is for>". So nobody else's reference may
// start with one (lib/manual.ts), and an entry that a register rewrites as it
// changes is changed there, not on the Journal.

/** "dep:<asset id>:2026-03" — one month of one asset's depreciation (lib/assets.ts). */
export const DEPRECIATION_PREFIX = "dep:";
/** "disposal:<asset id>" — an asset sold or scrapped. */
export const DISPOSAL_PREFIX = "disposal:";

/** "mileage:<id of its first trip>" — a month's trips (lib/mileage.ts). */
export const MILEAGE_PREFIX = "mileage:";

/** "tool:<tool>:…" — a sale or a payroll imported from another tool's file (lib/tools/read.ts). Removing the import deletes every entry that starts so. */
export const TOOL_REFERENCE_PREFIX = "tool:";

/** "stock:<movement id>" — what goods that moved cost, and the taking back of it (lib/inventory.ts). */
export const STOCK_PREFIX = "stock:";

/** "invpay:…", "billpay:…" — a payment typed in on an invoice or a bill (lib/documentPayments.ts). */
export const INVOICE_PAYMENT_PREFIX = "invpay:";
export const BILL_PAYMENT_PREFIX = "billpay:";

/** "recur:<id>:2026-03-31" — what a recurring entry booked for that day (lib/recurring.ts). An entry like any other from then on: it can be edited, reversed or deleted. */
export const RECURRING_PREFIX = "recur:";

// QBO_REFERENCE_PREFIX marks books brought in from another ledger: the Mercury
// feed starts after the latest such entry on its account
// (lib/syncMercury.ts → statementsThrough), so one typed in under that mark
// would make the feed pass over rows it had not imported.
const RESERVED = [RECLASS_PREFIX, DEPRECIATION_PREFIX, DISPOSAL_PREFIX, MILEAGE_PREFIX, STOCK_PREFIX, INVOICE_PAYMENT_PREFIX, BILL_PAYMENT_PREFIX, TOOL_REFERENCE_PREFIX, RECURRING_PREFIX, QBO_REFERENCE_PREFIX];

/** The prefix a caller's own reference may not use, or null. */
export function reservedPrefix(clientReference: string | null | undefined): string | null {
  return RESERVED.find((p) => clientReference?.startsWith(p)) ?? null;
}

/** Why this entry can't be deleted or reversed by hand, or null. */
export function keptByRegister(clientReference: string | null | undefined): string | null {
  // By the whole shape: a reference somebody gave before these were reserved can start the same.
  if (/^dep:[a-z0-9]{20,}:\d{4}-\d{2}$/.test(clientReference ?? "")) {
    return "This is an asset's depreciation, which is kept in step with the asset. Change the asset on the Assets page and its entries follow.";
  }
  if (/^disposal:[a-z0-9]{20,}$/.test(clientReference ?? "")) {
    return "This is an asset's disposal. Undo it on the asset's own page.";
  }
  if (/^mileage:[a-z0-9]{20,}$/.test(clientReference ?? "")) {
    return "This is a month of mileage. Undo its booking on the Mileage page, and the trips can be booked again.";
  }
  if (/^stock:[a-z0-9]{20,}$/.test(clientReference ?? "")) {
    return "This entry moved with stock. Undo it on the item's page under Inventory, or change the invoice it went out on, and it goes too.";
  }
  return null;
}

/**
 * The entries here that spend nothing, with "JournalEntry" as je: depreciation
 * and a disposal, whose money left when the asset was bought, and mileage put
 * in as the owner's capital. They are expenses on the P&L and no part of burn.
 * Mileage the company owes somebody is money it will pay, and stays in.
 */
export const SPENDS_NOTHING_SQL = Prisma.sql`(
  je."clientReference" ~ '^dep:[a-z0-9]{20,}:[0-9]{4}-[0-9]{2}$'
  OR je."clientReference" ~ '^disposal:[a-z0-9]{20,}$'
  OR je."clientReference" ~ '^stock:[a-z0-9]{20,}$'
  OR (je."clientReference" ~ '^mileage:[a-z0-9]{20,}$' AND EXISTS (
    SELECT 1 FROM "JournalLine" ol JOIN "Account" oa ON oa."workspaceId" = current_workspace_id() AND oa."id" = ol."accountId"
    WHERE ol."workspaceId" = current_workspace_id() AND ol."journalEntryId" = je."id" AND ol."creditCents" > 0 AND oa."type" = 'EQUITY'))
)`;
