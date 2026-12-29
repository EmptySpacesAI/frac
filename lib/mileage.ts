import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { statementEntries } from "@/lib/balances";
import { companyToday } from "@/lib/companyClock";
import { ENTITY_TYPES, isEntityType, type EntityType } from "@/lib/companyProfile";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { createJournalEntry } from "@/lib/journal";
import { booksLockedThrough, isLocked, lockedMessage, oneAtATime } from "@/lib/lock";
import { FIRST_RATE_DAY, formatMiles, tripCents } from "@/lib/mileageRates";
import { ownAccount, type Wanted } from "@/lib/ownAccount";
import { MILEAGE_PREFIX } from "@/lib/ownEntries";
import { formatDate, formatMonthYear, startOfDay } from "@/lib/period";
import { fail, Refused, type Result } from "@/lib/result";

// The mileage log: business trips in someone's own car, at the IRS's standard
// rate (lib/mileageRates.ts). docs/loans-and-deductions.md → "Mileage".
//
// No money moves, so a trip is nothing in the books until it is booked: an
// entry a month, from the vehicle expense to the account an owner's own money
// goes to for this kind of business. A trip carries the entry it was booked in,
// so it can't be booked twice, and is fixed while it has one.

const VEHICLE: Wanted = {
  code: "6130",
  last: "6139",
  name: "Vehicle Expenses",
  type: "EXPENSE",
  taxLine: "car_truck",
  description: "Fuel, servicing, insurance and parking for business vehicles.",
  like: /\b(vehicles?|cars?|trucks?|autos?|automobiles?|mileage)\b/i,
};

export const TripInput = z.object({
  date: z.date(),
  purpose: z.string().trim().min(1, "Say what the trip was for.").max(200),
  fromPlace: z.string().trim().min(1, "Say where it started.").max(120),
  toPlace: z.string().trim().min(1, "Say where it went.").max(120),
  /** Tenths of a mile. */
  milesTenths: z.number().int().min(1, "Type the miles, like 12.4.").max(99_999),
});
export type TripInput = z.infer<typeof TripInput>;

const TRIP_SELECT = {
  id: true,
  date: true,
  purpose: true,
  fromPlace: true,
  toPlace: true,
  milesTenths: true,
  journalEntryId: true,
} satisfies Prisma.MileageTripSelect;
type Trip = Prisma.MileageTripGetPayload<{ select: typeof TRIP_SELECT }>;

const inYear = (year: number) => ({ gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) });

/**
 * What the year's miles are to this kind of business. Someone who files the
 * business on their own return, or a partnership, deducts them; a corporation
 * pays back whoever drove, and it is the paying back that it deducts.
 */
type MileageKind = "DEDUCTION" | "REIMBURSEMENT";
// Read by itself: workspaceSettings would decrypt every bank's token for it.
const entityTypeOf = async (db: TenantDb) => (await db.workspaceSettings.findFirst({ select: { entityType: true } }))?.entityType ?? null;
const ownerOf = (entityType: string | null): { type: EntityType | null; inCode: string; kind: MileageKind } => {
  const type = isEntityType(entityType) ? entityType : null;
  // Before a type is set, what an owner paid is owed back to them, as the categoriser has it.
  const inCode = type ? ENTITY_TYPES[type].ownerIn : "2600";
  return { type, inCode, kind: inCode === "2600" ? "REIMBURSEMENT" : "DEDUCTION" };
};

// ── The log ─────────────────────────────────────────────────────────────────

export async function saveTrip(
  db: WorkspaceDb,
  input: TripInput,
  id?: string,
  now = new Date(),
  opts: { clientReference?: string } = {}
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const r = await saveTrips(db, [input], id, now, opts);
  return r.ok ? { ok: true, id: r.ids[0] } : r;
}

