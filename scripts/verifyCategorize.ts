// What the categoriser decides, pinned down. Pure — no database, no token.
//   pnpm run verify:categorize
// The descriptions are real ones from bank feeds (Brex card and cash, Meow,
// Wise), so a change to the vendor table or the normaliser shows up here
// before it shows up on someone's P&L.
import { decide, explain, reasonText, type Knowledge } from "@/lib/categorize/decide";
import { earlierMerchantKey, isGenericKey, merchantKey, personKey, searchText } from "@/lib/categorize/normalize";
import { makeCategorizer, owedByDay } from "@/lib/categorize";
import { whyCategorized } from "@/lib/categorize/why";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const none: Knowledge = { rules: new Map(), people: [] };
const team: Knowledge = { rules: new Map(), people: ["Priya Raman", "Katarina Novak", "Sam"] };

const out = (d: string, k: Knowledge = none) => decide({ description: d, direction: "OUT" }, k);
const inn = (d: string, k: Knowledge = none) => decide({ description: d, direction: "IN" }, k);
const codeOf = (r: ReturnType<typeof decide>) => ("code" in r ? r.code : `acct:${r.accountId}`);

console.log("\n— merchantKey: the same counterparty, the same key —");
check("drops the reference and folds the company", merchantKey("NORTHWIND TRADE S.L.U. - QX7PLM2RT08ZK4419B3WDHFN1 ACME AIINC") === "northwind trade acme aiinc", merchantKey("NORTHWIND TRADE S.L.U. - QX7PLM2RT08ZK4419B3WDHFN1 ACME AIINC"));
check("next month's payment lands on the same key", merchantKey("NORTHWIND TRADE S.L.U. - X9QK22MMA ACME AIINC") === merchantKey("NORTHWIND TRADE S.L.U. - QX7PLM2RT08ZK4419B3WDHFN1 ACME AIINC"));
check("Meow's payee — payee - type collapses the repeat", merchantKey("Priya Raman — Priya Raman - Bill") === "priya raman bill");
check("Wise card: the merchant, not the sentence", merchantKey("Card transaction of 642.00 EUR issued by Fayendra LISBON (fee: 0.5 USD)") === "fayendra lisbon", merchantKey("Card transaction of 642.00 EUR issued by Fayendra LISBON (fee: 0.5 USD)"));
check("a 1099's key is the whole name, whatever the rail", personKey("Zelle payment to Jane Doe") === "jane doe" && personKey("ACH JANE DOE 0412") === "jane doe" && personKey("Zelle payment to Jane Smith") === "jane smith" && personKey("ZELLE TO J DOE") === "j doe", [personKey("Zelle payment to Jane Doe"), personKey("ZELLE TO J DOE")].join(" | "));
check("…and nobody's when the bank names nobody", ["CHECK 1042", "CHECK PAID 1042", "BILL PAY CHECK NO 12", "CHECK 04/12", "ACH PAYMENT 88213", "WIRE OUT", "ACH MAY INVOICE", ""].every((d) => personKey(d) === ""));
check("a number in a name tells two firms apart, and a date or a reference doesn't split one", personKey("ACH STUDIO 54 LLC") !== personKey("ACH STUDIO 99 LLC") && personKey("ACH JANE DOE 04/12") === "jane doe" && personKey("ACH JANE DOE X9QK22MMA") === "jane doe" && personKey("ACH BILL SMITH") === "bill smith", personKey("ACH STUDIO 54 LLC"));
check("Wise send", merchantKey("Sent money to Lantern Events Limited (fee: 6.10 USD)") === "lantern events limited");
check(
  "bank boilerplate first: the key is the counterparty after it (A4-25)",
  merchantKey("INCOMING WIRE TRANSFER FROM ACME CORP 0412") === "acme corp",
  merchantKey("INCOMING WIRE TRANSFER FROM ACME CORP 0412")
);
check("…and the bank's opening word goes from a key that names someone", merchantKey("ACH JANE DOE 0412") === "jane doe", merchantKey("ACH JANE DOE 0412"));
// One bank's wording for every standing payment: keyed on its first four
// words, a single pick filed every payee under one rule.
check(
  "a bank's sentence before the payee is no part of the key",
  merchantKey("RECURRING PAYMENT AUTHORIZED ON 03/15 ADOBE") === "adobe" && merchantKey("RECURRING PAYMENT AUTHORIZED ON 03/18 STATE FARM") === "state farm",
  `${merchantKey("RECURRING PAYMENT AUTHORIZED ON 03/15 ADOBE")} / ${merchantKey("RECURRING PAYMENT AUTHORIZED ON 03/18 STATE FARM")}`
);
check(
  "two people paid the same way are two keys",
  merchantKey("Zelle payment to Jane Doe") === "jane doe" && merchantKey("Zelle payment to Jane Smith") === "jane smith" && merchantKey("Recurring Zelle payment to Jane Doe") === "jane doe"
);
check(
  "a company named like a bank's own word keeps it",
  merchantKey("MERCURY INSURANCE 0412") === "mercury insurance" && merchantKey("ACH BANK OF THE WEST") === "bank of the west" && merchantKey("Mercury payment") === "mercury payment" && isGenericKey(merchantKey("Mercury payment")),
  `${merchantKey("MERCURY INSURANCE 0412")} / ${merchantKey("ACH BANK OF THE WEST")} / ${merchantKey("Mercury payment")}`
);
check(
  "the bank's sentence alone is a key nothing is learned from",
  isGenericKey(merchantKey("RECURRING PAYMENT AUTHORIZED ON 03/15")) && isGenericKey("zelle payment to") && isGenericKey("recurring payment authorized on") && !isGenericKey("jane doe") && !isGenericKey("state farm")
);
check(
  "the key rules were saved under before is still worked out, for finding them",
  earlierMerchantKey("ACH JANE DOE 0412") === "ach jane doe" && earlierMerchantKey("RECURRING PAYMENT AUTHORIZED ON 03/15 ADOBE") === "recurring payment authorized on"
);
{
  const earlier: Knowledge = { rules: new Map([["OUT:ach jane doe", "acct_contractors"]]), people: [] };
  const d = decide({ description: "ACH JANE DOE 0412", direction: "OUT" }, earlier);
  check("a rule taught under the earlier key still decides", d.via === "rule" && d.accountId === "acct_contractors", JSON.stringify(d));
  check("…and says so by that key", reasonText(explain({ description: "ACH JANE DOE 0412", direction: "OUT" }, earlier, { code: "5300", accountId: "acct_contractors" })) === "Your rule · “ach jane doe”");
  const both: Knowledge = { rules: new Map([["OUT:ach jane doe", "acct_contractors"], ["OUT:jane doe", "acct_rent"]]), people: [] };
  const d2 = decide({ description: "ACH JANE DOE 0412", direction: "OUT" }, both);
  check("…but one taught since comes first", d2.via === "rule" && d2.accountId === "acct_rent", JSON.stringify(d2));
  const sentence: Knowledge = { rules: new Map([["OUT:recurring payment authorized on", "acct_software"]]), people: [] };
  const insurer = decide({ description: "RECURRING PAYMENT AUTHORIZED ON 03/18 STATE FARM", direction: "OUT" }, sentence);
  check("an earlier rule keyed on the bank's sentence no longer files every payee under it", insurer.via !== "rule", JSON.stringify(insurer));
}
check("…and a description that is only boilerplate stays generic", merchantKey("WIRE OUT") === "wire out");
check("Wise receive", merchantKey("Received money from Katarina Novak with reference ") === "katarina novak");
check("Brex tag suffix survives (it is part of the name Brex gives)", merchantKey("google workspace_acmel") === "google workspace acmel");
check("a bare reference number has no key", merchantKey("ZZ00TST-2291") === "");
check("case and punctuation don't matter", merchantKey("GitHub, Inc.") === merchantKey("GITHUB INC"));
check("at most four words", merchantKey("one two three four five six").split(" ").length === 4);
check("a number glued to a word is split off (INVOICE1003)", merchantKey("ACME CO - INVOICE1003") === "acme co invoice");
check("…but a short one stays part of the word (f6s)", merchantKey("GC<>F6S NETWORK - ZZ00TST") === "gc f6s network");

