import { randomUUID } from "node:crypto";
import { z } from "zod";
import { UNCATEGORIZED_CODES } from "@/lib/accounts";
import { BRAND } from "@/lib/brand";
import { personKey } from "@/lib/categorize/normalize";
import { dataKey, decryptSecret, encryptSecret } from "@/lib/crypto";
import { onOneSnapshot, type TenantDb, type WorkspaceDb } from "@/lib/db";
import { BOM, dollars, toCsv } from "@/lib/exports";
import {
  digitsOf,
  form1099Threshold,
  formatTin,
  irsAddress,
  irsBusinessLines,
  irsCity,
  irsPerson,
  partyMissing,
  partyName,
  partyProblems,
  TIN_TYPE_KEYS,
  type NameType,
  type TinType,
} from "@/lib/form1099Fields";
import { endOfDay } from "@/lib/period";
import { NO_PAYEE, payeeAccountCodes, paymentsByPayee, type PayeeTotal } from "@/lib/reports";
import { Refused } from "@/lib/result";

// 1099-NECs: who was paid enough to get one, what is known about them, and the
// rows the company files from.
//
// A taxpayer number is sealed with lib/crypto.ts before it is written, bound to
// its company and row, and opened in exactly two places here: to see that two
// contractors aren't the same person (saveTaxParty), and to write the file an
// owner downloads (necFile). Everything else — the pages, the tools, the
// activity log — has the last four and nothing more.

const text = z.string().trim().max(200);
export const TaxPartyInput = z.object({
  nameType: z.enum(["B", "I"]),
  businessName: text,
  firstName: text,
  middleName: text,
  lastName: text,
  tinType: z.enum(TIN_TYPE_KEYS).nullable(),
  tin: z.string().trim().max(20),
  address1: text,
  address2: text,
  city: text,
  state: z.string().trim().max(2),
  zip: z.string().trim().max(10),
  phone: z.string().trim().max(30),
});
export const ContractorInput = TaxPartyInput.extend({
  id: z.string().min(1).max(64).nullable(),
  /** The payees of the books that are this person, as personKey writes them. */
  payeeKeys: z.array(z.string().min(1).max(1000)).min(1, "Choose the payments that are theirs.").max(100),
  /** False: a corporation, or not a US person. */
  needs1099: z.boolean(),
});

// Everything but the sealed number.
const VIEW = {
  id: true,
  payeeKeys: true,
  needs1099: true,
  nameType: true,
  businessName: true,
  firstName: true,
  middleName: true,
  lastName: true,
  tinType: true,
  tinLast4: true,
  address1: true,
  address2: true,
  city: true,
  state: true,
  zip: true,
  phone: true,
} as const;

/** A payer's or contractor's details as they may be shown: the last four of the number, never the number. */
export type TaxParty = {
  id: string;
  payeeKeys: string[];
  needs1099: boolean;
  nameType: NameType;
  businessName: string;
  firstName: string;
  middleName: string;
  lastName: string;
  tinType: TinType | null;
  tinLast4: string | null;
  address1: string;
  address2: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
};

// The columns are text with a CHECK on them; the types are this file's.
const view = (row: Record<keyof typeof VIEW, unknown>) => row as TaxParty;

/** Where a number is sealed to: a ciphertext copied to another company or another person doesn't open. */
const sealedAt = (workspaceId: string, id: string) => `${workspaceId}:TaxParty:${id}:tin`;

export async function taxPayer(db: TenantDb): Promise<TaxParty | null> {
  const row = await db.taxParty.findFirst({ where: { kind: "PAYER" }, select: VIEW });
  return row && view(row);
}

// "That number is Jane Doe's" answers a guess. An editor sees everyone's last
// four and may not see the rest, and five digits are few enough for a script to
// try them all. So a company's saves compare against a number on file only this
// often; two people whose numbers end alike by chance come nowhere near it. The
// app is one process, so a count here is enough (as lib/exports.ts → claimExport).
const COMPARES_A_DAY = 20;
const DAY_MS = 24 * 60 * 60_000;
const compares = new Map<string, number[]>();

