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

// Words the bank writes for a whole class of payments, never a counterparty's
// own: what a key must not be made of. Learning "OUT:wire out → Contractors"
// would sweep every wire ever sent to that account and fire on every future
// one (deep review M22).
const GENERIC_WORDS = new Set([
  "wire", "wires", "ach", "transfer", "transfers", "payment", "payments", "deposit",
  "deposits", "withdrawal", "withdrawals", "outgoing", "incoming", "out", "in", "to",
  "from", "online", "purchase", "pos", "debit", "credit", "card", "check", "cheque",
  "transaction", "txn", "fee", "fees", "charge", "bank", "brex", "meow", "wise", "ramp", "mercury", "us",
  "usd", "inc", "llc", "the", "and", "via", "topup", "funding", "fund", "sent", "money",
  "received", "internal", "external", "domestic", "international", "swift", "sepa",
  "instant", "pending", "settlement", "refund", "reversal", "adjustment", "interest",
]);

// How the money travelled, beyond GENERIC_WORDS: never a person's name.
const RAIL_WORDS = new Set(["zelle", "venmo", "paypal", "autopay", "recurring", "scheduled", "paid", "pay", "cashed", "cleared", "number", "no", "ref", "conf"]);

// Everything a bank opens a description with before it names anyone: the two
// sets above, and the words of "RECURRING PAYMENT AUTHORIZED ON 03/15 …". One
// set for where a key starts (merchantKey) and for whether a key says anything
// at all (isGenericKey), so the two can't disagree.
const BOILERPLATE_WORDS = new Set([...GENERIC_WORDS, ...RAIL_WORDS, "authorized", "on"]);

// The words among them that are as often a company's own name ("Mercury
// Insurance", "Bank of America", "US Postal Service"): boilerplate when a key
// is nothing else, but never dropped from the front of one.
const ALSO_NAMES = new Set(["brex", "meow", "wise", "ramp", "mercury", "bank", "us"]);

/** A key no rule can be learned from, or be followed by: bank boilerplate and nothing else. */
export function isGenericKey(key: string): boolean {
  const words = normalizeText(key).split(" ").filter(Boolean);
  return words.length === 0 || words.every((w) => BOILERPLATE_WORDS.has(w));
}

/** A description's words worth keying on, in order, each once. */
function keyWords(description: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const w of searchText(description).split(" ")) {
    // Reference numbers, dates, amounts, card suffixes: anything with two
    // digits in it. Single letters are initials and noise ("S.L.U.").
    if (w.length < 2 || /\d.*\d/.test(w) || seen.has(w)) continue;
    seen.add(w);
    words.push(w);
  }
  return words;
}

/**
 * The counterparty behind a description, as a short stable key: lower-case,
 * punctuation and reference numbers gone, repeated words folded, the bank's
 * own opening words dropped, at most four words. "NORTHWIND TRADE S.L.U. -
 * QX7PLM2RT08ZK4419B3WDHFN1 ACME AIINC" and next month's payment from the
 * same customer land on the same key. Empty when nothing survives (a
 * description that was only a reference number).
 *
 * The opening words go before the four are counted: "RECURRING PAYMENT
 * AUTHORIZED ON 03/15 ADOBE" and the same wording for an insurer are "adobe"
 * and "state farm", not one key made of the bank's sentence that a single
 * pick would then file every such payment under; and "Zelle payment to Jane
 * Doe" is "jane doe", not a key Jane Smith shares. A description that is
 * boilerplate throughout keeps its words — a key isGenericKey refuses.
 */
export function merchantKey(description: string): string {
  const words = keyWords(description);
  const named = words.findIndex((w) => !BOILERPLATE_WORDS.has(w) || ALSO_NAMES.has(w));
  // Nothing but boilerplate after it either ("Mercury payment"): the whole description, as before.
  const key = named === -1 ? words : words.slice(named);
  return (key.every((w) => BOILERPLATE_WORDS.has(w)) ? words : key).slice(0, 4).join(" ");
}

/**
 * The key rules were saved under before the opening words were dropped: the
 * first four words, boilerplate included, unless all four were generic. Only
 * for finding a rule taught then (lib/categorize/decide.ts → ruleFor);
 * nothing new is saved under it.
 */
export function earlierMerchantKey(description: string): string {
  const words = keyWords(description);
  const first = words.slice(0, 4);
  if (first.length > 0 && first.every((w) => GENERIC_WORDS.has(w))) {
    const named = words.filter((w) => !GENERIC_WORDS.has(w)).slice(0, 4);
    if (named.length > 0) return named.join(" ");
  }
  return first.join(" ");
}

/**
 * The keys a rule for this description may be saved under, the one to try
 * first leading: today's, then the earlier one when it differs and still
 * names somebody. An earlier key that is only the bank's wording ("recurring
 * payment authorized on") is left out, so a rule taught under it stops
 * filing unrelated payees together.
 */
export function ruleKeysOf(description: string): string[] {
  const key = merchantKey(description);
  const earlier = earlierMerchantKey(description);
  const keys = key ? [key] : [];
  if (earlier && earlier !== key && !isGenericKey(earlier)) keys.push(earlier);
  return keys;
}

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
