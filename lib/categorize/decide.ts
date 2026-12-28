// Which account a bank-feed transaction belongs to. Pure — no database, no
// network — so scripts/verifyCategorize.ts can pin every rule down.
//
// Order, most trusted first:
//   1. what this workspace taught us (a CategoryRule from a re-categorisation)
//   2. a founder's name — money from them is a loan to the company; money to
//      them repays what the company owes them (2600), else is compensation
//   3. the vendor table for a SaaS startup's usual suppliers
//   4. "we don't know": Uncategorized, out or in. Never a guess at revenue.

import {
  DUE_TO_FOUNDERS_CODE,
  UNCATEGORIZED_CODE as UNCATEGORIZED_EXPENSE_CODE,
  UNCATEGORIZED_INCOME_CODE,
} from "@/lib/accounts";
import { containsPhrase, normalizeText, ruleKeysOf, searchText } from "./normalize";
import { INFLOW_VENDORS, VENDORS } from "./vendors";

export type Direction = "IN" | "OUT";

export { UNCATEGORIZED_EXPENSE_CODE, UNCATEGORIZED_INCOME_CODE };
const FOUNDER_COMPENSATION_CODE = "5210";
export { DUE_TO_FOUNDERS_CODE };

export type Knowledge = {
  /** `${direction}:${merchantKey}` → account id. */
  rules: Map<string, string>;
  /**
   * The founders' names — the company's owners, as given by their sign-in
   * provider. A member invited to work in the books (a CPA, an employee) is
   * not one: money to them isn't founder compensation (sweep S6).
   */
  people: string[];
  /**
   * What 2600 Due to Founders says the company owes its founders, in cents.
   * Money out to a founder repays that first (makeCategorizer), so a
   * reimbursement doesn't land in Founder Compensation as a second expense.
   */
  owedToFoundersCents?: number;
  /**
   * Accounts a rule may not decide for a founder: 2600 and 5210. Which of the
   * two a payment to a founder is depends on what the company owes them that
   * day, so a rule learned from one hand pick would book every later payment
   * the same way — onto 2600 after it's repaid (a loan to the founder), or
   * onto 5210 while it's owed (the repayment expensed twice) (R-H7).
   */
  founderAccountIds?: Set<string>;
  /**
   * Where an owner's money books for this kind of company
   * (lib/companyProfile.ts → ownerIn, ownerOut). Absent: a loan in (2600) and
   * pay out (5210), as a corporation's is.
   */
  ownerCodes?: { in: string; out: string };
  /**
   * The company's own name. Its words are dropped from members' names before
   * matching, so a founders@ account named after the company ("Acme AI")
   * does not turn "ACME AI INC - TRANSFER" into a founder loan (M23).
   */
  workspaceName?: string;
};

/**
 * The accounts the owner logic itself picks: what an owner is owed, and where
 * their money in and out books for this kind of company.
 */
function ownerLogicCodes(ownerCodes?: { in: string; out: string }): string[] {
  return [...new Set([DUE_TO_FOUNDERS_CODE, ownerCodes?.in ?? DUE_TO_FOUNDERS_CODE, ownerCodes?.out ?? FOUNDER_COMPENSATION_CODE])];
}

/**
 * The accounts a learned rule may not choose for an owner: the ones the owner
 * logic picks, and 5210, an owner's pay, on every chart. Where a transfer to
 * an owner is a draw or a distribution (a partnership, an S corporation),
 * their pay is filed to 5210 by hand, payment by payment; a rule learned from
 * one would expense every later draw.
 */
export function ownerDecidedCodes(ownerCodes?: { in: string; out: string }): string[] {
  return [...new Set([...ownerLogicCodes(ownerCodes), FOUNDER_COMPENSATION_CODE])];
}

type Decision =
  | { via: "rule"; accountId: string }
  | { via: "person" | "vendor" | "fallback"; code: string };

/** The rule a description falls under, as `Knowledge.rules` keys it and with its account; today's key before the earlier one (ruleKeysOf). */
function ruleFor(direction: Direction, description: string, knowledge: Knowledge): { key: string; accountId: string } | undefined {
  for (const key of ruleKeysOf(description)) {
    const accountId = knowledge.rules.get(`${direction}:${key}`);
    if (accountId) return { key, accountId };
  }
  return undefined;
}

