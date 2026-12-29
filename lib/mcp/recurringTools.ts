import { z } from "zod";
import { companyToday } from "@/lib/companyClock";
import { scheduleLabel } from "@/lib/recurrence";
import { bookOne, recurringStandings, skipOne } from "@/lib/recurring";
import { Day, day, parseDay, unwrap, usd, type McpContext, type Registrar } from "./shared";

// What is booked again and again, over MCP: the lib/recurring.ts the Recurring
// page calls. Writing one stays on the page, where the dates it comes to are shown.

export function registerRecurringTools(tool: Registrar, { db }: McpContext) {
  tool(
    "list_recurring",
    {
      title: "List recurring entries",
      status: ["Reading what recurs…", "Recurring entries ready"],
      description:
        "Transactions and journal entries the company books again and again (rent from a bank that isn't connected, a " +
        "month-end entry): how often, the next day, whether each books by itself, and the days that are due and not " +
        "booked, with why. One that waits for a person is booked or skipped with book_recurring. They are added and " +
        "changed on the Recurring page of the app.",
      input: {},
      kind: "read",
    },
    async () => ({
      recurring: (await recurringStandings(db, await companyToday(db))).map(({ recurring: r, ...s }) => ({
        recurring_id: r.id,
        name: r.name,
        books: r.direction === "OUT" ? "money out" : r.direction === "IN" ? "money in" : "journal entry",
        amount: usd(s.amountCents),
        lines: r.lines.map((l) => ({ account: `${l.account.code} ${l.account.name}`, ...(l.debitCents ? { debit: usd(l.debitCents) } : { credit: usd(l.creditCents) }) })),
        how_often: scheduleLabel(r),
        first_on: day(r.firstOn),
        last_on: r.lastOn && day(r.lastOn),
        next_on: s.next && day(s.next),
        books_by_itself: r.auto,
        due: s.due.map((d) => ({ date: day(d.date), ...(d.closed ? { waiting_for: "the books are closed on that day" } : d.inBooks ? { waiting_for: "a person: one like it is in the books already around that day, so skip it if that is this one" } : {}) })),
        ...(s.problem ? { problem: s.problem } : {}),
      })),
    })
  );

  tool(
    "book_recurring",
    {
      title: "Book or skip a recurring entry",
      status: ["Settling what was due…", "Recurring entry settled"],
      description:
        "Books one that is due, dated the day it was due, or with skip leaves it out of the books for good. Ask the " +
        "person before skipping. Once each: a day already booked or skipped is refused.",
      input: {
        recurring_id: z.string().min(1).describe("From list_recurring."),
        due_on: Day().describe("One of its due dates."),
        skip: z.boolean().optional().describe("true to leave it out of the books."),
      },
      kind: "write",
      destructive: true,
    },
    async ({ recurring_id, due_on, skip }) => {
      const on = parseDay(due_on);
      unwrap(await (skip ? skipOne : bookOne)(db, recurring_id, on));
      const settled = { [skip ? "skipped" : "booked"]: day(on) };
      // It is in the books by now. A failure reading what is left must not
      // say it isn't: that is an extra, and list_recurring has it.
      try {
        const [left] = await recurringStandings(db, await companyToday(db), recurring_id);
        return { ...settled, still_due: left.due.map((d) => day(d.date)) };
      } catch (e) {
        console.error("[mcp] book_recurring: reading what is still due:", e);
        return settled;
      }
    }
  );
}