console.log("\n— searchText: what the vendor table sees —");
check("Wise's (fee: …) never reaches the matcher", !searchText("Sent money to Lantern Events Limited (fee: 6.10 USD)").includes("fee"));
check("…nor on a description without a counterparty sentence (L15)", searchText("ACME CORP (fee: 0.5 USD)") === "acme corp" && codeOf(out("ACME CORP (fee: 0.5 USD)")) === "6900");
check("an ordinary description is passed whole", searchText("AWS EMEA SARL") === "aws emea sarl");

console.log("\n— vendors: a SaaS startup's usual suppliers —");
const expectOut: Array<[string, string]> = [
  ["AWS EMEA SARL", "5100"],
  ["Amazon Web Services", "5100"],
  ["AMZN Mktp US*2K4J", "5400"],
  ["Vercel Inc.", "5100"],
  ["OPENAI *CHATGPT SUBSCR", "5000"],
  ["OpenAI", "5100"],
  ["Anthropic", "5100"],
  ["Claude", "5000"],
  ["Alibaba Cloud", "5100"],
  ["Openrouter", "5100"],
  ["netcup GmbH", "5100"],
  ["GITHUB, INC.", "5000"],
  ["google workspace_acmel", "5000"],
  ["Google Ads", "5700"],
  ["Google Cloud", "5100"],
  ["Cursor, AI Powered IDE", "5000"],
  ["Apollo", "5750"],
  ["Smartlead", "5750"],
  ["Dribbble", "5000"],
  ["Proton", "5000"],
  ["Proton (refund)", "5000"],
  ["Stable", "5400"],
  ["Tello Mobile", "5400"],
  ["Saudia Airlines", "5500"],
  ["Card transaction of 592.62 SAR issued by Agoda.com Worth Eli (fee: 0 USD)", "5500"],
  ["bolteu               r", "5500"],
  ["Bolt.new", "5000"],
  ["Uber Eats", "5600"],
  ["UBER *TRIP", "5500"],
  ["Gusto", "5200"],
  ["Deel Inc", "5300"],
  ["Upwork", "5300"],
  ["Clerky", "5800"],
  ["Stripe Atlas", "5800"],
  ["DELAWARE DIVISION OF CORPORATIONS", "5850"],
  ["Harvard Business Services", "5850"],
  ["Wise bank details acquisition", "5900"],
  ["Foreign transaction fee", "5900"],
  ["Sent money to Lantern Events Limited (fee: 6.10 USD)", "6900"],
  ["BRAMBLE LLC", "6900"],
  ["REFRAME HOLDINGS, LLC", "6900"],
  ["Acme AI - Transfer", "6900"],
];
for (const [d, code] of expectOut) check(`${d} → ${code}`, codeOf(out(d)) === code, codeOf(out(d)));