/**
 * Adds trips, all or none; or rewrites the one named. `skipSame` leaves out a
 * trip that is there already, the same in everything: an assistant's call that
 * is sent again because its answer was lost. `clientReference` is the form's
 * own id for the one trip it adds: sent again, it answers with the trip the
 * first try made. A person's two trips alike in a day are both real, so the
 * form can't use `skipSame`.
 */
export async function saveTrips(
  db: WorkspaceDb,
  inputs: TripInput[],
  id?: string,
  now = new Date(),
  opts: { skipSame?: boolean; clientReference?: string } = {}
): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }> {
  const parsed = z.array(TripInput).safeParse(inputs);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the trip." };
  const clientReference = !id && inputs.length === 1 ? opts.clientReference : undefined;
  try {
    const ids = await db.$tx(async (tx) => {
      // One at a time, so the second of two sent together finds the first's row.
      if (opts.skipSame || clientReference) await oneAtATime(tx);
      if (clientReference) {
        const first = await tx.mileageTrip.findFirst({ where: { clientReference }, select: { id: true } });
        if (first) return [first.id];
      }
      const today = await companyToday(tx, now);
      const rows = parsed.data.map((t) => {
        const date = startOfDay(t.date);
        if (date.getTime() > today.getTime()) throw new Refused(`${formatDate(date)} hasn't come yet. Add a trip once it is driven.`);
        if (date.getTime() < FIRST_RATE_DAY.getTime()) throw new Refused(`The rates here start on ${formatDate(FIRST_RATE_DAY)}.`);
        return { ...t, date };
      });
      if (id) {
        free(await held(tx, id));
        await tx.mileageTrip.update({ where: { id }, data: rows[0] });
        return [id];
      }
      const there = new Set(opts.skipSame ? (await tx.mileageTrip.findMany({ where: { date: { in: rows.map((t) => t.date) } }, select: TRIP_SELECT })).map(sameAs) : []);
      const ids: string[] = [];
      for (const data of opts.skipSame ? rows.filter((t) => !there.has(sameAs(t)) && there.add(sameAs(t))) : rows) ids.push((await tx.mileageTrip.create({ data: { ...data, clientReference }, select: { id: true } })).id);
      return ids;
    });
    return { ok: true, ids };
  } catch (e) {
    return fail(e);
  }
}

const sameAs = (t: TripInput) => JSON.stringify([t.date.getTime(), t.purpose, t.fromPlace, t.toPlace, t.milesTenths]);