// A name is matched when every word of it appears in the description — so
// "Priya Raman — Priya Raman - Bill" is caught, and a one-word
// name is ignored rather than matched against every "Sam" on the feed. Words
// the company's own name contains are dropped first (and a name left with one
// word is then ignored like any other).
//
// A word may also match a near-spelling: one edit apart when both are 6+
// letters — the bank has "Katarina", Google has "Katharina", and it is the
// same founder — or the bank's word cut short of the name's, 7+ letters of it:
// "CHRISTOPH" for Christopher. A cut is the start of the name, not any shared
// start: Patrick is not Patricia, nor Stephen Stephanie, nor Alexander
// Alexandra, though each pair begins alike. The lengths keep it most of a
// name rather than a syllable: Martin is not Martinez, Daniel not Danielle,
// Maria not Marina. (Johnson/Johnston remains one edit apart, which is the
// same variance a bank produces; every word of the name has to match, so it
// takes the other name word too.)
function namesOf(people: string[], workspaceName?: string): string[][] {
  const company = new Set(normalizeText(workspaceName ?? "").split(" ").filter(Boolean));
  return people
    .map((p) => normalizeText(p).split(" ").filter((w) => w.length > 1 && !company.has(w)))
    .filter((words) => words.length >= 2);
}

// Worked out once per body of knowledge, not once per transaction: a sync
// decides thousands of rows against the same few founders (D3-19).
const NAMES = new WeakMap<Knowledge, string[][]>();
function namesFor(knowledge: Knowledge): string[][] {
  let names = NAMES.get(knowledge);
  if (!names) {
    names = namesOf(knowledge.people, knowledge.workspaceName);
    NAMES.set(knowledge, names);
  }
  return names;
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Whether the description's word `seen` is the name's word `name`, near enough. */
function sameWord(name: string, seen: string): boolean {
  if (name === seen) return true;
  if (name.length >= 6 && seen.length >= 6 && editDistance(name, seen) <= 1) return true;
  return seen.length >= 7 && name.startsWith(seen);
}

/** Whether a description names one of the founders (Knowledge.people). */
export function namesAFounder(description: string, founders: Pick<Knowledge, "people" | "workspaceName">): boolean {
  return matchesPerson(searchText(description), namesOf(founders.people, founders.workspaceName));
}

function matchesPerson(text: string, names: string[][]): boolean {
  return personIn(text, names) !== null;
}

/** The first name every word of which appears in `text`, as its words. */
function personIn(text: string, names: string[][]): string[] | null {
  const words = text.split(" ");
  return names.find((name) => name.every((n) => words.some((w) => sameWord(n, w)))) ?? null;
}

// The longest matching phrase wins, so "uber eats" beats "uber" and "amazon
// web services" beats "amazon" wherever they sit in the table. Two matches of
// equal length go to whichever comes first in the table — deliberate and
// stable, so order the table with that in mind ("grab" the ride before "deli").
function matchVendor(text: string, table: typeof VENDORS): string | null {
  return vendorIn(text, table)?.code ?? null;
}

function vendorIn(text: string, table: typeof VENDORS): { code: string; phrase: string } | null {
  let best: { code: string; phrase: string } | null = null;
  for (const rule of table) {
    if (rule.unless?.some((w) => containsPhrase(text, w))) continue;
    // A plain-word name, when it is the whole description.
    if (rule.alone?.includes(text) && text.length > (best?.phrase.length ?? 0)) best = { code: rule.code, phrase: text };
    for (const phrase of rule.phrases) {
      if (phrase.length > (best?.phrase.length ?? 0) && containsPhrase(text, phrase)) {
        best = { code: rule.code, phrase };
      }
    }
  }
  return best;
}

/**
 * The account a rule this workspace taught says, unless it is a founder's
 * 2600 or 5210 rule and the description names a founder — the founder logic
 * decides those (Knowledge.founderAccountIds).
 */
function learnedRule(
  input: { description: string; direction: Direction },
  knowledge: Knowledge
): string | undefined {
  const learned = ruleFor(input.direction, input.description, knowledge)?.accountId;
  if (!learned || !knowledge.founderAccountIds?.has(learned)) return learned;
  return matchesPerson(searchText(input.description), namesFor(knowledge)) ? undefined : learned;
}

export function decide(
  input: { description: string; direction: Direction },
  knowledge: Knowledge
): Decision {
  const { description, direction } = input;

  const learned = learnedRule(input, knowledge);
  if (learned) return { via: "rule", accountId: learned };

  const text = searchText(description);

  const vendor = matchVendor(text, direction === "OUT" ? VENDORS : INFLOW_VENDORS);
  // Where an owner's money is equity, a vendor the words name comes first:
  // on a sole proprietor's bank account the name on a Stripe payout or a
  // Gusto debit is the owner's own, and read as the owner's money the sale
  // or the bill would leave the profit and loss without anyone seeing it.
  // A corporation's owner is paid by name through those same vendors'
  // rails far less often than directly, and its match stays first.
  const equityOwner = !!knowledge.ownerCodes && knowledge.ownerCodes.out !== FOUNDER_COMPENSATION_CODE;
  if (vendor && equityOwner) return { via: "vendor", code: vendor };

  if (matchesPerson(text, namesFor(knowledge))) {
    return {
      via: "person",
      code: direction === "OUT" ? (knowledge.ownerCodes?.out ?? FOUNDER_COMPENSATION_CODE) : (knowledge.ownerCodes?.in ?? DUE_TO_FOUNDERS_CODE),
    };
  }

  if (vendor) return { via: "vendor", code: vendor };

  return {
    via: "fallback",
    code: direction === "OUT" ? UNCATEGORIZED_EXPENSE_CODE : UNCATEGORIZED_INCOME_CODE,
  };
}

/**
 * Why a line sits on the account it does — the categoriser's own reasoning,
 * replayed against what the workspace knows now (sweep S27). "rule": a rule
 * this company taught; "person": a founder's name; "vendor": the vendor
 * table; "bank": the feed said so (a fee, cashback, interest); "card": a
 * payment onto a card (the Brex card's type or words, or a Ramp payment's
 * 1095 clearing side); "none":
 * nothing matched yet; "hand": a person picked it, and no rule says so.
 * Either direction's reasoning counts, since a refund is booked the way its
 * purchase was.
 */
type Reason =
  | { via: "rule"; detail: string }
  | { via: "person"; detail: string }
  | { via: "vendor"; detail: string }
  | { via: "bank" | "card" | "none" | "hand" };

const FEED_DECLARED_CODES = new Set(["5900", "4100", "4900"]);
// A payment onto a card, as the line that isn't the bank's reads: a Brex
// paydown from the bank is DR 2000; Ramp's own payment row is DR 2010 Ramp
// Card / CR 1095 clearing (lib/syncRamp.ts), and a bank's row for it, while
// Ramp isn't connected, is filed to 1095 or 2010; Mercury's IO card is paid
// from checking onto 2020 (lib/syncMercury.ts).
export const CARD_PAYMENT_CODES = new Set(["2000", "2010", "1095", "2020"]);

export function explain(
  input: { description: string; direction: Direction },
  knowledge: Knowledge,
  current: { code: string; accountId: string }
): Reason {
  if (current.code === UNCATEGORIZED_EXPENSE_CODE || current.code === UNCATEGORIZED_INCOME_CODE) return { via: "none" };
  const text = searchText(input.description);
  const directions: Direction[] = input.direction === "OUT" ? ["OUT", "IN"] : ["IN", "OUT"];
  for (const direction of directions) {
    const rule = ruleFor(direction, input.description, knowledge);
    if (rule?.accountId === current.accountId) return { via: "rule", detail: rule.key };
  }
  if (CARD_PAYMENT_CODES.has(current.code)) return { via: "card" };
  const person = personIn(text, namesFor(knowledge));
  if (person && ownerLogicCodes(knowledge.ownerCodes).includes(current.code)) {
    return { via: "person", detail: person.join(" ") };
  }
  for (const direction of directions) {
    const vendor = vendorIn(text, direction === "OUT" ? VENDORS : INFLOW_VENDORS);
    if (vendor?.code === current.code) return { via: "vendor", detail: vendor.phrase };
  }
  if (FEED_DECLARED_CODES.has(current.code)) return { via: "bank" };
  return { via: "hand" };
}

/** A Reason in words, for the Transactions row and the assistant. */
export function reasonText(r: Reason): string {
  switch (r.via) {
    case "rule":
      return `Your rule · “${r.detail}”`;
    case "person":
      return `A founder's name · ${r.detail}`;
    case "vendor":
      return `Vendor table · “${r.detail}”`;
    case "bank":
      return "Marked by the bank";
    case "card":
      return "A payment onto the card";
    case "none":
      return "Nothing matched yet";
    case "hand":
      return "Picked by hand";
  }
}