console.log("\n— money in: only what we recognise is revenue —");
const expectIn: Array<[string, string]> = [
  ["STRIPE - TRANSFER", "4000"],
  ["STRIPE PAYOUT", "4000"],
  ["HARBORVIEW LEARNING SLU - INVOICE 1004", "4000"],
  ["NORTHWIND TRADE S.L.U. - QX7PLM2RT08ZK4419B3WDHFN1 ACME AIINC INVOICE1003", "4000"],
  ["LINK.COM - CASH BACK", "4100"],
  ["Brex Rewards", "4100"],
  ["Interest", "4900"],
  ["NORTHWIND TRADE S.L.U. - QX7PLM2RT08ZK4419B3WDHFN1 ACME AIINC", "4990"],
  ["FICTIA NA ME - incoming transfer from FICTIA NA ME", "4990"],
  ["ACME AI, INC. — ACME AI, INC. - TRANSFER", "4990"],
];
for (const [d, code] of expectIn) check(`${d} → ${code}`, codeOf(inn(d)) === code, codeOf(inn(d)));

console.log("\n— words that used to mis-file money (S13) —");
check("a SAFE wire that says 'inv' is not revenue", codeOf(inn("SAFE INV ACME VENTURES")) === "4990");
check("Stripe Capital is a loan, not revenue", codeOf(inn("STRIPE CAPITAL LOAN DISBURSEMENT")) === "4990");
check("a refund that names an invoice is not revenue", codeOf(inn("ACME REFUND INVOICE 1234")) === "4990");
check("…but a customer paying an invoice is", codeOf(inn("ACME CORP INVOICE 1003")) === "4000");
check("money back from treasury is the company's own, not income", codeOf(inn("MEOW TREASURY REDEMPTION")) === "4990");
check("an ATM withdrawal is for a person to say", codeOf(out("ATM WITHDRAWAL 1234 MAIN ST")) === "6900");
check("Delaware North at the airport isn't a state fee", codeOf(out("DELAWARE NORTH JFK")) !== "5850");
check("…the Delaware franchise tax is", codeOf(out("STATE OF DELAWARE FRANCHISE TAX")) === "5850");
check("a T-bill bought from the US Treasury isn't a tax (R-L53)", codeOf(out("US TREASURY TREASURYDIRECT T-BILL PURCHASE")) !== "5850");
check("…a payment to the IRS is", codeOf(out("IRS USATAXPYMT 2026")) === "5850");
check("a contractor named Clay isn't sales tooling", codeOf(out("CLAY ROBERTS")) !== "5750");
// A vendor named by a plain word matches it whole, or qualified — not inside
// someone else's name.
check("Apollo Pharmacy isn't sales tooling", codeOf(out("APOLLO PHARMACY 0412")) !== "5750", codeOf(out("APOLLO PHARMACY 0412")));
check("…Apollo.io is", codeOf(out("APOLLO.IO")) === "5750");
check("the wasabi at a sushi bar is a meal, not cloud storage", codeOf(out("WASABI SUSHI BAR")) === "5600", codeOf(out("WASABI SUSHI BAR")));
check("…Wasabi Technologies is cloud storage", codeOf(out("WASABI TECHNOLOGIES")) === "5100");
check("a granola bar from a cafe is a meal, not software", codeOf(out("GRANOLA BAR CAFE")) === "5600", codeOf(out("GRANOLA BAR CAFE")));
check("…Granola the app is software", codeOf(out("GRANOLA.AI")) === "5000" && codeOf(out("Granola")) === "5000");
check("parking at a railway station is travel", codeOf(out("UNION RAILWAY STATION PARKING")) === "5500", codeOf(out("UNION RAILWAY STATION PARKING")));
check("…Railway the host is cloud", codeOf(out("RAILWAY.APP")) === "5100" && codeOf(out("Railway")) === "5100");
check("a stable is not a mailbox", codeOf(out("SUNNY HILL STABLE")) === "6900", codeOf(out("SUNNY HILL STABLE")));
check("Linear Logistics is not Linear", codeOf(out("LINEAR LOGISTICS LLC")) === "6900" && codeOf(out("LINEAR APP")) === "5000" && codeOf(out("Linear")) === "5000");
check("Temporal Health is not Temporal", codeOf(out("TEMPORAL HEALTH")) === "6900" && codeOf(out("TEMPORAL TECHNOLOGIES")) === "5100");
check("insurance has its own line", codeOf(out("VOUCH INSURANCE")) === "5250");
check("Deel's payroll product is payroll", codeOf(out("DEEL PAYROLL")) === "5200");