export async function removeTrip(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      free(await held(tx, id));
      await tx.mileageTrip.delete({ where: { id } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

async function held(tx: TenantDb, id: string): Promise<Trip> {
  await tx.$queryRaw`SELECT "id" FROM "MileageTrip" WHERE "MileageTrip"."workspaceId" = current_workspace_id() AND "id" = ${id} FOR UPDATE`;
  const t = await tx.mileageTrip.findUnique({ where: { id }, select: TRIP_SELECT });
  if (!t) throw new Refused("That trip is no longer here.");
  return t;
}

function free(t: Trip) {
  if (t.journalEntryId) throw new Refused("That trip is booked. Undo its month's booking first, then change it.");
}

// ── Booking ─────────────────────────────────────────────────────────────────

/**
 * Books the year's trips that aren't booked yet: one entry a month, dated the
 * last trip in it. Leaves the ones with no rate, and the ones in the closed
 * period.
 */
export async function bookMileage(
  db: WorkspaceDb,
  year: number
): Promise<{ ok: true; trips: number; cents: number; entries: number; account: string } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      // Held, so two bookings at once take turns and the second finds none left.
      await tx.$queryRaw`SELECT "id" FROM "MileageTrip" WHERE "MileageTrip"."workspaceId" = current_workspace_id() AND "journalEntryId" IS NULL ORDER BY "id" FOR UPDATE`;
      const lockedThrough = await booksLockedThrough(tx);
      const trips = (await tx.mileageTrip.findMany({ where: { date: inYear(year), journalEntryId: null }, select: TRIP_SELECT, orderBy: [{ date: "asc" }, { id: "asc" }] })).filter(
        (t) => tripCents(t) !== null && !isLocked(t.date, lockedThrough)
      );
      const { inCode } = ownerOf(await entityTypeOf(tx));
      const owner = await tx.account.findFirst({ where: { code: inCode }, select: { id: true, code: true, name: true, isArchived: true } });
      if (!owner || owner.isArchived) throw new Refused(`Mileage is booked to ${inCode}${owner ? ` ${owner.name}, which is archived. Restore it` : ", which isn't on the chart. Add it"} first.`);
      const account = `${owner.code} ${owner.name}`;
      if (trips.length === 0) return { ok: true as const, trips: 0, cents: 0, entries: 0, account };
      const expense = await ownAccount(tx, VEHICLE);
      const months = new Map<number, Trip[]>();
      for (const t of trips) months.set(t.date.getUTCMonth(), [...(months.get(t.date.getUTCMonth()) ?? []), t]);
      let total = 0;
      for (const list of months.values()) {
        const cents = list.reduce((s, t) => s + tripCents(t)!, 0);
        const { date } = list[list.length - 1];
        const miles = list.reduce((s, t) => s + t.milesTenths, 0);
        const entry = await createJournalEntry(
          {
            date,
            memo: `Mileage, ${formatMonthYear(date)}: ${list.length} ${list.length === 1 ? "trip" : "trips"}, ${formatMiles(miles)} miles at the IRS rate`,
            clientReference: `${MILEAGE_PREFIX}${list[0].id}`,
            lines: [
              { accountId: expense.id, debitCents: cents },
              { accountId: owner.id, creditCents: cents },
            ],
          },
          tx
        );
        await tx.mileageTrip.updateMany({ where: { id: { in: list.map((t) => t.id) } }, data: { journalEntryId: entry.id } });
        total += cents;
      }
      return { ok: true as const, trips: trips.length, cents: total, entries: months.size, account };
    }, { maxWait: 10_000, timeout: 30_000 });
  } catch (e) {
    return fail(e);
  }
}