function claimCompare(workspaceId: string, now = Date.now()): boolean {
  const recent = (compares.get(workspaceId) ?? []).filter((t) => now - t < DAY_MS);
  const ok = recent.length < COMPARES_A_DAY;
  if (ok) recent.push(now);
  compares.set(workspaceId, recent);
  return ok;
}

type Saved = { id: string; name: string };

async function saveTaxParty(
  db: WorkspaceDb,
  kind: "PAYER" | "RECIPIENT",
  input: z.infer<typeof TaxPartyInput>,
  as: { id: string | null; payeeKeys: string[]; needs1099: boolean }
): Promise<Saved> {
  const wrong = Object.values(partyProblems(input))[0];
  if (wrong) throw new Refused(wrong);
  const digits = digitsOf(input.tin);
  // Never in the clear, on a laptop either: no key, no number.
  if (digits && !dataKey()) {
    console.error("[1099] BOOKS_DATA_KEY is not set — refusing to store a taxpayer number unencrypted.");
    throw new Refused(`${BRAND.name} can't store a taxpayer number safely right now, so nothing was saved. Leave it empty to save the rest.`);
  }
  return db.$tx(async (tx) => {
    // One save at a time per company: two at once could both claim a payee.
    await tx.$queryRaw`SELECT 1 FROM "WorkspaceSettings" FOR UPDATE`;
    const rows = await tx.taxParty.findMany({ where: { kind } });
    const had = kind === "PAYER" ? rows[0] : rows.find((r) => r.id === as.id);
    if (as.id && !had) throw new Refused("Those details are gone: someone removed them. Reload the page and try again.");
    const others = rows.filter((r) => r.id !== had?.id);
    const taken = others.find((r) => r.payeeKeys.some((k) => as.payeeKeys.includes(k)));
    if (taken) throw new Refused(`Some of those payments already belong to ${partyName(view(taken)) || taken.payeeKeys[0]}. Reload the page and try again.`);
    if (as.payeeKeys.includes(NO_PAYEE)) throw new Refused("Payments with no description could be anyone's, so they can't be given to one person.");

    const id = had?.id ?? randomUUID();
    let number: { tinType: TinType | null; tinSealed: string | null; tinLast4: string | null };
    if (digits && input.tinType) {
      const last4 = digits.slice(-4);
      const alike = others.filter((r) => r.tinLast4 === last4 && r.tinSealed);
      if (alike.length > 0 && !claimCompare(db.workspaceId)) {
        throw new Refused("Too many numbers ending like one already on file were tried today, so nothing was saved. Leave the number empty to save the rest, and type it in tomorrow.");
      }
      for (const r of alike) {
        // One nobody can open any more says nothing about this one.
        const theirs = unseal(db.workspaceId, r.id, r.tinSealed!);
        if (theirs === digits) {
          throw new Refused(`${partyName(view(r)) || r.payeeKeys[0]} has that number already. If they are the same person, open their details and add these payments there: one person gets one form.`);
        }
      }
      number = { tinType: input.tinType, tinSealed: encryptSecret(digits, sealedAt(db.workspaceId, id)), tinLast4: last4 };
    } else if (had?.tinSealed) {
      if (input.tinType !== had.tinType) throw new Refused("To change what kind of number it is, type the number again.");
      number = { tinType: had.tinType as TinType, tinSealed: had.tinSealed, tinLast4: had.tinLast4 };
    } else {
      number = { tinType: null, tinSealed: null, tinLast4: null };
    }

    const data = {
      kind,
      payeeKeys: as.payeeKeys,
      needs1099: as.needs1099,
      nameType: input.nameType,
      // One kind of name at a time: the other would come back if it were switched.
      businessName: input.nameType === "B" ? input.businessName : "",
      firstName: input.nameType === "I" ? input.firstName : "",
      middleName: input.nameType === "I" ? input.middleName : "",
      lastName: input.nameType === "I" ? input.lastName : "",
      address1: input.address1,
      address2: input.address2,
      city: input.city,
      state: input.state,
      zip: digitsOf(input.zip),
      phone: digitsOf(input.phone).slice(-10),
      ...number,
    };
    if (had) await tx.taxParty.update({ where: { id }, data });
    else await tx.taxParty.create({ data: { id, ...data } });
    return { id, name: partyName(data) || as.payeeKeys[0] || "" };
  });
}