console.log("\n— people: the team's names mean something —");
check("paying a founder is compensation", codeOf(out("Priya Raman — Priya Raman - Bill", team)) === "5210");
check("a founder's ACH out is compensation too", codeOf(out("Katarina Novak — Katarina Novak - ACH", team)) === "5210");
check("money from a founder is a loan, not revenue", codeOf(inn("WISE US INC - PRIYAFrom Priya Raman Via WISE", team)) === "2600");
check("…on Wise as well", codeOf(inn("Received money from Katarina Novak with reference ", team)) === "2600");
check("a one-word name never matches", codeOf(out("Sam's Deli", team)) !== "5210");
check("the bank's spelling of a founder still matches (Katarina / Katharina)", codeOf(out("Katarina Novak — Katarina Novak - Bill", { rules: new Map(), people: ["Katharina Novak"] })) === "5210");
check("a short prefix is not a match (Maria / Marina)", codeOf(out("Marina Novak consulting", { rules: new Map(), people: ["Maria Novak"] })) !== "5210");
// Two names that begin alike are two people; a bank cutting one short is one.
const namedLike = (description: string, founder: string) => codeOf(out(description, { rules: new Map(), people: [founder] })) === "5210";
check(
  "names that only begin alike are other people (Patrick / Patricia, Stephen / Stephanie, Alexander / Alexandra, Christopher / Christina)",
  !namedLike("Patrick Novak - ACH", "Patricia Novak") &&
    !namedLike("Stephanie Novak - ACH", "Stephen Novak") &&
    !namedLike("Alexandra Novak - ACH", "Alexander Novak") &&
    !namedLike("Christina Novak - ACH", "Christopher Novak")
);
check("…and a short name is not the start of a longer one (Daniel / Danielle)", !namedLike("Daniel Novak - ACH", "Danielle Novak"));
check("…but the bank cutting a founder's name short is still them (CHRISTOPH)", namedLike("CHRISTOPH NOVAK ACH", "Christopher Novak"));
check("without the team, the same lines are uncategorised", codeOf(out("Priya Raman — Priya Raman - Bill")) === "6900");
check("a person beats the vendor table", codeOf(out("Katarina Novak via Wise", team)) === "5210");

