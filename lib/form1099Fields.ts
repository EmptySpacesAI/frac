// The rules of a 1099-NEC that need no database: what year asks for whom, and
// what the IRS takes in a name, an address and a taxpayer number. The form in
// the browser and the save on the server both read them from here.
//
// Field rules: the IRS's "1099-NEC Template Formatting Guidelines" for IRIS,
// tax year 2025 (irs.gov/filing/e-file-information-returns-with-iris).

/**
 * What a contractor must be paid in a calendar year before they get a
 * 1099-NEC: $600 through 2025, $2,000 for 2026 (Pub. L. 119-21 §70433; the
 * IRS's Instructions for Forms 1099-MISC and 1099-NEC). From 2027 it moves with
 * inflation, so `settled` is false until the IRS's figure is written here.
 */
export function form1099Threshold(year: number): { cents: number; settled: boolean } {
  if (year <= 2025) return { cents: 60_000, settled: true };
  return { cents: 200_000, settled: year === 2026 };
}

export const TIN_TYPES = {
  SSN: "Social Security number (SSN)",
  EIN: "Employer ID number (EIN)",
  ITIN: "Individual taxpayer number (ITIN)",
  ATIN: "Adoption taxpayer number (ATIN)",
} as const;
export type TinType = keyof typeof TIN_TYPES;
export const TIN_TYPE_KEYS = Object.keys(TIN_TYPES) as [TinType, ...TinType[]];

/** Two-letter codes of the states, D.C., the territories and the military's post offices. */
export const US_STATES =
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AS GU MP PR VI AA AE AP".split(" ");

export type NameType = "B" | "I";

/** A party's details as typed. Everything may be empty: a W-9 arrives in its own time. */
export type PartyFields = {
  nameType: NameType;
  businessName: string;
  firstName: string;
  middleName: string;
  lastName: string;
  tinType: TinType | null;
  /** As typed, dashes or not; empty keeps the one on file. */
  tin: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
};
export type PartyField = keyof PartyFields;

// ── The IRS's characters ─────────────────────────────────────────────────────

const LATIN: Record<string, string> = { ß: "ss", æ: "ae", Æ: "AE", œ: "oe", Œ: "OE", ø: "o", Ø: "O", ł: "l", Ł: "L", đ: "d", Đ: "D", ð: "d", Ð: "D", þ: "th", Þ: "Th", ı: "i", "’": "'", "‘": "'", "–": "-", "—": "-" };

/** Accents dropped and punctuation plain; a letter of another script is left for the caller to refuse. */
const plain = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/g, (c) => LATIN[c] ?? c);
// No leading hyphen: the rules don't want one, and a spreadsheet reads it as a formula.
const tidy = (s: string) => s.replace(/\s+/g, " ").replace(/^[\s-]+|\s+$/g, "");