/** The company's own details, as a form's payer. */
export function savePayer(db: WorkspaceDb, input: z.infer<typeof TaxPartyInput>): Promise<Saved> {
  return saveTaxParty(db, "PAYER", input, { id: null, payeeKeys: [], needs1099: true });
}

/** A contractor's: a new one, or `input.id`'s. An empty number keeps the one on file. */
export function saveContractor(db: WorkspaceDb, input: z.infer<typeof ContractorInput>): Promise<Saved> {
  return saveTaxParty(db, "RECIPIENT", input, { id: input.id, payeeKeys: [...new Set(input.payeeKeys)], needs1099: input.needs1099 });
}

/** Forgets a contractor's details, their number with them. The payments stay. */
export async function removeContractor(db: WorkspaceDb, id: string): Promise<string> {
  const row = await db.taxParty.findFirst({ where: { id, kind: "RECIPIENT" }, select: VIEW });
  if (!row) throw new Refused("Those details are gone already. Reload the page.");
  await db.taxParty.deleteMany({ where: { id, kind: "RECIPIENT" } });
  return partyName(view(row)) || row.payeeKeys[0] || "";
}

function unseal(workspaceId: string, id: string, sealed: string): string | null {
  try {
    return decryptSecret(sealed, sealedAt(workspaceId, id));
  } catch (e) {
    // The message only: it names the fault, never the value.
    console.error("[1099] a taxpayer number can't be opened:", e instanceof Error ? e.message : "unknown");
    return null;
  }
}

// ── The year's list ──────────────────────────────────────────────────────────

/**
 * "ready": a row in the file. "incomplete": owed a form, `missing` says what
 * is still needed. "not-needed": somebody said so. "under": paid less than the
 * year's threshold. "unnamed": payments that don't say who was paid, whatever
 * they come to: they may be somebody's on the list. "by-hand": bills this year
 * or last (PayeeTotal.billedCents) make the amount paid in this one uncertain,
 * and a form goes by the day of payment, so it isn't ours to put on one.
 */
export type ContractorStatus = "ready" | "by-hand" | "incomplete" | "not-needed" | "under" | "unnamed";

export type Contractor = {
  /** Null until someone fills in their details. */
  party: TaxParty | null;
  name: string;
  payees: PayeeTotal[];
  totalCents: number;
  payments: number;
  /** Booked this year and not paid on the day; and the same of last year, which may have been paid in this one. */
  billedCents: number;
  billedBeforeCents: number;
  status: ContractorStatus;
  missing: string[];
};

export type Year1099 = {
  year: number;
  thresholdCents: number;
  payer: TaxParty | null;
  payerMissing: string[];
  contractors: Contractor[];
  /** The accounts this was read from. */
  accounts: Array<{ code: string; name: string }>;
  /** Expense accounts used in the year and on no tax line: a contractor paid from one isn't here. */
  unread: Array<{ code: string; name: string }>;
};

/**
 * Everyone paid on the contractor accounts in a calendar year, one row a
 * person: the payees someone said are theirs are added up before the threshold
 * is looked at, so two spellings of $1,500 each are $3,000.
 */
