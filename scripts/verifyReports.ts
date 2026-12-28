// The reports beyond the statements themselves: the P&L beside earlier
// periods, the tax report, budgets, the PDFs a bank is sent, and the 1099 list.
//
//   pnpm run verify:reports
//
// The date arithmetic, the PDF writer and the 1099 rules are pure and run in
// CI's `check`. The figures need a local database (CI's db-check has one).
// Workspaces are deleted afterwards.
import { local } from "./kit";
import { inflateSync } from "node:zlib";
import { drawTable, fitText, PAGE, Pdf, textWidth, winAnsi, wrapText, type TableRow } from "@/lib/pdf";
import { changeRatio, comparedAs, comparisonsFor } from "@/lib/compare";
import { fiscalYearChoice, fiscalYearDays } from "@/lib/fiscalYear";
import {
  form1099Notes,
  form1099Threshold,
  formatTin,
  irsAddress,
  irsBusiness,
  irsBusinessLines,
  irsCity,
  irsPerson,
  maskedTin,
  necFileNote,
  partyProblems,
  tinProblem,
  type PartyFields,
  type TinType,
} from "@/lib/form1099Fields";
import { budgetBasis, budgetMonth } from "@/lib/budget";
import { monthKey, resolvePeriod, toInputDate } from "@/lib/period";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++;
  else fail++;
  const said = typeof detail === "string" ? detail : JSON.stringify(detail);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !said ? "" : `\n       ${said}`}`);
}

const on = (s: string) => new Date(`${s}T00:00:00`);

function comparisons() {
  console.log("\n— what a period is compared with —");
  const now = new Date(2026, 11, 19, 15);
  const spans = (preset: string | undefined, fiscal = 1, from?: string, to?: string, at = now) =>
    comparisonsFor(resolvePeriod(from, to, preset, "ytd", at, fiscal)).map((c) => `${c.id} ${toInputDate(c.span.from)}..${toInputDate(c.span.to)}`).join(" | ");
  const is = (name: string, got: string, want: string) => check(name, got === want, got);
  is("a month to date: the same days last month, and last year", spans("month"), "previous 2026-11-01..2026-11-19 | last-year 2025-12-01..2025-12-19");
  is("last month: the whole month before, whatever its length", spans("lastMonth"), "previous 2026-10-01..2026-10-31 | last-year 2025-11-01..2025-11-30");
  is("a quarter to date: the same days into the quarter before", spans("qtd"), "previous 2026-07-01..2026-09-19 | last-year 2025-10-01..2025-12-19");
  is("…also in the quarter's first month, when it is the same days as the month", spans("qtd", 1, undefined, undefined, new Date(2026, 9, 5)), "previous 2026-07-01..2026-07-05 | last-year 2025-10-01..2025-10-05");
  is("a fiscal quarter that began in November steps back to August", spans("qtd", 11), "previous 2026-08-01..2026-09-19 | last-year 2025-11-01..2025-12-19");
  is("a year to date has one thing to compare with: last year's same days", spans("ytd"), "last-year 2025-01-01..2025-12-19");
  is("…the fiscal year's, for a July company", spans("ytd", 7), "last-year 2025-07-01..2025-12-19");
  is("a custom span of whole months steps back by as many", spans(undefined, 1, "2026-02-01", "2026-04-30"), "previous 2025-11-01..2026-01-31 | last-year 2025-02-01..2025-04-30");
  is("any other, by its own days", spans(undefined, 1, "2026-03-10", "2026-03-16"), "previous 2026-03-03..2026-03-09 | last-year 2025-03-10..2025-03-16");
  is("February 29 last year is February 28", spans(undefined, 1, "2024-02-29", "2024-03-06"), "previous 2024-02-22..2024-02-28 | last-year 2023-02-28..2023-03-06");
  is("a whole February in a leap year is compared with a whole one", spans(undefined, 1, "2025-02-01", "2025-02-28"), "previous 2025-01-01..2025-01-31 | last-year 2024-02-01..2024-02-29");
  is("a week ending February 28 is still seven days in a leap year", spans(undefined, 1, "2025-02-22", "2025-02-28"), "previous 2025-02-15..2025-02-21 | last-year 2024-02-22..2024-02-28");
  is("March 30 to date stays inside February", spans("month", 1, undefined, undefined, new Date(2026, 2, 30)), "previous 2026-02-01..2026-02-28 | last-year 2025-03-01..2025-03-30");
  is("all time is compared with nothing", spans("all"), "");
  // A download carries dates; on October 5 they are the month's and the quarter's both.
  const dates = resolvePeriod("2026-10-01", "2026-10-05", undefined, "ytd", new Date(2026, 9, 5));
  check("a link's dates keep the preset they came from, and nothing else is taken for one", dates.presetId === "month" && comparedAs(dates, "qtd").presetId === "qtd" && comparedAs(dates, "nonsense").presetId === "month" && comparedAs(dates, undefined).presetId === "month");
  check("a change is a share of what was, and says nothing from zero or from a loss", changeRatio(150, 100) === 0.5 && changeRatio(50, 100) === -0.5 && changeRatio(100, 0) === null && changeRatio(100, -50) === null);
}

function years() {
  console.log("\n— the years a report can be opened for —");
  const now = new Date(2026, 11, 19);
  const c = (asked: string | undefined, first: string | null, start = 1) => fiscalYearChoice(asked, now, first ? on(first) : null, start);
  check("the last full year unless another the books cover is asked for", c(undefined, "2023-05-01").year === 2025 && c("2024", "2023-05-01").year === 2024 && c("2021", "2023-05-01").year === 2025 && c("2025.5", "2023-05-01").year === 2025);
  check("this year for a company that began in it, and six years at most", c(undefined, "2026-05-01").year === 2026 && c(undefined, "2010-01-01").years.join() === "2026,2025,2024,2023,2022,2021");
  check("a July company is already in fiscal 2027", c(undefined, "2025-08-01", 7).current === 2027 && c(undefined, "2025-08-01", 7).year === 2026);
}

function months() {
  console.log("\n— the month a budget is shown for —");
  const now = new Date(2026, 11, 19);
  const m = (asked: string | undefined, first: string | null = null) => budgetMonth(asked, now, 1, first ? on(first) : null);
  check("the current month, unless one in reach is asked for", monthKey(m(undefined).month) === "2026-12" && monthKey(m("2026-03").month) === "2026-03" && monthKey(m("2026-13").month) === "2026-12" && monthKey(m("2031-01").month) === "2026-12");
  const basis = (first: string, at: Date, year = 2026) => {
    const b = budgetBasis(fiscalYearDays(year), on(first), at);
    return b ? `${toInputDate(b.from)}..${toInputDate(b.to)} ${b.months}` : "none";
  };
  check("books from February 1, seen in June: February through May is four months", basis("2026-02-01", new Date(2026, 5, 10)) === "2026-02-01..2026-05-31 4", basis("2026-02-01", new Date(2026, 5, 10)));
  check("a first month begun late is left out, and one whole month is enough", basis("2026-10-20", now) === "2026-11-01..2026-11-30 1" && basis("2026-12-01", now) === "none" && basis("2020-01-01", now, 2025) === "2025-01-01..2025-12-31 12", basis("2026-10-20", now));
  check("it stops at the end of next year, and at the books' first month", m("2027-12").next === null && m("2025-01").previous === null && monthKey(m("2025-01", "2022-06-03").previous!) === "2024-12" && m("2022-06", "2022-06-03").previous === null);
}

/** The text drawn on each page of a PDF, in order, and whether its cross-reference table points where it says. */
function readPdf(bytes: Buffer): { pages: Array<Array<{ x: number; y: number; size: number; text: string }>>; offsetsHold: boolean } {
  const raw = bytes.toString("latin1");
  const table = raw.slice(Number(raw.match(/startxref\n(\d+)/)![1]));
  const offsets = [...table.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  const offsetsHold = table.startsWith("xref\n") && offsets.length > 0 && offsets.every((o, i) => raw.startsWith(`${i + 1} 0 obj\n`, o));
  const pages = [...raw.matchAll(/\/Length (\d+) \/Filter \/FlateDecode >>\nstream\n/g)].map((m) => {
    const at = m.index! + m[0].length;
    const ops = inflateSync(bytes.subarray(at, at + Number(m[1]))).toString("latin1");
    return [...ops.matchAll(/ ([\d.]+) Tf ([\d.-]+) ([\d.-]+) Td \(((?:\\.|[^\\)])*)\) Tj/g)].map((t) => ({
      size: Number(t[1]),
      x: Number(t[2]),
      y: PAGE.height - Number(t[3]),
      text: new TextDecoder("windows-1252").decode(Buffer.from(t[4].replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\(.)/g, "$1"), "latin1")),
    }));
  });
  return { pages, offsetsHold };
}

function pdfs() {
  console.log("\n— the PDF writer —");
  const drawn = (s: string) => new TextDecoder("windows-1252").decode(Buffer.from(winAnsi(s)));
  check("Western European text is exact, with its quotes and dashes", drawn("Café “Zoë” – 100 € Ångström’s") === "Café “Zoë” – 100 € Ångström’s", drawn("Café “Zoë” – 100 € Ångström’s"));
  check("a letter it can't draw loses its accent, then its identity, never the line", drawn("Łódź Şişli → −5") === "Lódz Sisli -> -5" && drawn("東京 Café") === "?? Café" && drawn("a\u200eb\tc") === "ab c", [drawn("Łódź Şişli → −5"), drawn("東京 Café")]);
  check("an accent no single letter carries is dropped, not drawn as a question mark", drawn("Adébáyọ̀ Ṣẹ́gun") === "Adébáyo Segun", drawn("Adébáyọ̀ Ṣẹ́gun"));
  // Adobe's own figures: "Hello" is 722+556+222+222+556 thousandths.
  check("widths are Helvetica's", textWidth("Hello", 10) === 22.78 && textWidth("Hello", 10, "bold") === 24.45, [textWidth("Hello", 10), textWidth("Hello", 10, "bold")]);
  const long = "W".repeat(5_000);
  check("text is cut to fit, or wrapped, and never past its width", fitText("Rent", 100, 10) === "Rent" && textWidth(fitText(long, 100, 10), 100 / 10) <= 100 && wrapText(`one two ${long} three`, 100, 10).every((l) => textWidth(l, 10) <= 100));

  const pdf = new Pdf({ title: "Bücher 東京", created: new Date(Date.UTC(2026, 11, 19, 12)) });
  let tops = 0;
  const newPage = () => {
    pdf.addPage();
    tops++;
    pdf.text(50, 50, "HEADING");
    return 70;
  };
  const rows: TableRow[] = [];
  for (let s = 0; s < 12; s++) {
    rows.push({ kind: "section", cells: [`Section ${s}`] });
    for (let i = 0; i < 17; i++) rows.push({ cells: [`Row ${s}.${i}${i % 5 === 0 ? ` ${"with a long name that wraps ".repeat(4)}` : ""} (a\\b)`, "$1,234.56"] });
    rows.push({ kind: "total", cells: [`Total ${s}`, "$99,999,999,999.99"] });
  }
  drawTable(pdf, { x: 50, y: newPage(), bottom: 700, columns: [{ width: 300 }, { width: 70, align: "right" }], rows, newPage });
  const bytes = pdf.finish();
  const read = readPdf(bytes);
  const text = read.pages.flat().map((t) => t.text);
  check("a file a reader can open: header, objects where the table says, an end", bytes.subarray(0, 8).toString() === "%PDF-1.7" && read.offsetsHold && bytes.toString("latin1").trimEnd().endsWith("%%EOF"));
  check("its title keeps every script", bytes.toString("latin1").includes(`<FEFF${[..."Bücher 東京"].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("").toUpperCase()}>`));
  check("a long table goes on over pages, each with the heading, and loses no row", tops > 3 && read.pages.length === tops && read.pages.every((p) => p[0].text === "HEADING") && text.filter((t) => /^Row \d/.test(t)).length === 12 * 17 && text.filter((t) => /^Total/.test(t)).length === 12, { tops, rows: text.filter((t) => /^Row \d/.test(t)).length });
  check("nothing is drawn below the bottom of the page", read.pages.flat().every((t) => t.y <= 700 && t.y > 0));
  check("a section's heading is never the last thing on a page, nor a total the first", read.pages.every((p) => !/^Section/.test(p.at(-1)!.text) && !/^Total/.test(p[1].text)), read.pages.map((p) => [p[1].text, p.at(-1)!.text]));
  // Every length of list before a one-row section and its totals: wherever the page ends, they go over together.
  const stranded: number[] = [];
  for (let n = 20; n < 60; n++) {
    const doc = new Pdf({ title: "t" });
    const start = () => (doc.addPage(), 70);
    const list: TableRow[] = [...Array.from({ length: n }, (_, i): TableRow => ({ cells: [`Row ${i}`, "1"] })), { kind: "section", cells: ["Expenses"] }, { cells: ["Rent", "1"] }, { kind: "total", cells: ["Total expenses", "1"] }, { kind: "grand", cells: ["Net income", "1"] }];
    drawTable(doc, { x: 50, y: start(), bottom: 700, columns: [{ width: 300 }, { width: 70 }], rows: list, newPage: start });
    const holds = readPdf(doc.finish()).pages.filter((p) => p.some((t) => ["Expenses", "Rent", "Total expenses", "Net income"].includes(t.text)));
    if (holds.length !== 1) stranded.push(n);
  }
  check("a section of one row stays whole, from its heading to the last total", stranded.length === 0, stranded);
  const big = read.pages.flat().filter((t) => t.text === "$99,999,999,999.99");
  check("a figure too wide for its column is drawn smaller, whole", big.length === 12 && big.every((t) => t.size < 9 && t.x >= 350), big[0]);
}

const PERSON: PartyFields = { nameType: "I", businessName: "", firstName: "Jane", middleName: "", lastName: "Doe", tinType: "SSN", tin: "123-45-6789", address1: "12 Main St., Apt. #4", address2: "", city: "St. Louis", state: "MO", zip: "63101", phone: "" };
const COMPANY: PartyFields = { ...PERSON, nameType: "B", businessName: "Verify & Sons, Inc.", firstName: "", lastName: "", tinType: "EIN", tin: "12-3456789", address1: "1 Elm Ave", city: "Boston", state: "MA", zip: "02139-1234", phone: "(617) 555-0100" };

function form1099() {
  console.log("\n— 1099-NEC rules —");
  const at = (y: number) => form1099Threshold(y);
  check("the threshold is $600 through 2025, $2,000 in 2026, and unsettled after", at(2024).cents === 60_000 && at(2025).cents === 60_000 && at(2026).cents === 200_000 && at(2026).settled && at(2027).cents === 200_000 && !at(2027).settled);
  check("…and the page says so for 2027 only", /adjusts the \$2,000/.test(form1099Notes(2027, (c) => `$${c / 100}`)[0]) && !/adjusts/.test(form1099Notes(2026, String).join()));
  check("only 2025's columns are said to be the IRS's for that year", !/only ones we have checked/.test(necFileNote(2025)) && /only ones we have checked.*probably differ/.test(necFileNote(2026)) && [2024, 2025, 2026].every((y) => /takes only the template you download/.test(necFileNote(y))));
  const tins: Array<[TinType, string, boolean]> = [
    ["SSN", "123-45-6789", true], ["SSN", "123456789", true], ["SSN", "12345678", false], ["SSN", "000-12-3456", false], ["SSN", "666-12-3456", false], ["SSN", "912-70-1234", false], ["SSN", "123-00-6789", false], ["SSN", "123-45-0000", false], ["SSN", "123-45-678x9", false],
    ["EIN", "12-3456789", true], ["EIN", "00-3456789", false], ["ITIN", "912-70-1234", true], ["ITIN", "912-93-1234", false], ["ITIN", "123-45-6789", false], ["ATIN", "912-93-1234", true],
  ];
  const off = tins.filter(([t, raw, ok]) => (tinProblem(t, raw) === null) !== ok);
  check("a number that can't be one is refused, and one that can isn't", off.length === 0, off);
  check("a number is written the IRS's way, and shown by its last four", formatTin("SSN", "123456789") === "123-45-6789" && formatTin("EIN", "123456789") === "12-3456789" && maskedTin("EIN", "6789") === "••-•••6789" && maskedTin("SSN", "6789") === "•••-••-6789");
  check("names and addresses come out in the IRS's characters", irsBusiness("Café & Co., Inc.") === "Cafe & Co Inc" && irsPerson("Seán O’Brien-Roe") === "Sean OBrien-Roe" && irsAddress("12 Main St., Apt. #4") === "12 Main St Apt 4" && irsCity("Winston-Salem") === "Winston Salem" && irsBusiness("-=Acme") === "Acme", [irsBusiness("Café & Co., Inc."), irsPerson("Seán O’Brien-Roe"), irsBusiness("-=Acme")]);
  const long = irsBusinessLines("The Very Long Name of a Perfectly Ordinary Consulting Partnership LLC");
  check("a long business name goes over two lines of 40, broken at a word", long?.join("|") === "The Very Long Name of a Perfectly|Ordinary Consulting Partnership LLC" && irsBusinessLines("x".repeat(41)) === null, long);
  const wrong = (p: Partial<PartyFields>) => Object.keys(partyProblems({ ...PERSON, ...p })).join();
  check("a good W-9 has nothing wrong with it, and an empty one only things missing", wrong({}) === "" && Object.keys(partyProblems(COMPANY)).length === 0 && wrong({ firstName: "", lastName: "", tin: "", address1: "", city: "", state: "", zip: "" }) === "");
  check("what the IRS would refuse is said at the field", wrong({ lastName: "東京" }) === "lastName" && wrong({ firstName: "Jane2" }) === "firstName" && wrong({ lastName: "x".repeat(21) }) === "lastName" && wrong({ zip: "6310" }) === "zip" && wrong({ state: "ZZ" }) === "state" && wrong({ address1: "y".repeat(36) }) === "address1" && wrong({ tinType: null }) === "tinType" && wrong({ nameType: "B", businessName: "z".repeat(41) }) === "businessName");
}

const SLUG = "zz-reports-verify";
const OWNER = "zz-reports-verify@example.invalid";

async function runwayDates() {
  console.log("\n— runway: the day the cash runs out —");
  const { runwayFor, formatRunway, RUNWAY_CAP_MONTHS } = await import("@/lib/runway");
  const { formatDate, formatMonthLong } = await import("@/lib/period");
  const now = new Date(2026, 11, 19);
  // $100,000 at a cent a month: ten million months, further than a Date goes.
  const cent = runwayFor(10_000_000, 1, now);
  check("a burn of one cent a month has no out-of-cash date, and reads 120+", cent.kind === "months" && cent.outDate === null && formatRunway(cent) === "120+ mo", cent);
  const edge = runwayFor(RUNWAY_CAP_MONTHS * 100_000, 100_000, now);
  const past = runwayFor(RUNWAY_CAP_MONTHS * 100_000 + 1_000, 100_000, now);
  check("the longest runway shown still has its date, and one past it has none", edge.kind === "months" && edge.outDate !== null && formatRunway(edge) === "120.0 mo" && past.kind === "months" && past.outDate === null, [edge, past]);
  // What the pages do with a date: neither formatter is ever handed one a Date can't hold.
  const drawn = [cent, edge, past, runwayFor(10_000_000, 2_000_000, now)].map((r) => (r.kind === "months" && r.outDate ? `${formatDate(r.outDate)} / ${formatMonthLong(r.outDate)}` : "none"));
  check("every date there is can be written out", drawn.filter((d) => d !== "none").length === 2 && drawn.every((d) => !/Invalid|NaN/.test(d)), drawn);
  // The Overview's own words for it, rendered as the page renders them. The
  // components are compiled with the classic JSX transform here, which looks
  // for a global React.
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  Object.assign(globalThis, { React });
  const { default: CashHero } = await import("@/components/overview/CashHero");
  const hero = (runway: ReturnType<typeof runwayFor>) =>
    renderToStaticMarkup(
      React.createElement(CashHero, { cash: 10_000_000, banks: [], fxNote: null, currentLiabilities: 0, series: [{ month: new Date(Date.UTC(2026, 11, 1)), cashCents: 10_000_000 }], runway, netRunway: runway, burn: 1, netBurn: 1, burnLabel: "Nov 2026", cardOwed: 0, average: null })
    );
  let overview = "";
  try {
    overview = hero(cent);
  } catch (e) {
    overview = `threw: ${e instanceof Error ? e.message : String(e)}`;
  }
  check("the Overview draws a one-cent burn, and says how long in words", /120\+/.test(overview) && /Cash lasts more than ten years/.test(overview) && !/threw/.test(overview), overview.slice(0, 200));
  check("…and still names the month for a runway it can date", /Cash lasts until/.test(hero(edge)));
}

async function downloads() {
  console.log("\n— downloads: the links a page renders, and who may have one running —");
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  Object.assign(globalThis, { React });
  const { default: Downloads } = await import("@/app/(app)/reports/pnl/Downloads");
  const { basisOf } = await import("@/lib/accrual");
  const links = (view: "total" | "month" | "class", basis: "cash" | "accrual") =>
    [...renderToStaticMarkup(React.createElement(Downloads, { view, basis, workspaceId: "ws_x", from: on("2026-01-01"), to: on("2026-12-31"), presetId: null })).matchAll(/href="([^"]+)"/g)].map((m) => new URL(m[1].replace(/&amp;/g, "&"), "http://localhost"));
  const accrual = links("total", "accrual");
  // The route reads the basis off the link with basisOf, and anything else is cash.
  check("the accrual P&L's CSV and its PDF both ask for accrual", accrual.length === 2 && accrual[1].pathname === "/api/export/statements" && accrual[1].searchParams.get("statement") === "pnl" && accrual.every((u) => basisOf(u.searchParams.get("basis")) === "accrual"), accrual.map(String));
  check("…and the cash one's ask for cash, each for the company the page showed", links("total", "cash").every((u) => basisOf(u.searchParams.get("basis")) === "cash" && u.searchParams.get("ws") === "ws_x"));
  check("only the totals have a PDF, and an accrual P&L by class has no file at all", links("month", "accrual").length === 1 && links("class", "accrual").length === 0 && links("class", "cash").length === 1);

  const { claimExport, exportStream } = await import("@/lib/exports");
  const mine = claimExport({ workspaceId: "verify-reports-a", userId: "verify-user-1" });
  const mineToo = claimExport({ workspaceId: "verify-reports-b", userId: "verify-user-1" });
  const theirs = claimExport({ workspaceId: "verify-reports-b", userId: "verify-user-2" });
  check("one person has one export running, whichever company it is of", mine.ok && !mineToo.ok && /You have an export running/.test(mineToo.ok ? "" : mineToo.error) && theirs.ok, [mine, mineToo, theirs]);
  if (mine.ok) mine.release();
  const again = claimExport({ workspaceId: "verify-reports-c", userId: "verify-user-1" });
  check("…until it is given back", again.ok);
  for (const slot of [theirs, again]) if (slot.ok) slot.release();

  // A reader that stops reading while the export holds its slot is dropped, and the slot comes back.
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const feed = (rationed: boolean) => {
    const state = { stopped: 0, asked: 0 };
    const stream = exportStream(
      { next: async () => (state.asked++ < 3 ? [new Uint8Array(150)] : null), stop: async () => void state.stopped++, rationed: () => rationed },
      30,
      64
    );
    return { state, reader: stream.getReader() };
  };
  const slow = feed(true);
  const first = await slow.reader.read();
  await wait(120);
  const after = await slow.reader.read().then(() => "read on", (e: Error) => e.message);
  check("a download nobody is reading is ended, and its source told once", first.value?.length === 64 && /stopped being read/.test(after) && slow.state.stopped === 1, [after, slow.state]);
  const steady = feed(true);
  let bytes = 0;
  for (let r = await steady.reader.read(); !r.done; r = await steady.reader.read()) bytes += r.value.length;
  check("one that is read comes whole, in pieces, and is never stopped", bytes === 450 && steady.state.stopped === 0, [bytes, steady.state]);
  const free = feed(false);
  await free.reader.read();
  await wait(120);
  const later = await free.reader.read().then((r) => r.value?.length, (e: Error) => e.message);
  check("once the slot is given back, a slow reader is left alone", later === 64 && free.state.stopped === 0, later);
  await free.reader.cancel();
  check("…and a reader that leaves ends the source", free.state.stopped === 1);
}

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:reports");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const { createJournalEntry } = await import("@/lib/journal");
  const { profitAndLoss } = await import("@/lib/reports");
  const { profitAndLossCompared } = await import("@/lib/compare");
  const { exportReport } = await import("@/lib/exports");
  const { endOfDay } = await import("@/lib/period");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Reports", ownerEmail: OWNER, profile: { entityType: "SOLE_PROP", industry: "SERVICES" } });
    const db = workspaceDb(ws.id);
    const bank = await db.account.create({ data: { code: "1100", name: "Chase", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const idOf = async (code: string) => (await db.account.findFirstOrThrow({ where: { code } })).id;
    const spend = async (date: string, code: string, cents: number, memo = "bill") =>
      createJournalEntry({ date: on(date), memo, lines: [{ accountId: await idOf(code), debitCents: cents }, { accountId: bank.id, creditCents: cents }] }, db);
    const earn = async (date: string, code: string, cents: number) =>
      createJournalEntry({ date: on(date), memo: "sale", lines: [{ accountId: bank.id, debitCents: cents }, { accountId: await idOf(code), creditCents: cents }] }, db);

    console.log("\n— database: the P&L compared —");
    await earn("2025-03-05", "4000", 80_000);
    await earn("2026-02-10", "4000", 50_000);
    await earn("2026-03-10", "4000", 100_000);
    await spend("2026-02-11", "5400", 4_000);
    await spend("2026-03-11", "5700", 30_000);
    const march = { from: on("2026-03-01"), to: endOfDay(on("2026-03-31")), presetId: "custom" as const };
    const c = await profitAndLossCompared(db, march);
    const plain = await profitAndLoss(db, march.from, march.to);
    const rowOf = (code: string) => [...c.income, ...c.expense].find((r) => r.code === code);
    check("each column is that period's own P&L", c.netIncome.amountCents === plain.netIncome && c.netIncome.amountCents === 70_000 && c.netIncome.was.join() === "46000,80000" && c.totalIncome.was.join() === "50000,80000", c);
    check("an account only an earlier period used is still a row", rowOf("5400")?.amountCents === 0 && rowOf("5400")?.was.join() === "4000,0" && rowOf("5700")?.was.join() === "0,0", c.expense);
    const compared = await exportReport(db, SLUG, "pnl-compared", march);
    const csvLine = (csv: string, has: string) => csv.split("\r\n").find((l) => l.includes(has)) ?? "";
    check(
      "the CSV has the same columns, each with its dates, and no percentage from zero",
      /2026-03-01 to 2026-03-31,Previous period \(2026-02-01 to 2026-02-28\),Change,Change %,Last year \(2025-03-01 to 2025-03-31\)/.test(compared.csv) &&
        csvLine(compared.csv, "Total income") === "Income,,Total income,1000.00,500.00,500.00,100.0,800.00,200.00,25.0" &&
        csvLine(compared.csv, ",5700,") .endsWith("300.00,0.00,300.00,,0.00,300.00,"),
      compared.csv
    );
    console.log("\n— database: the Overview's month —");
    const { overviewFigures } = await import("@/lib/overview");
    await earn("2026-03-12", "4100", 2_500); // cashback: money in, not sales
    await createJournalEntry({ date: on("2026-03-13"), memo: "owner puts money in", lines: [{ accountId: bank.id, debitCents: 900_000 }, { accountId: await idOf("3000"), creditCents: 900_000 }] }, db);
    const onDay = new Date(2026, 2, 20, 12);
    const month = await overviewFigures(db, onDay);
    const monthPnl = await profitAndLoss(db, on("2026-03-01"), endOfDay(onDay));
    check(
      "money in, money out and profit are the month's P&L: other income counts, an owner's money doesn't",
      month.monthUncategorized.in === 0 && month.monthIncomeTotal === 102_500 && month.monthExpenseTotal === 30_000 && month.monthIncomeTotal - month.monthExpenseTotal === monthPnl.netIncome,
      { in: month.monthIncomeTotal, out: month.monthExpenseTotal, pnl: monthPnl.netIncome }
    );
    const loan = await createJournalEntry({ date: on("2026-03-14"), memo: "a loan nobody has filed yet", lines: [{ accountId: bank.id, debitCents: 5_000_000 }, { accountId: await idOf("4990"), creditCents: 5_000_000 }] }, db);
    const unfiled = await overviewFigures(db, onDay);
    check("a deposit nobody has categorized is counted, and said to be", unfiled.monthIncomeTotal === 5_102_500 && unfiled.monthUncategorized.in === 5_000_000, unfiled.monthUncategorized);
    await db.journalEntry.delete({ where: { id: loan.id } });
    console.log("\n— database: the tax report —");
    const { taxReport, taxReportNotes } = await import("@/lib/taxReport");
    const year = { from: on("2026-01-01"), to: endOfDay(on("2026-12-31")) };
    await spend("2026-04-02", "5600", 10_001); // meals: an odd cent, so half has to round
    await spend("2026-04-03", "6900", 7_500); // uncategorized: no tax line
    await spend("2026-04-04", "5900", 1_500); // bank fees: "other", one line with…
    await spend("2026-04-05", "5000", 2_500); // …software
    const ownPay = await db.account.create({ data: { code: "5215", name: "Own pay", type: "EXPENSE", normalBalance: "DEBIT", taxLine: "owner_pay" } });
    await createJournalEntry({ date: on("2026-04-06"), memo: "pay", lines: [{ accountId: ownPay.id, debitCents: 20_000 }, { accountId: bank.id, creditCents: 20_000 }] }, db);
    const t = await taxReport(db, year.from, year.to);
    const lineOf = (l: string) => t.lines.find((x) => x.line === l);
    check("a sole proprietor's year is on Schedule C, down the form", t.form?.id === "SCHEDULE_C" && t.lines.map((l) => l.line).join() === "line 1,line 6,line 8,line 18,line 24b,line 27b", t.lines.map((l) => l.line));
    check("accounts that share a line are added up on it", lineOf("line 27b")?.amountCents === 4_000 && lineOf("line 27b")?.categories[0].accounts.map((a) => a.code).join() === "5000,5900", lineOf("line 27b"));
    check("the owner's own pay is on no line of Schedule C, and says so", t.offForm.length === 1 && t.offForm[0].category === "owner_pay" && t.offForm[0].amountCents === 20_000, t.offForm);
    check("an account with no tax line is flagged, not dropped", t.unassigned.map((a) => a.code).join() === "6900", t.unassigned);
    const signed = (rows: Array<{ kind: string; amountCents: number }>) => rows.reduce((s, r) => s + (r.kind === "INCOME" ? r.amountCents : -r.amountCents), 0);
    const yearPnl = await profitAndLoss(db, year.from, year.to);
    check("everything on the P&L is on the report once", t.netIncome === yearPnl.netIncome && signed([...t.lines, ...t.offForm, ...t.unassigned]) === yearPnl.netIncome, { t: t.netIncome, p: yearPnl.netIncome });
    const notes = taxReportNotes(t, (c) => (c / 100).toFixed(2)).join("\n");
    check("meals stay whole, with half of them only mentioned", lineOf("line 24b")?.amountCents === 10_001 && /Meals are 100\.01 here.*50\.01.*has not been applied/.test(notes), notes);
    await earn("2026-04-07", "4900", 300); // where the feeds book interest
    const withInterest = await taxReport(db, year.from, year.to);
    check("interest the feeds put in Other Income is said to belong elsewhere", !taxReportNotes(t, String).some((n) => /4900/.test(n)) && taxReportNotes(withInterest, String).some((n) => /4900.*Schedule B/.test(n)));
    await db.journalEntry.deleteMany({ where: { date: on("2026-04-07") } });
    const { saveHomeOffice, homeOfficeDeduction } = await import("@/lib/homeOffice");
    const { NO_COSTS } = await import("@/lib/homeOfficeMath");
    const { saveTrip, bookMileage, undoBooking, mileageDeduction } = await import("@/lib/mileage");
    const office = await saveHomeOffice(db, { year: 2026, person: "", method: "SIMPLIFIED", officeSqft: 100, homeSqft: null, startedOn: null, endedOn: null, costs: NO_COSTS, itemizes: false, carriedInCents: 0, incomeCents: null });
    const trip = await saveTrip(db, { date: on("2026-03-03"), purpose: "Site visit", fromPlace: "Workshop", toPlace: "12 Example St", milesTenths: 100 }, undefined, new Date("2026-12-20T18:00:00Z"));
    const worked = await taxReport(db, year.from, year.to);
    const deduction = (await homeOfficeDeduction(db, 2026)).deductionCents;
    check("home office and mileage nobody booked are set beside Schedule C's lines, in no total", office.ok && trip.ok && deduction > 0 && worked.notBooked.map((n) => `${n.line}:${n.amountCents}`).join() === `line 9:725,line 30:${deduction}` && worked.netIncome === t.netIncome && worked.lines.length === t.lines.length, [office, trip, worked.notBooked]);
    check("…in the CSV too", (await exportReport(db, SLUG, "tax", year)).csv.includes("Schedule C,line 9,Mileage not booked yet,Not in the books,,,7.25,"));
    const booking = await bookMileage(db, 2026);
    const onceBooked = await taxReport(db, year.from, year.to);
    check("…and mileage, once booked, is on its line and counted once", booking.ok && onceBooked.notBooked.every((n) => n.what !== "mileage") && onceBooked.lines.find((l) => l.line === "line 9")?.amountCents === 725 && onceBooked.netIncome === t.netIncome - 725, onceBooked.lines);
    check("half a year takes neither: both go by the calendar year", (await taxReport(db, on("2026-07-01"), endOfDay(on("2027-06-30")))).notBooked.length === 0);
    await undoBooking(db, (await mileageDeduction(db, 2026)).bookings[0].id);
    await db.workspaceSettings.updateMany({ data: { entityType: "S_CORP" } });
    const onCorp = await taxReport(db, year.from, year.to);
    check("a corporation has no such line: it is told to book the mileage", onCorp.notBooked.length === 0 && taxReportNotes(onCorp, (c) => (c / 100).toFixed(2)).some((n) => /7\.25 of mileage isn't booked/.test(n)), taxReportNotes(onCorp, String));
    await db.workspaceSettings.updateMany({ data: { entityType: "SOLE_PROP" } });
    await db.mileageTrip.deleteMany({});
    await db.homeOffice.deleteMany({});
    const taxCsv = await exportReport(db, SLUG, "tax", year);
    check("the CSV has the line, the account, and the flagged account", taxCsv.csv.includes("Schedule C,line 8,Advertising,Expense,5700,") && taxCsv.csv.includes("No tax line set,,Expense,6900,") && taxCsv.csv.includes("Net income"), taxCsv.csv);
    const older = await taxReport(db, on("2025-01-01"), endOfDay(on("2025-12-31")));
    check("a year whose form isn't the one the lines were read from says to check", taxReportNotes(older, String).some((n) => /2026 Schedule C.*2025 form/.test(n)) && !taxReportNotes(t, String).some((n) => /Check them against it/.test(n)));
    await db.workspaceSettings.updateMany({ data: { entityType: "C_CORP" } });
    const corp = await taxReport(db, year.from, year.to);
    check("the same books as a C corporation go on Form 1120, owner's pay included", corp.form?.id === "FORM_1120" && corp.offForm.length === 0 && corp.lines.find((l) => l.line === "line 12")?.amountCents === 20_000, corp.lines);
    await db.workspaceSettings.updateMany({ data: { entityType: "NONPROFIT" } });
    const charity = await taxReport(db, year.from, year.to);
    check("a nonprofit has no form: grouped by kind, and told why", charity.form === null && charity.noForm === "nonprofit" && charity.netIncome === t.netIncome && charity.lines.every((l) => l.line === null && l.categories.length === 1), charity);
    await db.workspaceSettings.updateMany({ data: { entityType: "SOLE_PROP" } });
    console.log("\n— database: the budget —");
    const { budgetAccounts, budgetReport, setBudget } = await import("@/lib/budget");
    // Seen from June 10, 2026. 2025's books begin on March 5 with one $800 sale: ten months of them.
    const june = new Date(2026, 5, 10);
    const accts = await budgetAccounts(db, 2027, 1, june);
    const acct = (code: string) => accts.find((a) => a.code === code);
    const sinceFirst = await budgetAccounts(db, 2026, 1, june);
    check("last year's average is over the whole months the books cover", sinceFirst.find((a) => a.code === "4000")?.lastYearCents === 8_000, sinceFirst.find((a) => a.code === "4000"));
    check("a year still running is averaged over its whole months alone", acct("4000")?.lastYearCents === 30_000 && acct("5700")?.lastYearCents === 6_000, [acct("4000"), acct("5700")]);
    check("no budget is offered for what waits for a category, nor for a bank", !acct("6900") && !acct("4990") && !acct("1100"));
    const [sales, ads, fees] = [await idOf("4000"), await idOf("5700"), await idOf("5900")];
    const wrote = await setBudget(db, 2026, [{ accountId: sales, monthlyCents: 60_000 }, { accountId: ads, monthlyCents: 20_000 }, { accountId: fees, monthlyCents: 0 }]);
    check("saving counts what changed: an empty line is none", wrote === 2 && (await setBudget(db, 2026, [{ accountId: sales, monthlyCents: 60_000 }])) === 0, wrote);
    const b = await budgetReport(db, on("2026-03-15"), 1);
    const bRow = (code: string) => [...b.income, ...b.expense].find((r) => r.code === code);
    check("a month beside its budget, and the year through it at three months of it", bRow("5700")?.monthBudget === 20_000 && bRow("5700")?.monthActual === 30_000 && bRow("5700")?.yearBudget === 60_000 && bRow("4000")?.yearActual === 150_000, b);
    const throughMarch = await profitAndLoss(db, on("2026-01-01"), endOfDay(on("2026-03-31")));
    check("an unbudgeted account is still a row, so the actuals are the P&L's", bRow("5400")?.yearBudget === 0 && bRow("5400")?.yearActual === 4_000 && b.net.yearActual === throughMarch.netIncome && b.net.yearBudget === 120_000, { net: b.net, pnl: throughMarch.netIncome });
    const july = await budgetReport(db, on("2026-03-15"), 7);
    check("a July company's March is nine months into fiscal 2026", july.year === 2026 && july.yearToDate.months === 9 && toInputDate(july.yearToDate.from) === "2025-07-01", july.yearToDate);
    const refused = await setBudget(db, 2026, [{ accountId: ads, monthlyCents: 1 }, { accountId: bank.id, monthlyCents: 5 }]).then(() => "", (e: Error) => e.message);
    const kept = await db.budgetLine.findFirst({ where: { accountId: ads } });
    check("a bank account is refused, and nothing of that save is kept", /neither income nor an expense/.test(refused) && kept?.monthlyCents === 20_000, { refused, kept: kept?.monthlyCents });
    await Promise.all([1, 2, 3, 4].map((n) => setBudget(db, 2026, [{ accountId: fees, monthlyCents: n * 100 }])));
    check("four people saving at once leave one line, and no error", (await db.budgetLine.count({ where: { accountId: fees } })) === 1);
    await setBudget(db, 2026, [{ accountId: fees, monthlyCents: 0 }]);
    check("zero takes a budget away", (await db.budgetLine.count({ where: { accountId: fees } })) === 0);
    const old = await db.account.create({ data: { code: "5999", name: "Old program", type: "EXPENSE", normalBalance: "DEBIT" } });
    await setBudget(db, 2026, [{ accountId: old.id, monthlyCents: 100 }]);
    await db.account.update({ where: { id: old.id }, data: { isArchived: true } });
    const raised = await setBudget(db, 2026, [{ accountId: old.id, monthlyCents: 200 }]).then(() => "", (e: Error) => e.message);
    const offered = (await budgetAccounts(db, 2026, 1, june)).find((a) => a.id === old.id);
    check("an archived account is offered only to take its budget away", offered?.isArchived === true && /archived/.test(raised) && (await setBudget(db, 2026, [{ accountId: old.id, monthlyCents: 0 }])) === 1 && !(await budgetAccounts(db, 2026, 1, june)).some((a) => a.id === old.id), raised);
    const budgetCsv = await exportReport(db, SLUG, "budget", march);
    check("the CSV is the same table", csvLine(budgetCsv.csv, ",5700,").endsWith("200.00,300.00,100.00,600.00,300.00,-300.00"), budgetCsv.csv);
    console.log("\n— database: the statements as PDFs —");
    const { statementsPdf } = await import("@/lib/statementsPdf");
    const { balanceSheet, cashFlow } = await import("@/lib/reports");
    const { formatUSD } = await import("@/lib/money");
    const dollarsOf = (c: number) => (c === 0 ? "—" : formatUSD(c));
    const doc = { company: "Verify Reports", slug: SLUG, from: year.from, to: year.to, today: on("2026-12-31"), created: new Date(Date.UTC(2026, 11, 31)) };
    // A row's label, then its figures, left to right.
    const rowIn = (pages: ReturnType<typeof readPdf>["pages"], label: string) => {
      for (const p of pages) {
        const at = p.findIndex((t) => t.text === label);
        if (at >= 0) return p.slice(at + 1).filter((t) => t.y === p[at].y).map((t) => t.text).join(" | ");
      }
      return "(no such row)";
    };
    const one = await statementsPdf(db, { ...doc, statement: "pnl" });
    const single = readPdf(one.bytes).pages;
    check("the P&L by itself is the page's figures in one column", one.filename === `${SLUG}-profit-and-loss-2026-01-01-to-2026-12-31.pdf` && rowIn(single, "Net income") === dollarsOf(yearPnl.netIncome) && rowIn(single, "Meals & Entertainment") === "$100.01", [one.filename, rowIn(single, "Net income")]);
    const { saveCustomer, saveInvoice } = await import("@/lib/invoices");
    const buyer = await saveCustomer(db, { name: "Pat Doe", email: null, address: null });
    if (!buyer.ok) throw new Error(buyer.error);
    const sale = { description: "Work", quantityMilli: 1000, unitPriceCents: 123_45, accountId: await idOf("4000"), taxable: false };
    const billed = await saveInvoice(db, { customerId: buyer.id, date: on("2026-11-30"), dueDate: on("2026-11-30"), notes: null, paymentUrl: null, taxName: null, taxRateMilli: 0, lines: [sale] }, { issue: true });
    if (!billed.ok) throw new Error(billed.error);
    // Asked for as the page's own PDF link asks: the basis read off the link it renders.
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    Object.assign(globalThis, { React });
    const { default: Downloads } = await import("@/app/(app)/reports/pnl/Downloads");
    const { basisOf } = await import("@/lib/accrual");
    const pdfLink = renderToStaticMarkup(React.createElement(Downloads, { view: "total", basis: "accrual", workspaceId: ws.id, from: year.from, to: year.to, presetId: null })).match(/href="(\/api\/export\/statements[^"]+)"/)?.[1] ?? "";
    const accrued = await statementsPdf(db, { ...doc, statement: "pnl", basis: basisOf(new URLSearchParams(pdfLink.replace(/&amp;/g, "&").split("?")[1]).get("basis")) });
    const accruedPages = readPdf(accrued.bytes).pages;
    check("on accrual it has the invoice, and its name and every page say which it is", rowIn(accruedPages, "Net income") === dollarsOf(yearPnl.netIncome + 123_45) && /-profit-and-loss-accrual-/.test(accrued.filename) && accruedPages.every((p) => p.some((t) => t.text.startsWith("Unaudited. Accrual basis.")) && !p.some((t) => /Cash basis/.test(t.text))), [accrued.filename, rowIn(accruedPages, "Net income")]);
    const owed = readPdf((await statementsPdf(db, { ...doc, statement: "balance-sheet", basis: "accrual" })).bytes).pages;
    check("so does the balance sheet", rowIn(owed, "Receivable on invoices") === "$123.45" && rowIn(owed, "Total assets") === rowIn(owed, "Total liabilities and equity"), rowIn(owed, "Receivable on invoices"));
    const assetsDown = owed.flat().map((t) => t.text);
    check("…with the receivable below the bank, where the page has it, not above for having no code", assetsDown.indexOf("Chase") > 0 && assetsDown.indexOf("Chase") < assetsDown.indexOf("Receivable on invoices"), assetsDown.slice(0, 12));
    const cashOnly = await statementsPdf(db, { ...doc, statement: "package", basis: "accrual" });
    check("the package is the cash books, whatever it is asked for", !/accrual/.test(cashOnly.filename) && readPdf(cashOnly.bytes).pages.slice(1).every((p) => p.some((t) => t.text.startsWith("Unaudited. Cash basis."))));
    const pack = await statementsPdf(db, { ...doc, statement: "package" });
    const pages = readPdf(pack.bytes).pages;
    const before = { from: on("2025-01-01"), to: endOfDay(on("2025-12-31")) };
    const [pnl25, bs26, bs25, cf26, cf25] = [await profitAndLoss(db, before.from, before.to), await balanceSheet(db, year.to), await balanceSheet(db, before.to), await cashFlow(db, year.from, year.to), await cashFlow(db, before.from, before.to)];
    check("the package has a cover and the three statements, the year before beside each", pages[0].some((t) => t.text === "Financial statements") && rowIn(pages.slice(1), "Net income") === `${dollarsOf(yearPnl.netIncome)} | ${dollarsOf(pnl25.netIncome)}`, rowIn(pages.slice(1), "Net income"));
    check("…the balance sheet's two sides", rowIn(pages, "Total assets") === `${dollarsOf(bs26.totalAssets)} | ${dollarsOf(bs25.totalAssets)}` && rowIn(pages, "Total liabilities and equity") === rowIn(pages, "Total assets"), [rowIn(pages, "Total assets"), rowIn(pages, "Total liabilities and equity")]);
    check("…and cash, ending where the next year begins", rowIn(pages, "Cash at the end") === `${dollarsOf(cf26.closingCash)} | ${dollarsOf(cf25.closingCash)}` && cf26.openingCash === cf25.closingCash, rowIn(pages, "Cash at the end"));
    check("every page says what it isn't, and which it is", pages.slice(1).every((p, i) => p.some((t) => t.text.startsWith("Unaudited. Cash basis.")) && p.some((t) => t.text === `Page ${i + 2} of ${pages.length}`)) && pages[0].some((t) => /^Unaudited/.test(t.text)));
    for (const company of ["WASHINGTON MASSACHUSETTS COMMONWEALTH MANAGEMENT COMMITTEE WOODWORKERS GROUP LLC", "Donaudampfschifffahrtselektrizitaetenhauptbetriebswerkbauunterbeamtenges"]) {
      const cover = readPdf((await statementsPdf(db, { ...doc, company, statement: "package" })).bytes).pages[0];
      const said = cover.slice(0, cover.findIndex((t) => t.text === "Financial statements")).map((t) => t.text).join(" ");
      check("a long company name is whole on the cover", said === company, said);
    }
    const eur = await db.account.create({ data: { code: "1031", name: "Wise EUR", type: "ASSET", normalBalance: "DEBIT", isCash: true, currency: "EUR" } });
    await createJournalEntry({ date: on("2025-06-01"), memo: "euros", lines: [{ accountId: eur.id, debitCents: 10_000, nativeDebitCents: 9_000, nativeCurrency: "EUR" }, { accountId: bank.id, creditCents: 10_000 }] }, db);
    await createJournalEntry({ date: on("2026-06-01"), memo: "euros spent", lines: [{ accountId: bank.id, debitCents: 10_000 }, { accountId: eur.id, creditCents: 10_000, nativeCreditCents: 9_000, nativeCurrency: "EUR" }] }, db);
    await createJournalEntry({ date: on("2025-06-02"), memo: "Invoice #1", clientReference: "qbo:verify", lines: [{ accountId: bank.id, debitCents: 100 }, { accountId: await idOf("4000"), creditCents: 100 }] }, db);
    const moved = readPdf((await statementsPdf(db, { ...doc, statement: "package" })).bytes).pages;
    const words = (p: (typeof moved)[number]) => p.map((t) => t.text).join(" ");
    check("foreign cash only the earlier column has is still explained", moved.some((p) => /As of Dec 31, 2025: /.test(words(p))) && !moved.some((p) => /As of Dec 31, 2026: /.test(words(p))), moved.map(words)[2]?.slice(-300));
    check("imported history is not called cash basis, on the cover or any page", /can include unpaid invoices/.test(words(moved[0])) && moved.every((p) => /except imported history/.test(words(p))) && !pages.some((p) => /imported/.test(words(p))));
    check("the cover says the books begin partway through the earlier year", pages[0].some((t) => /begin on Mar 5, 2025.*covers only part/.test(t.text)), pages[0].map((t) => t.text));
    check("…and where each statement starts", ["Profit and loss", "Balance sheet", "Cash flow"].every((s) => pages[Number(rowIn([pages[0]], s)) - 1]?.some((t) => t.text === s)));
    console.log("\n— database: 1099s —");
    const { year1099, savePayer, saveContractor, removeContractor, necFile, NEC_COLUMNS } = await import("@/lib/form1099");
    const taxPayer = async (of: typeof db) => (await year1099(of, 2026)).payer;
    const { resetDataKeyCache } = await import("@/lib/crypto");
    const keyBefore = process.env.BOOKS_DATA_KEY;
    const useKey = (k: string | undefined) => {
      if (k === undefined) delete process.env.BOOKS_DATA_KEY;
      else process.env.BOOKS_DATA_KEY = k;
      resetDataKeyCache();
    };
    const refusal = (p: Promise<unknown>) => p.then(() => "(not refused)", (e: Error) => e.message);
    try {
      for (const [date, cents, memo] of [["2026-04-01", 150_000, "ACH JANE DOE"], ["2026-05-01", 150_050, "ZELLE J DOE"], ["2026-05-02", 199_999, "ACH SAM ROE"], ["2026-06-03", 200_000, "WIRE BIG CORP"], ["2025-05-01", 70_000, "ACH JANE DOE"]] as const) {
        await spend(date, "5300", cents, memo);
      }
      // Two people the rules' four-word key calls one, two checks, a card by hand, a Wise card, and a bill.
      await spend("2026-07-01", "5300", 120_000, "Zelle payment to Pat Lee Poe Jones");
      await spend("2026-07-02", "5300", 120_000, "Zelle payment to Pat Lee Poe Smith");
      await spend("2026-07-03", "5300", 150_000, "CHECK 1042");
      await spend("2026-07-04", "5300", 150_000, "CHECK 1043");
      await spend("2026-07-05", "5300", 500_000, "Card transaction of 5,000.00 USD issued by Print Shop");
      const card = await db.account.create({ data: { code: "2005", name: "Chase Visa", type: "LIABILITY", normalBalance: "CREDIT" } });
      const payable = await db.account.create({ data: { code: "2150", name: "Accounts Payable", type: "LIABILITY", normalBalance: "CREDIT" } });
      const oddCard = await db.account.create({ data: { code: "2160", name: "Amex Gold", type: "LIABILITY", normalBalance: "CREDIT" } });
      const oddPayable = await db.account.create({ data: { code: "2051", name: "Accounts payable (old)", type: "LIABILITY", normalBalance: "CREDIT" } });
      const prepaid = await db.account.create({ data: { code: "1310", name: "Retainers", type: "ASSET", normalBalance: "DEBIT" } });
      const due = await db.account.findFirstOrThrow({ where: { type: "EQUITY" } });
      for (const [from, memo, when] of [
        [card.id, "ACH VISA GUY", "2026-08-01"],
        [oddCard.id, "ACH AMEX GUY", "2026-08-01"],
        [payable.id, "ACH BILLED GAL", "2026-08-01"],
        [oddPayable.id, "ACH OLD PAYABLE", "2026-08-01"],
        [prepaid.id, "ACH RETAINED FIRM", "2026-08-01"],
        [due.id, "ACH OWNER PAID", "2026-08-01"],
        [payable.id, "ACH LATE PAID", "2025-12-20"],
      ] as const) {
        await createJournalEntry({ date: on(when), memo, lines: [{ accountId: await idOf("5300"), debitCents: 400_000 }, { accountId: from, creditCents: 400_000 }] }, db);
      }
      const of = async (y: number, who: string) => (await year1099(db, y)).contractors.find((c) => c.name === who || c.payees.some((p) => p.payee === who));
      const keys = (await year1099(db, 2026)).contractors.map((c) => c.payees[0].payee);
      const [jane, jdoe, roe, corp] = [/^jane doe$/, /^j doe$/, /roe/, /corp/].map((r) => keys.find((k) => r.test(k))!);
      check("$700 got a form in 2025, and two spellings of $1,500 look like nobody in 2026", (await of(2025, jane))?.status === "incomplete" && (await of(2026, jane))?.status === "under" && (await of(2026, roe))?.status === "under" && (await of(2026, corp))?.status === "incomplete", keys);

      check("two people are never one for sharing four words", (await of(2026, "pat lee poe jones"))?.totalCents === 120_000 && (await of(2026, "pat lee poe smith"))?.totalCents === 120_000);
      const nobody = (await year1099(db, 2026)).contractors.find((c) => c.status === "unnamed");
      check("checks that name nobody are nobody's, not one contractor called check", nobody?.totalCents === 300_000 && nobody.name === "(no description)" && !keys.includes("check"), nobody);
      check("a card payment isn't counted, entered by hand or by Wise's card", !keys.some((k) => /visa|print|amex/.test(k)), keys);
      const billed = { ...PERSON, firstName: "Bill", lastName: "Gal", tin: "234-56-7890", id: null, payeeKeys: ["billed gal"], needs1099: true };

      useKey(undefined);
      const bare = await refusal(saveContractor(db, { ...PERSON, id: null, payeeKeys: [jane, jdoe], needs1099: true }));
      check("with no key to seal it, a taxpayer number is refused and nothing is saved", /can't store a taxpayer number/.test(bare) && (await db.taxParty.count()) === 0, bare);
      useKey(Buffer.alloc(32, 5).toString("base64"));
      const saved = await saveContractor(db, { ...PERSON, id: null, payeeKeys: [jane, jdoe], needs1099: true });
      const row = await db.taxParty.findFirstOrThrow({ where: { id: saved.id } });
      check("the number is stored sealed, with its last four beside it", row.tinSealed!.startsWith("enc:v2:") && row.tinLast4 === "6789" && !JSON.stringify(row).includes("123456789") && !JSON.stringify(row).includes("123-45"));
      const one = await of(2026, "Jane Doe");
      check("one person under two spellings is added up before the threshold is looked at", one?.status === "ready" && one.totalCents === 300_050 && one.payees.length === 2, one);
      check("…and neither the number nor its sealed form is in the list", !/123456789|123-45-6789|enc:v2/.test(JSON.stringify(await year1099(db, 2026))));

      const twice = await refusal(saveContractor(db, { ...PERSON, firstName: "J", id: null, payeeKeys: [roe], needs1099: true }));
      check("the same number on a second person is refused: one person, one form", /Jane Doe has that number already/.test(twice), twice);
      // An editor sees the last four: the rest mustn't be there for the guessing.
      const guess = (n: number) => refusal(saveContractor(db, { ...PERSON, firstName: "J", tin: `${200 + n}-45-6789`, id: null, payeeKeys: [`guess ${n}`], needs1099: true }));
      const guesses: string[] = [];
      for (let n = 0; n < 20; n++) guesses.push(await guess(n));
      check("numbers ending like one on file can't be tried until one is right", guesses[18] === "(not refused)" && /Too many numbers/.test(guesses[19]) && /Too many numbers/.test(await refusal(saveContractor(db, { ...PERSON, id: null, payeeKeys: ["guess right"], needs1099: true }))), guesses);
      await db.taxParty.deleteMany({ where: { payeeKeys: { hasSome: guesses.map((_, n) => `guess ${n}`) } } });
      const claimed = await refusal(saveContractor(db, { ...PERSON, tin: "", tinType: null, id: null, payeeKeys: [jdoe], needs1099: true }));
      check("payments are one person's only", /already belong to Jane Doe/.test(claimed), claimed);
      check("payments that name nobody are nobody's", /could be anyone's/.test(await refusal(saveContractor(db, { ...PERSON, tin: "", tinType: null, id: null, payeeKeys: ["(no description)"], needs1099: true }))));
      await saveContractor(db, { ...PERSON, tin: "", city: "Kansas City", id: saved.id, payeeKeys: [jane, jdoe], needs1099: true });
      const kept = await db.taxParty.findFirstOrThrow({ where: { id: saved.id } });
      check("saving with the number left empty keeps it", kept.tinSealed === row.tinSealed && kept.city === "Kansas City");
      check("…but not as another kind of number", /type the number again/.test(await refusal(saveContractor(db, { ...PERSON, tin: "", tinType: "ITIN", id: saved.id, payeeKeys: [jane], needs1099: true }))));
      await saveContractor(db, { ...PERSON, tin: "", tinType: null, nameType: "B", firstName: "", lastName: "", id: null, payeeKeys: [corp], needs1099: false });
      check("a corporation is marked as needing none", (await of(2026, corp))?.status === "not-needed");

      const gal = await saveContractor(db, billed);
      const owedGal = await of(2026, "billed gal");
      check("a bill is never called paid: its contractor is worked out by hand, and not in the file", owedGal?.status === "by-hand" && owedGal.billedCents === 400_000, owedGal);
      const standing = async (who: string) => (await of(2026, who))?.status;
      const fill = async (who: string, tin: string) => (await saveContractor(db, { ...PERSON, lastName: who.split(" ")[1], firstName: who.split(" ")[0], tin, id: null, payeeKeys: [who], needs1099: true })).id;
      const tried = [await fill("old payable", "234-56-7891"), await fill("retained firm", "234-56-7892"), await fill("late paid", "234-56-7893"), await fill("owner paid", "234-56-7894")];
      check("…nor a payable numbered among the cards, a prepayment used up, or last year's bill", (await standing("old payable")) === "by-hand" && (await standing("retained firm")) === "by-hand" && (await standing("late paid")) === "by-hand" && (await of(2026, "late paid"))?.totalCents === 0, await of(2026, "late paid"));
      check("…but one an owner paid is paid", (await standing("owner paid")) === "ready");
      for (const id of tried) await removeContractor(db, id);
      // Entries with a bank in them: what the bank didn't pay is still a bill.
      const [labor5300, rent] = [await idOf("5300"), (await db.account.findFirstOrThrow({ where: { type: "EXPENSE", taxLine: "rent_property" } })).id];
      const mixed = (memo: string, lines: Array<{ accountId: string; debitCents?: number; creditCents?: number }>) => createJournalEntry({ date: on("2026-08-02"), memo, lines }, db);
      const part = await mixed("ACH PART PAID", [{ accountId: labor5300, debitCents: 400_000 }, { accountId: bank.id, creditCents: 100_000 }, { accountId: payable.id, creditCents: 300_000 }]);
      const beside = await mixed("ACH BESIDE RENT", [{ accountId: labor5300, debitCents: 400_000 }, { accountId: rent, debitCents: 300_000 }, { accountId: bank.id, creditCents: 400_000 }, { accountId: payable.id, creditCents: 300_000 }]);
      const mixedIds = [await fill("part paid", "234-56-7895"), await fill("beside rent", "234-56-7896")];
      const partPaid = await of(2026, "part paid");
      check("a bill paid in part as it was booked is worked out by hand: the rest of it wasn't paid", partPaid?.status === "by-hand" && partPaid.totalCents === 400_000 && partPaid.billedCents === 300_000, partPaid);
      check("…but a payable another expense in the entry accounts for isn't theirs", (await standing("beside rent")) === "ready", await of(2026, "beside rent"));
      for (const id of mixedIds) await removeContractor(db, id);
      for (const je of [part, beside]) await db.journalEntry.delete({ where: { id: je.id } });
      const noPayer = await refusal(necFile(db, SLUG, 2026));
      check("no file without the company's own details", /company's details first: legal name, taxpayer number, address/.test(noPayer), noPayer);
      await savePayer(db, COMPANY);
      await savePayer(db, { ...COMPANY, tin: "" });
      check("the company is one payer however often it is saved", (await db.taxParty.count({ where: { kind: "PAYER" } })) === 1 && (await taxPayer(db))?.tinLast4 === "6789" && !("tinSealed" in (await taxPayer(db))!));
      const file = await necFile(db, SLUG, 2026);
      const [head, ...lines] = file.csv.replace(/^\ufeff/, "").trimEnd().split("\r\n");
      check("the file has the 54 columns of the IRS's 2025 guidelines", NEC_COLUMNS.length === 54 && NEC_COLUMNS[2] === "Payer TIN Type" && NEC_COLUMNS[19] === "Recipient TIN Type" && NEC_COLUMNS[37] === "Box 1 - Nonemployee Compensation" && NEC_COLUMNS[53] === "State 2 - Special Data Entries" && head.startsWith("Form Type,Tax Year,Payer TIN Type,"), NEC_COLUMNS.length);
      check(
        "…and a row for the one who is ready, as the IRS writes it",
        lines.length === 1 && file.count === 1 && lines[0] === "1099-NEC,2026,EIN,12-3456789,B,Verify & Sons Inc,,,,,,US,1 Elm Ave,,Boston,MA,021391234,D,6175550100,SSN,123-45-6789,I,,,Jane,,Doe,,US,12 Main St Apt 4,,Kansas City,MO,63101,,,N,3000.50,N" + ",".repeat(15),
        lines
      );

      await removeContractor(db, gal.id);
      const oddJobs = await db.account.create({ data: { code: "6190", name: "Contract labor (old)", type: "EXPENSE", normalBalance: "DEBIT" } });
      await spend("2026-09-01", "6190", 900_000, "ACH IMPORTED PERSON");
      check("an expense account on no tax line is named as unread", (await year1099(db, 2026)).unread.map((a) => a.code).join() === "6190");
      await db.account.update({ where: { id: oddJobs.id }, data: { taxLine: "contract_labor" } });
      const tagged = await year1099(db, 2026);
      check("…and read once it is on the contract labor line", tagged.unread.length === 0 && tagged.accounts.some((a) => a.code === "6190") && tagged.contractors[0].name === "imported person", tagged.unread);

      const { noteWebOrFail } = await import("@/lib/activity");
      const failing = { activityEvent: { create: () => Promise.reject(new Error("down")) } } as unknown as typeof db;
      const unrecorded = await refusal(noteWebOrFail({ db: failing, userId: "u", session: { email: OWNER } }, "Downloaded", "x"));
      check("a download that can't be recorded is an error, not a log line", unrecorded === "down", unrecorded);

      const other = await createWorkspace({ slug: `${SLUG}-b`, name: "Other", ownerEmail: OWNER, profile: { entityType: "SOLE_PROP", industry: "SERVICES" } });
      const dbB = workspaceDb(other.id);
      const { kind, nameType, tinType, tinSealed, tinLast4, address1, city, state, zip, businessName } = await db.taxParty.findFirstOrThrow({ where: { kind: "PAYER" } });
      await dbB.taxParty.create({ data: { kind, nameType, tinType, tinSealed, tinLast4, address1, city, state, zip, businessName } });
      const { id: bank2 } = await dbB.account.create({ data: { code: "1100", name: "Chase", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
      const labor = await dbB.account.findFirstOrThrow({ where: { code: "5300" } });
      await createJournalEntry({ date: on("2026-04-01"), memo: "ACH ANN POE", lines: [{ accountId: labor.id, debitCents: 250_000 }, { accountId: bank2, creditCents: 250_000 }] }, dbB);
      await saveContractor(dbB, { ...PERSON, firstName: "Ann", lastName: "Poe", id: null, payeeKeys: [(await year1099(dbB, 2026)).contractors[0].payees[0].payee], needs1099: true });
      const copied = await refusal(necFile(dbB, SLUG, 2026));
      check("a sealed number copied into another company doesn't open there", /can't read the taxpayer number on file for Verify/.test(copied), copied);

      check("removing a contractor takes the number with them, and leaves the payments", (await removeContractor(db, saved.id)) === "Jane Doe" && (await db.taxParty.count({ where: { id: saved.id } })) === 0 && (await of(2026, jane))?.totalCents === 150_000);
      const payer = (await taxPayer(db))!;
      check("the company's own details aren't a contractor to remove", /gone already/.test(await refusal(removeContractor(db, payer.id))) && (await taxPayer(db)) !== null);
      const list2026 = await exportReport(db, SLUG, "payees", { from: year.from, to: year.to });
      const all2 = await exportReport(db, SLUG, "payees", { from: before.from, to: year.to });
      check("the payees CSV flags by the year's own threshold, and not across years", /"\$2,000 or more"/.test(list2026.csv) && /,2000\.00,yes,\r/.test(list2026.csv) && /,1999\.99,,\r/.test(list2026.csv) && !/or more/.test(all2.csv), list2026.csv);
      // $4,000 on a payable is over the threshold and not known to be paid: the 1099s page works it out by hand.
      check("a total with a bill in it says to check, and how much was billed, never yes", /"Billed, not paid that day"\r/.test(list2026.csv) && /BILLED GAL[^\r]*,4000\.00,check,4000\.00\r/i.test(list2026.csv) && /Billed, not paid that day/.test(all2.csv), list2026.csv);

      // A payment moved from 5300 to 5800 after its books closed: the correcting entry debits a contractor account again.
      const { reclassRef } = await import("@/lib/reclassify");
      const paid = await spend("2026-09-01", "5300", 250_000, "ACH MOVED ONCE");
      const paidLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: paid.id, debitCents: { gt: 0 } } });
      const moveTo = async (n: number, from: string, to: string) =>
        createJournalEntry({ date: on("2026-10-15"), memo: "Reclassified", clientReference: reclassRef(paidLine.id, n), lines: [{ accountId: await idOf(to), debitCents: 250_000 }, { accountId: await idOf(from), creditCents: 250_000 }] }, db);
      await moveTo(1, "5300", "5800");
      const movedOnce = await of(2026, "moved once");
      check("a payment moved to another contractor account is still one payment, for the same money", movedOnce?.payments === 1 && movedOnce.totalCents === 250_000, movedOnce);
      await moveTo(2, "5800", "5300");
      check("…and one however often it is moved", (await of(2026, "moved once"))?.payments === 1 && (await of(2026, "moved once"))?.totalCents === 250_000, await of(2026, "moved once"));
      // One that came onto these accounts only by its correction is counted by that.
      const elsewhere = await spend("2026-09-02", "5700", 90_000, "ACH CAME LATER");
      const elsewhereLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: elsewhere.id, debitCents: { gt: 0 } } });
      await createJournalEntry({ date: on("2026-10-16"), memo: "Reclassified", clientReference: reclassRef(elsewhereLine.id, 1), lines: [{ accountId: await idOf("5300"), debitCents: 90_000 }, { accountId: await idOf("5700"), creditCents: 90_000 }] }, db);
      check("a payment that reached a contractor account by its correction counts once", (await of(2026, "came later"))?.payments === 1 && (await of(2026, "came later"))?.totalCents === 90_000, await of(2026, "came later"));
    } finally {
      useKey(keyBefore);
    }
    const all = await exportReport(db, SLUG, "pnl-compared", { from: new Date(2000, 0, 1), to: march.to, presetId: "all" }).then(() => "", (e: Error) => e.message);
    check("all time is refused in words", /nothing before it/.test(all), all);
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(comparisons)
  .then(years)
  .then(months)
  .then(pdfs)
  .then(form1099)
  .then(runwayDates)
  .then(downloads)
  .then(withDatabase)
  .catch((e) => {
    console.error(e);
    fail++;
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (local()) await (await import("@/lib/db")).systemDb.$disconnect().catch(() => {});
    process.exit(fail ? 1 : 0);
  });