/** "Café & Co., Inc." → "Cafe & Co Inc". */
export const irsBusiness = (s: string) => tidy(plain(s).replace(/[.]/g, "").replace(/[^A-Za-z0-9 \-#()&']/g, " "));
/** "Seán O’Brien-Roe" → "Sean OBrien-Roe": a person's name has no apostrophe there. */
export const irsPerson = (s: string) => tidy(plain(s).replace(/[.']/g, "").replace(/[^A-Za-z -]/g, " "));
/** "12 Main St., Apt. #4" → "12 Main St Apt 4". */
export const irsAddress = (s: string) => tidy(plain(s).replace(/[.']/g, "").replace(/[^A-Za-z0-9 /-]/g, " "));
/** "St. Louis" → "St Louis"; "Winston-Salem" → "Winston Salem". */
export const irsCity = (s: string) => tidy(plain(s).replace(/[.']/g, "").replace(/[^A-Za-z ]/g, " "));

/** A business name over the form's two lines of 40, broken at a space; null when it doesn't go. */
export function irsBusinessLines(s: string): [string, string] | null {
  const name = irsBusiness(s);
  if (name.length <= 40) return [name, ""];
  const at = name.lastIndexOf(" ", 40);
  if (at <= 0) return null;
  const rest = tidy(name.slice(at));
  return rest.length <= 40 ? [name.slice(0, at), rest] : null;
}

export const digitsOf = (s: string) => s.replace(/\D/g, "");

/** 123-45-6789, or 12-3456789 for an EIN. */
export function formatTin(type: TinType, digits: string): string {
  return type === "EIN" ? `${digits.slice(0, 2)}-${digits.slice(2)}` : `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
}

/** How a number on file is shown, everywhere: its last four. */
export function maskedTin(type: TinType, last4: string): string {
  return type === "EIN" ? `••-•••${last4}` : `•••-••-${last4}`;
}

/** Why a number can't be one of its kind, or null. It can't say whose it is: only the IRS's TIN matching does. */
export function tinProblem(type: TinType, raw: string): string | null {
  const d = digitsOf(raw);
  if (d.length !== 9 || /[^\d\s-]/.test(raw.trim())) return "It has nine digits.";
  if (type === "EIN") return d.startsWith("00") || /^(\d)\1{8}$/.test(d) ? "That isn't an EIN anyone is given." : null;
  const [area, group, serial] = [d.slice(0, 3), Number(d.slice(3, 5)), d.slice(5)];
  if (type === "SSN") {
    if (area[0] === "9") return "A Social Security number never begins with 9. An ITIN does.";
    return area === "000" || area === "666" || group === 0 || serial === "0000" || /^(\d)\1{8}$/.test(d) ? "That isn't a number Social Security gives out." : null;
  }
  if (area[0] !== "9") return `An ${type} begins with 9.`;
  const itin = (group >= 50 && group <= 65) || (group >= 70 && group <= 88) || (group >= 90 && group <= 92) || (group >= 94 && group <= 99);
  return (type === "ATIN" ? group === 93 : itin) ? null : `That isn't an ${type} the IRS gives out.`;
}

const OTHER_SCRIPT = "The IRS takes plain English letters only. Write it as it is on the W-9.";
const foreign = (s: string) => /[^\x20-\x7e]/.test(plain(s).replace(/[^\p{L}\p{N}]/gu, ""));

/**
 * What is wrong with what was typed, by field. Nothing here for a field left
 * empty: partyMissing says what is still to come.
 */
export function partyProblems(p: PartyFields): Partial<Record<PartyField, string>> {
  const out: Partial<Record<PartyField, string>> = {};
  const text = (field: PartyField, cleaned: (s: string) => string, max: number) => {
    const raw = String(p[field] ?? "").trim();
    if (!raw) return;
    if (foreign(raw)) out[field] = OTHER_SCRIPT;
    else if (!cleaned(raw)) out[field] = "There is nothing in that the IRS takes.";
    else if (cleaned(raw).length > max) out[field] = `The IRS takes at most ${max} characters here.`;
  };
  if (p.nameType === "B") {
    text("businessName", irsBusiness, 80);
    if (!out.businessName && p.businessName.trim() && !irsBusinessLines(p.businessName)) out.businessName = "The IRS takes two lines of 40 characters. Shorten it.";
  } else {
    for (const f of ["firstName", "middleName", "lastName"] as const) {
      text(f, irsPerson, 20);
      if (!out[f] && /\d/.test(p[f])) out[f] = "A person's name has no digits. For a business, choose Business.";
    }
  }
  text("address1", irsAddress, 35);
  text("address2", irsAddress, 35);
  text("city", irsCity, 40);
  if (p.state && !US_STATES.includes(p.state)) out.state = "Choose a state.";
  if (p.zip.trim() && !/^\d{5}(-?\d{4})?$/.test(p.zip.trim())) out.zip = "A ZIP code is five digits, or nine.";
  if (p.phone.trim() && !/^(1)?\d{10}$/.test(digitsOf(p.phone))) out.phone = "A US number has ten digits.";
  if (p.tin.trim()) {
    const wrong = p.tinType ? tinProblem(p.tinType, p.tin) : "Say what kind of number it is.";
    if (wrong) out[p.tinType ? "tin" : "tinType"] = wrong;
  }
  return out;
}

/** What a form still needs, in words for a list. */
export function partyMissing(p: Omit<PartyFields, "tin" | "tinType" | "middleName" | "address2" | "phone"> & { tinLast4: string | null }): string[] {
  return [
    ...((p.nameType === "B" ? irsBusiness(p.businessName) : irsPerson(p.firstName) && irsPerson(p.lastName)) ? [] : ["legal name"]),
    ...(p.tinLast4 ? [] : ["taxpayer number"]),
    ...(irsAddress(p.address1) && irsCity(p.city) && p.state && p.zip ? [] : ["address"]),
  ];
}

/** What to call them: the legal name when there is one. */
export function partyName(p: Pick<PartyFields, "nameType" | "businessName" | "firstName" | "lastName">): string {
  return p.nameType === "B" ? p.businessName.trim() : [p.firstName, p.lastName].map((s) => s.trim()).filter(Boolean).join(" ");
}

/** What anyone filing from this list should know, for the page and an assistant alike. `usd` writes cents. */
export function form1099Notes(year: number, usd: (cents: number) => string): string[] {
  const t = form1099Threshold(year);
  return [
    ...(t.settled ? [] : [`From 2027 the IRS adjusts the $2,000 for inflation. This list uses ${usd(t.cents)} for ${year}: check it against the IRS's figure for the year.`]),
    "Only bank payments on the contractor and professional-fee accounts are counted. The card network reports card payments; rent, and settlements paid to a lawyer, go on a 1099-MISC, which isn't made here.",
    "If you withheld federal or state tax from someone, they get a form whatever they were paid, and the amount withheld goes on it: the books don't say which payments those are.",
  ];
}

/** What the IRS has said about the file's columns for a year. Never that it can be uploaded as it is: only the portal's own template can. */
export function necFileNote(year: number): string {
  const columns =
    year === 2025
      ? "The columns are in the order of the IRS's guidelines for its 2025 template."
      : `The columns are in the order of the IRS's guidelines for its 2025 template, the only ones we have checked.${year >= 2026 ? " The 2026 form adds boxes for cash tips, so its template will probably differ." : ""}`;
  return `${columns} The IRS's IRIS portal takes only the template you download from it, so use this file to fill that in, and check the ZIP codes and taxpayer numbers kept their leading zeros.`;
}