export async function year1099(db: TenantDb, year: number): Promise<Year1099> {
  return onOneSnapshot(db, async (tx) => {
    const [from, to] = [new Date(year, 0, 1), endOfDay(new Date(year, 11, 31))];
    const codes = await payeeAccountCodes(tx);
    const used = { lines: { some: { journalEntry: { date: { gte: from, lte: to } } } } };
    const named = { select: { code: true, name: true }, orderBy: { code: "asc" } } as const;
    const accounts = await tx.account.findMany({ where: { code: { in: codes }, type: "EXPENSE" }, ...named });
    const unread = await tx.account.findMany({ where: { type: "EXPENSE", taxLine: null, code: { notIn: [...codes, ...UNCATEGORIZED_CODES] }, ...used }, ...named });
    const payees = await paymentsByPayee(tx, from, to, codes, personKey);
    const before = (await paymentsByPayee(tx, new Date(year - 1, 0, 1), endOfDay(new Date(year - 1, 11, 31)), codes, personKey)).filter((p) => p.billedCents !== 0);
    const billedBefore = new Map(before.map((p) => [p.payee, p.billedCents]));
    for (const p of before) {
      if (!payees.some((x) => x.payee === p.payee)) payees.push({ ...p, totalCents: 0, payments: 0, billedCents: 0 });
    }
    const rows = await tx.taxParty.findMany({ select: { ...VIEW, kind: true }, orderBy: { createdAt: "asc" } });
    const payerRow = rows.find((r) => r.kind === "PAYER");
    const payer = payerRow ? view(payerRow) : null;
    const { cents: thresholdCents } = form1099Threshold(year);

    const owner = new Map<string, TaxParty>();
    for (const r of rows) if (r.kind === "RECIPIENT") for (const k of r.payeeKeys) owner.set(k, view(r));
    const groups = new Map<string, { party: TaxParty | null; payees: PayeeTotal[] }>();
    for (const r of rows) if (r.kind === "RECIPIENT") groups.set(r.id, { party: view(r), payees: [] });
    for (const p of payees) {
      const party = owner.get(p.payee) ?? null;
      const key = party?.id ?? `payee:${p.payee}`;
      const g = groups.get(key) ?? { party, payees: [] };
      g.payees.push(p);
      groups.set(key, g);
    }
    const contractors = [...groups.values()].map(({ party, payees }): Contractor => {
      const totalCents = payees.reduce((s, p) => s + p.totalCents, 0);
      const billedCents = payees.reduce((s, p) => s + p.billedCents, 0);
      const billedBeforeCents = payees.reduce((s, p) => s + (billedBefore.get(p.payee) ?? 0), 0);
      const missing = party ? partyMissing(party) : ["legal name", "taxpayer number", "address"];
      const unnamed = !party && payees[0]?.payee === NO_PAYEE;
      const uncertain = billedCents !== 0 || billedBeforeCents !== 0;
      const status: ContractorStatus =
        unnamed && totalCents > 0 ? "unnamed" : totalCents + Math.max(billedBeforeCents, 0) < thresholdCents ? "under" : party && !party.needs1099 ? "not-needed" : missing.length > 0 ? "incomplete" : uncertain ? "by-hand" : "ready";
      return {
        party,
        name: (party && partyName(party)) || payees[0]?.payee || party?.payeeKeys[0] || "",
        payees,
        totalCents,
        payments: payees.reduce((s, p) => s + p.payments, 0),
        billedCents,
        billedBeforeCents,
        status,
        missing: status === "incomplete" ? missing : [],
      };
    });
    contractors.sort((a, b) => b.totalCents - a.totalCents || a.name.localeCompare(b.name));
    return { year, thresholdCents, payer, payerMissing: payer ? partyMissing(payer) : ["legal name", "taxpayer number", "address"], contractors, accounts, unread };
  });
}

// ── The file ─────────────────────────────────────────────────────────────────

const STATE_COLUMNS = (n: 1 | 2) => [
  `State ${n}`,
  `State ${n} - State Tax Withheld`,
  `State ${n} - State/Payer state number`,
  `State ${n} - State income`,
  `State ${n} - Local income tax withheld`,
  `State ${n} - Special Data Entries`,
];
const PARTY_COLUMNS = (who: "Payer" | "Recipient") => [
  `${who} TIN Type`,
  `${who} Taxpayer ID Number`,
  `${who} Name Type`,
  `${who} Business or Entity Name Line 1`,
  `${who} Business or Entity Name Line 2`,
  `${who} First Name`,
  `${who} Middle Name`,
  `${who} Last Name (Surname)`,
  `${who} Suffix`,
  `${who} Country`,
  `${who} Address Line 1`,
  `${who} Address Line 2`,
  `${who} City/Town`,
  `${who} State/Province/Territory`,
  `${who} ZIP/Postal Code`,
];