console.log("\n— rules: what the workspace taught wins over everything —");
const taught: Knowledge = {
  rules: new Map([["OUT:bramble llc", "acct_contractors"], ["IN:northwind trade acme aiinc", "acct_revenue"], ["OUT:priya raman bill", "acct_reimb"]]),
  people: team.people,
};
check("a learned outflow rule", codeOf(out("BRAMBLE LLC", taught)) === "acct:acct_contractors");
check("a learned inflow rule matches next month's reference", codeOf(inn("NORTHWIND TRADE S.L.U. - NEWREF99 ACME AIINC", taught)) === "acct:acct_revenue");
check("a rule beats the person match", codeOf(out("Priya Raman — Priya Raman - Bill", taught)) === "acct:acct_reimb");
check("direction is part of the rule", codeOf(inn("BRAMBLE LLC", taught)) === "4990");

check("money sent to the company's own Wise isn't a bank fee (R-M21)", codeOf(out("TRANSFERWISE INC DES:TRANSFER ID:4411")) === "6900", codeOf(out("TRANSFERWISE INC DES:TRANSFER ID:4411")));
check("…while Wise's fee still is", codeOf(out("TRANSFERWISE FEE")) === "5900");

console.log("\n— makeCategorizer: codes become account ids, safely —");
const byCode = new Map([["6900", "u_out"], ["4990", "u_in"], ["5100", "cloud"], ["5900", "fees"], ["4000", "rev"]]);
const c = makeCategorizer(byCode, taught);
check("vendor → account id", c.outflow("Vercel Inc.") === "cloud");
check("feed-declared code wins over inference", c.outflow("Vercel Inc.", "5900") === "fees");
check("…but a learned rule wins over the feed's code (L14)", c.outflow("BRAMBLE LLC", "5900") === "acct_contractors");
check("a code the chart lacks falls back to Uncategorized", c.outflow("Gusto") === "u_out");
check("a learned rule returns its account id directly", c.outflow("BRAMBLE LLC") === "acct_contractors");
check("inflow fallback is Uncategorized Income", c.inflow("Mystery Corp") === "u_in");
check("inflow revenue", c.inflow("STRIPE - TRANSFER") === "rev");
check("each direction's Uncategorized bucket is at hand", c.uncategorized("OUT") === "u_out" && c.uncategorized("IN") === "u_in");

