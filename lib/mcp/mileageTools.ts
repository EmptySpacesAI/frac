import { z } from "zod";
import { companyToday } from "@/lib/companyClock";
import { bookMileage, mileageDeduction, saveTrips } from "@/lib/mileage";
import { FIRST_RATE_DAY } from "@/lib/mileageRates";
import { formatDate } from "@/lib/period";
import { Day, day, parseDay, unchanged, unwrap, usd, type McpContext, type Registrar } from "./shared";

// The mileage log over MCP: the lib/mileage.ts the Mileage page calls.

const Year = () => z.number().int().min(2000).max(2100);

export function registerMileageTools(tool: Registrar, { db }: McpContext) {
  tool(
    "list_mileage",
    {
      title: "List mileage",
      status: ["Reading the mileage log…", "Mileage ready"],
      description:
        "A calendar year's business trips in someone's own car, at the IRS's standard rate for each day, with the total, " +
        "what is booked and what isn't. kind says what it is for this kind of business: DEDUCTION (the owner's or the " +
        "partnership's), or REIMBURSEMENT (a corporation deducts what it pays back). An amount of null is a day whose " +
        "rate isn't known here yet.",
      input: { year: Year().optional().describe("Defaults to this year.") },
      kind: "read",
    },
    async ({ year }) => {
      const m = await mileageDeduction(db, year ?? (await companyToday(db)).getUTCFullYear());
      return {
        year: m.year,
        kind: m.kind,
        miles: m.milesTenths / 10,
        amount: usd(m.cents),
        booked: usd(m.bookedCents),
        not_booked: usd(m.notBookedCents),
        in_closed_period: usd(m.closedCents),
        trips: m.trips.map((t) => ({
          trip_id: t.id,
          date: day(t.date),
          purpose: t.purpose,
          from: t.fromPlace,
          to: t.toPlace,
          miles: t.milesTenths / 10,
          amount: t.cents === null ? null : usd(t.cents),
          booked: t.journalEntryId !== null,
        })),
      };
    }
  );

  tool(
    "add_trips",
    {
      title: "Log business trips",
      status: ["Logging the trips…", "Trips logged"],
      description:
        "Adds business trips in someone's own car to the mileage log, all or none. Driving between home and a regular " +
        `workplace doesn't count. From ${formatDate(FIRST_RATE_DAY)} on. A trip already there with the same day, purpose, ` +
        "places and miles is left out, so a repeated call adds nothing. This books nothing: book_mileage does.",
      input: {
        trips: z
          .array(
            z.object({
              date: Day(),
              purpose: z.string().min(1).max(200).describe("What the trip was for."),
              from: z.string().min(1).max(120),
              to: z.string().min(1).max(120),
              miles: z.number().min(0.1).max(9_999.9).describe("To a tenth. There and back, if both were driven."),
            })
          )
          .min(1)
          .max(200),
      },
      kind: "write",
      idempotent: true,
    },
    async ({ trips }) => {
      const asked = trips.map((t) => ({ date: parseDay(t.date), purpose: t.purpose, fromPlace: t.from, toPlace: t.to, milesTenths: Math.round(t.miles * 10) }));
      const r = unwrap(await saveTrips(db, asked, undefined, new Date(), { skipSame: true }));
      const out = { added: r.ids.length, already_there: asked.length - r.ids.length };
      return r.ids.length > 0 ? out : unchanged(out);
    }
  );

  tool(
    "book_mileage",
    {
      title: "Book mileage",
      status: ["Booking the mileage…", "Mileage booked"],
      description:
        "Books a year's logged trips that aren't booked yet, one entry a month: the vehicle expense, from the owner's " +
        "contributions, or for a corporation from what it owes its shareholders. Calling it again books nothing more. " +
        "Ask first whether the car's actual costs (fuel, insurance, depreciation) are claimed instead: for one car it is " +
        "one or the other.",
      input: { year: Year() },
      kind: "write",
      idempotent: true,
    },
    async ({ year }) => {
      const { ok: _, ...r } = unwrap(await bookMileage(db, year));
      const out = { trips: r.trips, amount: usd(r.cents), entries: r.entries, credited_to: r.account };
      return r.trips > 0 ? out : unchanged(out);
    }
  );
}