/** Columns A to BB of the IRS's "1099-NEC Template Formatting Guidelines", tax year 2025, in order. */
export const NEC_COLUMNS = [
  "Form Type",
  "Tax Year",
  ...PARTY_COLUMNS("Payer"),
  "Payer Phone Type",
  "Payer Phone",
  ...PARTY_COLUMNS("Recipient"),
  "Office Code",
  "Form Account Number",
  "2nd TIN Notice",
  "Box 1 - Nonemployee Compensation",
  "Box 2 - Payer made direct sales totaling $5,000 or more of consumer products to a recipient for resale",
  "Box 3 - Excess golden parachute payments",
  "Box 4 - Federal income tax withheld",
  "Combined Federal/State Filing (CF/SF)",
  ...STATE_COLUMNS(1),
  ...STATE_COLUMNS(2),
];

function partyCells(p: TaxParty, tin: string): string[] {
  const business = p.nameType === "B" ? irsBusinessLines(p.businessName) : null;
  const person = p.nameType === "I" ? [p.firstName, p.middleName, p.lastName].map(irsPerson) : ["", "", ""];
  return [
    p.tinType ?? "",
    p.tinType ? formatTin(p.tinType, tin) : "",
    p.nameType,
    business?.[0] ?? "",
    business?.[1] ?? "",
    ...person,
    "",
    "US",
    irsAddress(p.address1),
    irsAddress(p.address2),
    irsCity(p.city),
    p.state,
    p.zip,
  ];
}

/**
 * The year's 1099-NECs, one row each, with the whole taxpayer numbers: for an
 * owner, and nowhere but the file (app/api/export/1099-nec). Everyone who is
 * ready; the page says who isn't. Amounts the books don't hold — tax withheld,
 * a state's copy — are left empty for whoever files.
 */
export async function necFile(db: WorkspaceDb, slug: string, year: number): Promise<{ filename: string; csv: string; count: number }> {
  const list = await year1099(db, year);
  if (!list.payer || list.payerMissing.length > 0) throw new Refused(`Fill in your company's details first: ${list.payerMissing.join(", ")}.`);
  const ready = list.contractors.filter((c) => c.status === "ready" && c.party);
  if (ready.length === 0) throw new Refused(`Nobody's 1099-NEC for ${year} is ready: fill in their details first.`);
  const parties = [list.payer, ...ready.map((c) => c.party!)];
  const sealed = new Map((await db.taxParty.findMany({ where: { id: { in: parties.map((p) => p.id) } }, select: { id: true, tinSealed: true } })).map((r) => [r.id, r.tinSealed]));
  const numberOf = (p: TaxParty): string => {
    const s = sealed.get(p.id);
    const d = s ? unseal(db.workspaceId, p.id, s) : null;
    if (!d) throw new Refused(`${BRAND.name} can't read the taxpayer number on file for ${partyName(p)}. Type it in again.`);
    return d;
  };
  const payer = partyCells(list.payer, numberOf(list.payer));
  const rows = ready.map((c) => [
    "1099-NEC",
    String(year),
    ...payer,
    list.payer!.phone ? "D" : "",
    list.payer!.phone,
    ...partyCells(c.party!, numberOf(c.party!)),
    "",
    "",
    "N",
    dollars(c.totalCents),
    "N",
    "",
    "",
    "",
    ...STATE_COLUMNS(1).map(() => ""),
    ...STATE_COLUMNS(2).map(() => ""),
  ]);
  return { filename: `${slug}-1099-nec-${year}.csv`, csv: BOM + toCsv([NEC_COLUMNS, ...rows]), count: rows.length };
}