console.log("\n— repaying a founder clears what the company owes them (S6) —");
const owing = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), { ...team, owedToFoundersCents: 50_000 });
check("money to a founder the company owes repays the debt, up to what's owed", owing.outflow("Priya Raman — Priya Raman - ACH", undefined, 30_000) === "due");
check("…and the debt is drawn down: the next repayment that fits still clears it", owing.outflow("Priya Raman — Priya Raman - ACH", undefined, 20_000) === "due");
check("…once it's repaid, money to them is compensation again", owing.outflow("Priya Raman — Priya Raman - ACH", undefined, 10_000) === "comp");
const partly = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), { ...team, owedToFoundersCents: 5_000 });
check("more than is owed is both — a person splits it", partly.outflow("Priya Raman — Priya Raman - ACH", undefined, 9_000) === "u_out");
const lentThenRepaid = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), team);
const lent = lentThenRepaid.inflow("Priya Raman — wire in", undefined, 50_000);
check(
  "a founder's loan earlier in the same sync or rebuild is what a later repayment clears (re-sweep)",
  lent === "due" && lentThenRepaid.outflow("Priya Raman — Priya Raman - ACH", undefined, 50_000) === "due"
);
// A rebuild chunk that rolled back replays its rows: the checkpoint puts the
// count back, so the replayed loan isn't counted twice (re-sweep #2).
const replayed = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), team);
const restore = replayed.checkpoint();
replayed.inflow("Priya Raman — wire in", undefined, 50_000);
restore();
replayed.inflow("Priya Raman — wire in", undefined, 50_000);
check(
  "a rolled-back loan put back by the checkpoint counts once",
  replayed.outflow("Priya Raman — Priya Raman - ACH", undefined, 50_000) === "due" &&
    replayed.outflow("Priya Raman — Priya Raman - ACH", undefined, 50_000) === "comp"
);
// What is owed is 2600's balance, signed. A founder repaid by hand for a loan
// whose row is still to be replayed starts below zero; the loan brings it to
// nothing owed, not to owed a second time.
const repaidAhead = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), { ...team, owedToFoundersCents: -500_000 });
repaidAhead.inflow("Priya Raman — wire in", undefined, 500_000);
check("a loan already repaid by hand leaves nothing owed for a later payment to clear", repaidAhead.outflow("Priya Raman — Priya Raman - ACH", undefined, 300_000) === "comp");
// A loan a rule filed onto 2600 is owed like any other line there.
const ruleLoan = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), {
  ...team,
  rules: new Map([["IN:raman family trust", "due"]]),
  founderAccountIds: new Set(["due"]),
});
check(
  "a loan filed onto 2600 by a rule is there for the repayment booked after it",
  ruleLoan.inflow("RAMAN FAMILY TRUST", undefined, 80_000) === "due" &&
    ruleLoan.outflow("Priya Raman — Priya Raman - ACH", undefined, 80_000) === "due" &&
    ruleLoan.outflow("Priya Raman — Priya Raman - ACH", undefined, 80_000) === "comp"
);
// A rebuild counts what it does not replay from each line's own day on.
{
  const byDay = owedByDay([
    { date: new Date("2026-06-10"), cents: 150_000 },
    { date: new Date("2026-06-10"), cents: 50_000 },
    { date: new Date("2026-09-01"), cents: -200_000 },
  ]);
  check(
    "what is owed outside the replay is counted from its own day",
    byDay(new Date("2026-02-15")) === 0 && byDay(new Date("2026-06-09")) === 0 && byDay(new Date("2026-06-10")) === 200_000 && byDay(new Date("2026-08-31")) === 200_000 && byDay(new Date("2026-09-01")) === 0,
    [new Date("2026-02-15"), new Date("2026-06-10"), new Date("2026-09-01")].map((d) => byDay(d)).join()
  );
  const replay = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), { ...team, owedToFoundersCents: 0 });
  replay.owedOutside(byDay(new Date("2026-02-15")));
  const february = replay.outflow("Priya Raman — Priya Raman - ACH", undefined, 200_000);
  replay.owedOutside(byDay(new Date("2026-07-01")));
  const july = replay.outflow("Priya Raman — Priya Raman - ACH", undefined, 200_000);
  check("a cost a founder paid in June doesn't turn February's pay into a repayment; July's payment repays it", february === "comp" && july === "due", `${february} ${july}`);
  // Set again for a row replayed after a rollback: the whole figure, so it isn't counted twice.
  replay.owedOutside(byDay(new Date("2026-07-01")));
  check("…once: set again, nothing more is owed than was", replay.outflow("Priya Raman — Priya Raman - ACH", undefined, 1_000) === "comp");
}
const owesNothing = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), team);
check("owing nothing, money to a founder is compensation", owesNothing.outflow("Priya Raman — Priya Raman - ACH", undefined, 9_000) === "comp");
// One hand pick onto 2600 or 5210 used to become a rule that beat the owed
// check for every later payment (R-H7).
const founderKey = merchantKey("Priya Raman — Priya Raman - ACH");
const founderChart = new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"], ["5100", "hosting"]]);
const taughtDue = makeCategorizer(founderChart, {
  ...team,
  rules: new Map([[`OUT:${founderKey}`, "due"]]),
  founderAccountIds: new Set(["due"]),
});
check(
  "a founder's rule onto 2600 doesn't repay what was never owed: owing nothing, it's compensation (R-H7)",
  taughtDue.outflow("Priya Raman — Priya Raman - ACH", undefined, 9_000) === "comp"
);
const taughtComp = makeCategorizer(founderChart, {
  ...team,
  rules: new Map([[`OUT:${founderKey}`, "comp"]]),
  founderAccountIds: new Set(["comp"]),
  owedToFoundersCents: 9_000,
});
check(
  "…and one onto 5210 doesn't expense a repayment a second time: owed, it clears 2600",
  taughtComp.outflow("Priya Raman — Priya Raman - ACH", undefined, 9_000) === "due"
);
const taughtOther = makeCategorizer(founderChart, {
  ...team,
  rules: new Map([[`OUT:${founderKey}`, "hosting"]]),
  founderAccountIds: new Set(),
  owedToFoundersCents: 9_000,
});
check(
  "…while a founder's rule onto any other account still wins",
  taughtOther.outflow("Priya Raman — Priya Raman - ACH", undefined, 9_000) === "hosting"
);
const vendorOnDue = makeCategorizer(founderChart, {
  ...team,
  rules: new Map([["OUT:acme lending", "due"]]),
  founderAccountIds: new Set(["due"]),
});
check("…and a rule onto 2600 for someone who isn't a founder still wins", vendorOnDue.outflow("ACME LENDING", undefined, 9_000) === "due");