/** Takes one booking off the books: its trips are kept, and can be changed and booked again. */
export async function undoBooking(db: WorkspaceDb, entryId: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      // By its trips, not its reference: an entry somebody named alike before that was reserved is theirs.
      const entry = await tx.journalEntry.findFirst({ where: { id: entryId, trips: { some: {} } }, select: { date: true, trips: { select: { date: true } } } });
      if (!entry) throw new Refused("That booking is no longer here.");
      const lockedThrough = await booksLockedThrough(tx);
      // Closed partway through its month, the trips before that couldn't be booked again.
      if ([entry, ...entry.trips].some((d) => isLocked(d.date, lockedThrough))) throw new Refused(lockedMessage(lockedThrough!));
      // Its trips let go of it as it goes (ON DELETE SET NULL).
      await tx.journalEntry.deleteMany({ where: { id: entryId } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

// ── Reading ─────────────────────────────────────────────────────────────────

type MileageYear = {
  year: number;
  kind: MileageKind;
  /** The account an owner's own money goes to, where the miles are booked. */
  ownerCode: string;
  trips: Array<Trip & { cents: number | null }>;
  milesTenths: number;
  /** All of it: what is booked, and what isn't. */
  cents: number;
  /** In the books already, as an expense. */
  bookedCents: number;
  notBookedCents: number;
  /** Of what isn't booked, what can't be: its day is in the closed period. */
  closedCents: number;
  /** Trips on days the IRS's rate isn't known for yet. */
  withoutRate: number;
  bookings: Array<{ id: string; date: Date; trips: number; milesTenths: number; cents: number; closed: boolean }>;
  /** Fuel and other vehicle costs of the year, filed beside it: the standard rate covers them already. */
  otherVehicleCents: number;
};

/**
 * A calendar year's mileage, as a tax return has it whatever the fiscal year.
 * For a tax report: `bookedCents` is in the profit and loss already, so it is
 * `notBookedCents` that is still to be added.
 */
export async function mileageDeduction(db: TenantDb, year: number): Promise<MileageYear> {
  const [rows, entityType, lockedThrough, statement, expenses] = await Promise.all([
    db.mileageTrip.findMany({ where: { date: inYear(year) }, select: TRIP_SELECT, orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }] }),
    entityTypeOf(db),
    booksLockedThrough(db, { view: true }),
    statementEntries(db),
    db.account.findMany({ where: { type: "EXPENSE" }, select: { id: true, name: true, taxLine: true } }),
  ]);
  const trips = rows.map((t) => ({ ...t, cents: tripCents(t) }));
  const total = (list: typeof trips) => list.reduce((s, t) => s + (t.cents ?? 0), 0);
  const free = trips.filter((t) => !t.journalEntryId);
  const entryIds = [...new Set(trips.flatMap((t) => t.journalEntryId ?? []))];
  const [entries, vehicle] = await Promise.all([
    entryIds.length === 0
      ? []
      : db.journalEntry.findMany({ where: { id: { in: entryIds } }, orderBy: { date: "desc" }, select: { id: true, date: true, lines: { select: { debitCents: true } } } }),
    db.journalLine.aggregate({
      where: {
        // A chart brought over from elsewhere has no tax lines: by name then.
        accountId: { in: expenses.filter((a) => a.taxLine === "car_truck" || (!a.taxLine && VEHICLE.like.test(a.name))).map((a) => a.id) },
        journalEntry: { AND: [statement, { date: inYear(year), trips: { none: {} } }] },
      },
      _sum: { debitCents: true, creditCents: true },
    }),
  ]);
  const bookings = entries.map((e) => {
    const its = trips.filter((t) => t.journalEntryId === e.id);
    return {
      id: e.id,
      date: e.date,
      trips: its.length,
      milesTenths: its.reduce((s, t) => s + t.milesTenths, 0),
      cents: e.lines.reduce((s, l) => s + l.debitCents, 0),
      closed: [e, ...its].some((d) => isLocked(d.date, lockedThrough)),
    };
  });
  const bookedCents = bookings.reduce((s, b) => s + b.cents, 0);
  const notBookedCents = total(free);
  const { kind, inCode } = ownerOf(entityType);
  return {
    year,
    kind,
    ownerCode: inCode,
    trips,
    milesTenths: trips.reduce((s, t) => s + t.milesTenths, 0),
    cents: bookedCents + notBookedCents,
    bookedCents,
    notBookedCents,
    closedCents: total(free.filter((t) => isLocked(t.date, lockedThrough))),
    withoutRate: trips.filter((t) => t.cents === null).length,
    bookings,
    otherVehicleCents: Number(vehicle._sum.debitCents ?? 0) - Number(vehicle._sum.creditCents ?? 0),
  };
}

/**
 * The year's mileage that isn't in the books: `notBookedCents` of
 * mileageDeduction, for a figure that needs that alone and none of the rest it
 * reads.
 */
export async function mileageNotBooked(db: TenantDb, year: number): Promise<number> {
  const free = await db.mileageTrip.findMany({ where: { date: inYear(year), journalEntryId: null }, select: { date: true, milesTenths: true } });
  return free.reduce((s, t) => s + (tripCents(t) ?? 0), 0);
}

/** The years there are trips in, newest first, with this one. */
export async function mileageYears(db: TenantDb, today: Date): Promise<number[]> {
  const first = await db.mileageTrip.findFirst({ orderBy: { date: "asc" }, select: { date: true } });
  const current = today.getUTCFullYear();
  const from = Math.min(first?.date.getUTCFullYear() ?? current, current - 1);
  return Array.from({ length: current - from + 1 }, (_, i) => current - i);
}

/** For the activity log. */
export const tripLabel = (t: Pick<TripInput, "date" | "toPlace" | "milesTenths">) => `${formatDate(t.date)}, ${t.toPlace}, ${formatMiles(t.milesTenths)} miles`;
