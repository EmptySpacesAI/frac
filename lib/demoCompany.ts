import { systemDb, workspaceDb, type WorkspaceDb } from "@/lib/db";
import { closeBooks } from "@/lib/lock";
import { addTransaction } from "@/lib/manual";
import { createWorkspace, deleteWorkspace } from "@/lib/workspaces";

// The demo company: the one anyone may read without an account (/demo;
// lib/auth/workspace.ts). A café's last twelve months, made up and made the
// same way every time, ending yesterday — so the Overview, the reports and the
// year-end page all have something true-looking to show. Built by the seed
// when DEMO_COMPANY=1 (prisma/seed.ts) and rebuilt once it has gone stale.

const NAME = "Harbor Street Coffee (demo)";
const SLUG = "demo-harbor-street-coffee";
/** The company's placeholder owner: disabled, at an address nobody has, so no one can sign in as it. */
const OWNER_EMAIL = "demo-owner@frac.invalid";
/** A demo whose last row is older than this is rebuilt, so "this month" is never empty. */
const STALE_DAYS = 6;
const DAY = 86_400_000;

/** A small deterministic generator: the same demo on every build. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Row = { date: Date; direction: "IN" | "OUT"; description: string; cents: number; code: string };

/** Twelve months of a café's bank account, through `through` (a UTC midnight). */
export function demoRows(through: Date): Row[] {
  const rand = rng(20261219);
  const about = (dollars: number, spread = 0.15) => Math.round(dollars * (1 + (rand() * 2 - 1) * spread) * 100);
  const rows: Row[] = [];
  const start = new Date(Date.UTC(through.getUTCFullYear() - 1, through.getUTCMonth(), 1));
  const add = (date: Date, direction: Row["direction"], description: string, cents: number, code: string) => {
    if (date.getTime() <= through.getTime()) rows.push({ date, direction, description, cents, code });
  };
  add(start, "IN", "TRANSFER FROM M RIVERA PERSONAL", 1_500_000, "3000");
  // What the monthly principal pays down: without it Loans Payable goes negative.
  add(start, "IN", "LIVE OAK BANK EQUIPMENT LOAN PROCEEDS", 2_500_000, "2500");
  for (let d = start; d.getTime() <= through.getTime(); d = new Date(d.getTime() + DAY)) {
    const dow = d.getUTCDay();
    const dom = d.getUTCDate();
    // Busier in the cold months, and a little busier each month the café has been open.
    const month = d.getUTCMonth();
    const season = [1.1, 1.05, 1, 0.95, 0.9, 0.85, 0.85, 0.9, 1, 1.05, 1.15, 1.2][month];
    const grown = 1 + ((d.getTime() - start.getTime()) / (365 * DAY)) * 0.12;
    const busy = season * grown;
    if (dow === 2 || dow === 5) {
      add(d, "IN", "SQUARE INC PAYOUT FOOD", about(1_650 * busy), "4000");
      add(d, "IN", "SQUARE INC PAYOUT BEVERAGE", about(2_200 * busy), "4010");
    }
    if (dow === 3) add(d, "IN", "DOORDASH INC PAYOUT", about(820 * busy), "4000");
    if (dow === 1) add(d, "OUT", "SYSCO FOODS", about(1_480 * busy, 0.1), "6000");
    if (dow === 4 && dom <= 28 && Math.floor((dom - 1) / 7) % 2 === 0) add(d, "OUT", "ROYAL COFFEE IMPORTERS", about(1_650 * busy, 0.1), "6010");
    if (dow === 5 && Math.floor((d.getTime() - start.getTime()) / (7 * DAY)) % 2 === 0) add(d, "OUT", "GUSTO PAYROLL", about(6_900 * grown, 0.05), "5200");
    if (dom === 1) add(d, "OUT", "HARBOR STREET PROPERTIES RENT", 420_000, "6100");
    if (dom === 3) add(d, "OUT", "SQUARE FOR RESTAURANTS", 16_500, "5000");
    if (dom === 5) add(d, "OUT", "PACIFIC POWER & LIGHT", about(610 * season, 0.1), "6110");
    if (dom === 6) add(d, "OUT", "DOORDASH MERCHANT FEES", about(410 * busy, 0.1), "6200");
    if (dom === 8) add(d, "OUT", "ALSCO LINEN SERVICE", about(185, 0.05), "6220");
    if (dom === 10) add(d, "OUT", "NEXT INSURANCE", 23_800, "5250");
    if (dom === 12) add(d, "OUT", "WEBSTAURANT STORE CUPS AND LIDS", about(540 * busy, 0.2), "6020");
    if (dom === 15) {
      add(d, "OUT", "LIVE OAK BANK EQUIPMENT LOAN PRINCIPAL", 61_000, "2500");
      add(d, "OUT", "LIVE OAK BANK EQUIPMENT LOAN INTEREST", 14_200, "6140");
    }
    if (dom === 18) add(d, "OUT", "INSTAGRAM ADS", about(240, 0.3), "5700");
    if (dom === 20) add(d, "OUT", "MONTHLY SERVICE FEE", 1_500, "5900");
    if (dom === 25) add(d, "OUT", "TRANSFER TO M RIVERA", about(4_200 * grown, 0.1), "3050");
    if (dom === 22 && month % 3 === 1) add(d, "OUT", "LA MARZOCCO SERVICE CALL", about(390, 0.3), "6120");
    if (dom === 14 && month % 3 === 0) add(d, "OUT", "CITY OF PORTLAND BUSINESS LICENSE", about(310, 0.05), "5850");
    if (dom === 9 && month % 4 === 2) add(d, "IN", "SPRING WEDDING CATERING DEPOSIT", about(1_900, 0.25), "4020");
  }
  // The last few days' strangers, still waiting for a category: what "To review" is for.
  const recent = (daysAgo: number) => new Date(through.getTime() - daysAgo * DAY);
  add(recent(1), "OUT", "ACH RIVERSIDE REFRIGERATION", 68_450, "6900");
  add(recent(2), "OUT", "CHECK 1042", 32_000, "6900");
  add(recent(2), "IN", "ZELLE FROM J OKAFOR", 45_000, "4990");
  add(recent(4), "OUT", "POS PURCHASE HOME DEPOT 4417", 11_872, "6900");
  return rows.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** Builds a whole demo company, unflagged, and returns its id. */
async function build(ownerId: string, now: Date): Promise<string> {
  const through = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY);
  const ws = await createWorkspace({
    name: NAME,
    slug: `${SLUG}-${through.toISOString().slice(0, 10)}`,
    ownerEmail: OWNER_EMAIL,
    ownerUserId: ownerId,
    profile: { entityType: "LLC_SINGLE", industry: "RESTAURANT" },
  });
  const db: WorkspaceDb = workspaceDb(ws.id);
  const bank = await db.account.create({ data: { code: "1100", name: "Columbia Bank Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
  const idByCode = new Map((await db.account.findMany({ select: { id: true, code: true } })).map((a) => [a.code, a.id]));
  const rows = demoRows(through);
  for (const [i, r] of rows.entries()) {
    const category = idByCode.get(r.code);
    if (!category) throw new Error(`The demo books to ${r.code}, which this chart doesn't have.`);
    const made = await addTransaction(db, { direction: r.direction, date: r.date, description: r.description, amountCents: r.cents, fundsAccountId: bank.id, categoryAccountId: category, clientReference: `demo:${i}` });
    if (!made.ok) throw new Error(`Demo row ${i} (${r.description}): ${made.error}`);
  }
  // Last year is filed and closed, as a company a year in would have it.
  const lastYearEnd = new Date(Date.UTC(through.getUTCFullYear() - 1, 11, 31));
  if (rows[0].date.getTime() <= lastYearEnd.getTime()) {
    const closed = await closeBooks(db, lastYearEnd);
    if (!closed.ok) throw new Error(`Closing the demo's last year: ${closed.error}`);
  }
  return ws.id;
}

/**
 * Makes sure the demo company exists and is fresh: built when there is none,
 * rebuilt when its last row is more than STALE_DAYS old, left alone otherwise.
 * A rebuild makes the new company first and swaps the flag in one step, so a
 * visitor is never left without a demo. The only companies it ever deletes
 * are its own placeholder owner's: the old demo, and one a failed build left.
 */
export async function ensureDemoCompany(now = new Date()): Promise<"built" | "rebuilt" | "fresh"> {
  const current = await systemDb.workspace.findFirst({ where: { isDemo: true }, select: { id: true } });
  if (current) {
    const last = await workspaceDb(current.id).transaction.findFirst({ orderBy: { date: "desc" }, select: { date: true } });
    if (last && now.getTime() - last.date.getTime() <= STALE_DAYS * DAY) return "fresh";
  }
  const owner = await systemDb.user.upsert({
    where: { email: OWNER_EMAIL },
    update: { isDisabled: true },
    create: { email: OWNER_EMAIL, name: "Maya Rivera", isDisabled: true },
    select: { id: true },
  });
  const leftovers = await systemDb.workspace.findMany({ where: { createdByUserId: owner.id, isDemo: false }, select: { id: true } });
  for (const w of leftovers) await deleteWorkspace(w.id);
  const fresh = await build(owner.id, now);
  await systemDb.$transaction([
    systemDb.workspace.updateMany({ where: { isDemo: true }, data: { isDemo: false } }),
    systemDb.workspace.update({ where: { id: fresh }, data: { isDemo: true } }),
  ]);
  if (current) await deleteWorkspace(current.id);
  return current ? "rebuilt" : "built";
}
