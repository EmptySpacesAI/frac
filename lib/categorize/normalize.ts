// Turning a bank-feed description into something two transactions from the
// same counterparty share. Pure; exercised by scripts/verifyCategorize.ts.

// Wise writes the counterparty into a sentence. Pull it out so the key is the
// counterparty, not "card transaction of".
const WISE_COUNTERPARTY =
  /(?:issued by|sent money to|received money from|paid to|sent to)\s+(.+?)(?:\s+with reference\b|\s*\(fee\b|\s+for\s+\S+\s+\S+\s+\S+$|$)/i;

/** Lower-case words, nothing else: "GITHUB, INC.*Pay" → "github inc pay". */
export function normalizeText(description: string): string {
  return (
    description
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      // "Top up" / "top-up" / "topup" are one word to the transfer matcher; a
      // bare "top" must never be (it is a merchant name as often as not).
      .replace(/\btop[\s-]?up\b/g, "topup")
      // "INVOICE1003" → "invoice 1003", so the word is matchable and the
      // number drops out of the key. Three digits or more: "f6s" stays "f6s".
      .replace(/([a-z])(\d{3,})\b/g, "$1 $2")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
  );
}

/**
 * Wise appends "(fee: 6.10 USD)" to the description of the transfer the fee
 * belongs to; the fee itself is a separate line (docs/wise.md). Stripped here
 * so that neither the vendor table nor a learned rule ever sees the word
 * "fee" on a vendor payment — whatever the caller (L15).
 */
export function stripFeeSuffix(description: string): string {
  return description.replace(/\s*\(fee:[^)]*\)\s*/gi, " ").trim() || description;
}

/**
 * The text worth matching vendors against: the counterparty when the feed
 * wraps it in a sentence (Wise: "Card transaction of 642.00 EUR issued by
 * Fayendra LISBON (fee: 0.5 USD)" → "fayendra lisbon"), otherwise the whole
 * description with any "(fee: …)" suffix removed.
 */
export function searchText(description: string): string {
  const stripped = stripFeeSuffix(description);
  const wise = stripped.match(WISE_COUNTERPARTY);
  return normalizeText(wise ? wise[1] : stripped);
}

// Keys a rule must not be made from: descriptions the bank writes for a whole
// class of payments. Learning "OUT:wire out → Contractors" would sweep every
// wire ever sent to that account and fire on every future one (deep review
// M22). A key is generic when every word of it is in this set.
export const GENERIC_WORDS = new Set([
  "wire", "wires", "ach", "transfer", "transfers", "payment", "payments", "deposit",
  "deposits", "withdrawal", "withdrawals", "outgoing", "incoming", "out", "in", "to",
  "from", "online", "purchase", "pos", "debit", "credit", "card", "check", "cheque",
  "transaction", "txn", "fee", "fees", "charge", "bank", "brex", "meow", "wise", "ramp", "mercury", "us",
  "usd", "inc", "llc", "the", "and", "via", "topup", "funding", "fund", "sent", "money",
  "received", "internal", "external", "domestic", "international", "swift", "sepa",
  "instant", "pending", "settlement", "refund", "reversal", "adjustment", "interest",
]);

/**
 * The counterparty behind a description, as a short stable key: lower-case,
 * punctuation and reference numbers gone, repeated words folded, at most four
 * words. "NORTHWIND TRADE S.L.U. - QX7PLM2RT08ZK4419B3WDHFN1 ACME AIINC" and
 * next month's payment from the same customer land on the same key. Empty
 * when nothing survives (a description that was only a reference number).
 */
export function merchantKey(description: string): string {
  const text = searchText(description);
  const seen = new Set<string>();
  const words: string[] = [];
  for (const w of text.split(" ")) {
    // Reference numbers, dates, amounts, card suffixes: anything with two
    // digits in it. Single letters are initials and noise ("S.L.U.").
    if (w.length < 2 || /\d.*\d/.test(w) || seen.has(w)) continue;
    seen.add(w);
    words.push(w);
  }
  const first = words.slice(0, 4);
  // Bank boilerplate first — "INCOMING WIRE TRANSFER FROM ACME CORP" — fills
  // the four words with a key nothing can be learned from, and every such
  // deposit stayed in Uncategorized for good. Only then is the key taken
  // from the words after it; a key that already names someone stays exactly
  // as the rules were learned under it (A4-25).
  if (first.length > 0 && first.every((w) => GENERIC_WORDS.has(w))) {
    const named = words.filter((w) => !GENERIC_WORDS.has(w)).slice(0, 4);
    if (named.length > 0) return named.join(" ");
  }
  return first.join(" ");
}

// How the money travelled, beyond GENERIC_WORDS: never a person's name.
const RAIL_WORDS = new Set(["zelle", "venmo", "paypal", "autopay", "recurring", "scheduled", "paid", "pay", "cashed", "cleared", "number", "no", "ref", "conf"]);
// These are, as often as not (Bill, April), so only a description with nothing else is nobody's.
const MAYBE_NAMES = new Set(["bill", "invoice", "jan", "january", "feb", "february", "mar", "march", "apr", "april", "may", "jun", "june", "jul", "july", "aug", "august", "sep", "sept", "september", "oct", "october", "nov", "november", "dec", "december"]);

/**
 * The person or firm behind a payment, for a 1099: every word after the bank's
 * own opening ones, so "Zelle payment to Jane Doe" and "ACH JANE DOE 0412" are
 * "jane doe", and Jane Smith is somebody else. merchantKey stops at four words,
 * which is right for a rule and wrong for a tax form: it would give two people
 * one key. This errs the other way — a longer description is a key of its own,
 * for a person to join, and Studio 54 isn't Studio 99. Empty when the bank
 * names nobody ("CHECK 1042").
 */
export function personKey(description: string): string {
  const words = searchText(description.replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, " "))
    .split(" ")
    // A reference number: three digits or more, or letters and digits mixed. A date is gone already.
    .filter((w, i, all) => w && !/\d.*\d.*\d/.test(w) && !(/\d.*\d/.test(w) && /[a-z]/.test(w)) && all.indexOf(w) === i);
  const named = words.findIndex((w) => !GENERIC_WORDS.has(w) && !RAIL_WORDS.has(w) && !/^\d+$/.test(w));
  const key = named === -1 ? [] : words.slice(named);
  const says = key.some((w) => !GENERIC_WORDS.has(w) && !RAIL_WORDS.has(w) && !MAYBE_NAMES.has(w) && !/^\d+$/.test(w));
  return says ? key.join(" ") : "";
}

/** True when `phrase` occurs as whole words inside `text` (both normalised). */
export function containsPhrase(text: string, phrase: string): boolean {
  for (let from = 0; ; from++) {
    const i = text.indexOf(phrase, from);
    if (i === -1) return false;
    const end = i + phrase.length;
    const before = i === 0 || text[i - 1] === " ";
    const after = end === text.length || text[end] === " ";
    if (before && after) return true;
    from = i;
  }
}