console.log("\n— what wins: rule, then person, then vendor table, then the bank's hint (R-L56) —");
{
  const chart = new Map([
    ["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"],
    ["5000", "software"], ["5100", "hosting"], ["5600", "meals"],
  ]);
  const plain = makeCategorizer(chart, { ...team, rules: new Map(), founderAccountIds: new Set() });
  check("the vendor table beats the bank's hint", plain.outflow("FIGMA INC", undefined, 1500, "5600") === "software");
  check("the hint beats nothing at all", plain.outflow("ZZQX 00417", undefined, 1500, "5600") === "meals");
  check("…and a fee the bank marked beats the hint", plain.outflow("ZZQX 00417", "5900", 1500, "5600") === "u_out");
  check("a founder's name beats the vendor table and the hint", plain.outflow("Priya Raman — Uber reimbursement", undefined, 1500, "5600") === "comp");
  const taught = makeCategorizer(chart, { ...team, rules: new Map([["OUT:figma inc", "hosting"]]), founderAccountIds: new Set() });
  check("a rule beats the vendor table and the hint", taught.outflow("FIGMA INC", undefined, 1500, "5600") === "hosting");
}

console.log("\n— why a line has its category (S27) —");
const why = (description: string, code: string, accountId: string, k: Knowledge = none, direction: "IN" | "OUT" = "OUT") =>
  reasonText(explain({ description, direction }, k, { code, accountId }));
check("a vendor-table match names the phrase", why("FIGMA INC 1234", "5000", "a5000") === "Vendor table · “figma”", why("FIGMA INC 1234", "5000", "a5000"));
const taughtRule: Knowledge = { rules: new Map([["OUT:acme hosting", "a5100"]]), people: [] };
check("a rule this company taught says so", why("ACME HOSTING", "5100", "a5100", taughtRule) === "Your rule · “acme hosting”", why("ACME HOSTING", "5100", "a5100", taughtRule));
check("a founder's name says whose", why("Priya Raman — ACH", "5210", "a5210", team).startsWith("A founder's name · priya raman"));
check("a fee the bank marked (no words to go on)", why("XQZ 00417", "5900", "a5900") === "Marked by the bank", why("XQZ 00417", "5900", "a5900"));
check("a card payment", why("BREX INC DES:PAYMENT", "2000", "a2000") === "A payment onto the card");
check("…and Ramp's own payment row, DR 2010 (R-L55)", why("Ramp payment", "2010", "a2010") === "A payment onto the card");
check("anything else was picked by hand", why("ACME HOSTING", "5800", "a5800") === "Picked by hand");
check("a refund is explained the way its purchase was", why("FIGMA INC", "5000", "a5000", none, "IN") === "Vendor table · “figma”");
const mercuryRow = (code: string) => ({
  source: "MERCURY_CHECKING",
  amountCents: -4500,
  description: "ZZQX 00417",
  transferPairId: null,
  journalEntry: {
    lines: [
      { id: "bank", debitCents: 0, creditCents: 4500, account: { id: "a1070", code: "1070", type: "ASSET", isCash: true } },
      { id: "cat", debitCents: 4500, creditCents: 0, account: { id: `a${code}`, code, type: "EXPENSE", isCash: false } },
    ],
  },
});
check("a Mercury row its own category filed says so, not \"by hand\" (R-L47)", whyCategorized(mercuryRow("5600"), none, "5600") === "Mercury's category", String(whyCategorized(mercuryRow("5600"), none, "5600")));
check("…and one a person moved off it was picked by hand", whyCategorized(mercuryRow("5800"), none, "5600") === "Picked by hand");

let threw = false;
try { makeCategorizer(new Map([["6900", "x"]]), none).inflow("anything"); } catch { threw = true; }
check("a chart without 4990 fails loudly, not silently", threw);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
