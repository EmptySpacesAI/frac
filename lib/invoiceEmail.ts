import { deliver, inbox } from "@/lib/auth/email";
import { BRAND } from "@/lib/brand";
import type { WorkspaceDb } from "@/lib/db";
import { invoiceLinkToken, invoicePath, makeInvoiceLink, revokeInvoiceLink } from "@/lib/invoiceLinks";
import { formatUSD } from "@/lib/money";
import { DAY_MS, formatDate } from "@/lib/period";
import { Refused, fail } from "@/lib/result";
import { invoiceView } from "@/lib/invoices";
import { slidingWindow } from "@/lib/slidingWindow";

// Emails an invoice's link to its customer, from Frac's own address. Anyone
// can open an account and type any address, so the mail is built to be useless
// for anything else: it says nothing the sender wrote. Not the company's
// name, not a note, not a line of the invoice, since a company called "Your
// account is locked, call 555-0100" would be Frac sending that sentence. It
// names the sender by the one thing about them that is checked, the address
// they signed in with, and gives the amount, the due date and the number if
// it is a plain one. Its only link is the invoice's own page here. Replies go
// to the sender.

/** Whether invoices can be emailed from here. Without a key the link and the PDF still work. */
export function canEmailInvoices(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

const INVOICE_EMAILS_PER_DAY = 25;
// On top of the company's own limit, which is kept in the database: one inbox
// can't be flooded from several companies, nor every sign-in email's
// reputation spent by a hundred new ones.
const perInbox = slidingWindow(3, DAY_MS);
const perSender = slidingWindow(40, DAY_MS);
const everyone = slidingWindow(200, 3_600_000);

/**
 * An address as the mail may print it, or null: words its owner picked, so a
 * long or strung-together one ("me@call-us-on-555-0100.example") goes unnamed,
 * and its +tag is dropped.
 */
function plainAddress(email: string): string | null {
  const m = /^([a-z0-9]+(?:[._-][a-z0-9]+){0,2})(?:\+[^@]*)?@([a-z0-9]+(?:-[a-z0-9]+)?(?:\.[a-z0-9]+(?:-[a-z0-9]+)?){1,3})$/i.exec(email);
  return m && m[1].length <= 30 && m[2].length <= 40 ? `${m[1]}@${m[2]}` : null;
}

/** "INV-0012" reads as a number; "CALL-5550100" would be a message. */
const plainNumber = (n: string | null) => (n && /^(?:(?:INV|IN|NO|[A-Z])[-#/]?)?\d{1,8}$/i.test(n) ? n : null);

/** Counts one email against the company's day, or says the day is spent. In the database: a restart forgets nothing. */
async function takeFromDay(db: WorkspaceDb): Promise<boolean> {
  // UTC's day, not the company's: a time zone is a setting, and changing it would start the count again.
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  await db.$executeRaw`INSERT INTO "InvoiceSettings" ("workspaceId") VALUES (current_workspace_id()) ON CONFLICT DO NOTHING`;
  const n = await db.$executeRaw`
    UPDATE "InvoiceSettings"
    SET "emailCount" = CASE WHEN "emailDay" = ${today} THEN "emailCount" + 1 ELSE 1 END, "emailDay" = ${today}
    WHERE "workspaceId" = current_workspace_id()
      AND ("emailDay" IS DISTINCT FROM ${today} OR "emailCount" < ${INVOICE_EMAILS_PER_DAY})`;
  return n > 0;
}

/** `madeLink`: the invoice had no link until this made one, which the caller records as it would one made by hand. */
export async function emailInvoice(
  db: WorkspaceDb,
  invoiceId: string,
  sender: { userId: string; email: string },
  origin: string
): Promise<{ ok: true; to: string; madeLink: boolean } | { ok: false; error: string }> {
  try {
    if (!canEmailInvoices()) throw new Refused("This server can't send email. Copy the invoice's link, or download the PDF, and send it yourself.");
    const invoice = await db.invoice.findUnique({ where: { id: invoiceId }, select: { status: true, customer: { select: { email: true } } } });
    if (!invoice) throw new Refused("Invoice not found.");
    if (invoice.status !== "ISSUED") throw new Refused(invoice.status === "VOID" ? "It's void." : "Issue it before sending it.");
    const to = invoice.customer.email;
    if (!to) throw new Refused("This customer has no email address. Add one under Customers, or copy the invoice's link and send it yourself.");
    const view = await invoiceView(db, invoiceId, "");
    if (!view) throw new Refused("Invoice not found.");

    if (!perSender.take(sender.userId)) throw new Refused("You've sent as many invoices as one person may today. Copy the link and send it yourself, or wait until tomorrow.");
    if (!perInbox.take(inbox(to))) {
      perSender.refund(sender.userId);
      throw new Refused("That address has been sent three invoices today, which is the most it may be. Copy the link and send it yourself.");
    }
    // The server's hour before the company's day, which is written down and can't be given back.
    const crowded = !everyone.take("all");
    const spent = !crowded && !(await takeFromDay(db));
    if (spent) everyone.refund("all");
    if (spent || crowded) {
      perSender.refund(sender.userId);
      perInbox.refund(inbox(to));
      throw new Refused(
        spent
          ? `This company has sent ${INVOICE_EMAILS_PER_DAY} invoices today, which is the most it may. Copy the link and send it yourself, or wait until tomorrow.`
          : "Too many invoices are going out right now. Try again in an hour, or copy the link and send it yourself."
      );
    }
    // Only now, with every limit passed: a refused email mustn't leave a live
    // link nobody was told of, nor bring back one that was taken back.
    const madeLink = (await invoiceLinkToken(db, invoiceId)) === null;
    const made = await makeInvoiceLink(db, invoiceId);
    if (!made.ok) throw new Refused(made.error);
    const { token } = made;
    if (!token) throw new Refused("Issue it before sending it.");
    const who = plainAddress(sender.email);
    const number = plainNumber(view.number);
    const open = view.totalCents - view.paidCents;
    try {
      await deliver({
        to,
        replyTo: sender.email,
        subject: number ? `Invoice ${number} for ${formatUSD(view.totalCents)}` : `An invoice for ${formatUSD(view.totalCents)}`,
        action: "View the invoice",
        url: `${origin}${invoicePath(token)}`,
        lines: [
          `${who ?? "Someone"} sent you an invoice for ${formatUSD(view.totalCents)}${number ? `, number ${number}` : ""}. ` +
            (open <= 0 ? "It is paid in full." : `${open < view.totalCents ? `${formatUSD(open)} of it is still owed, ` : "It is "}due ${formatDate(view.dueDate)}.`),
          `${who ? `Replies to this email go to ${who}.` : "Replies to this email go to the sender."} ${BRAND.name} is the bookkeeping software they use: it sends this for them and takes no payments.`,
          `If you weren't expecting an invoice, or don't know ${who ?? "who this is"}, don't pay it.`,
        ],
      });
    } catch (e) {
      // Nothing reached the inbox, so its count goes back. The company's and
      // the sender's stay spent: refused addresses mustn't be free to try.
      perInbox.refund(inbox(to));
      console.error("[invoices] not emailed:", e instanceof Error ? e.message : e);
      // The link was made for this email alone, and nobody has it.
      if (madeLink && !(await revokeInvoiceLink(db, invoiceId)).ok) console.error("[invoices] unsent link not taken back");
      throw new Refused("The email didn't go out. Try again in a few minutes, or copy the link and send it yourself.");
    }
    // The email is out. Failing to write down when mustn't say it isn't, or it is sent again.
    await db.invoice
      .update({ where: { id: invoiceId }, data: { emailedAt: new Date() }, select: { id: true } })
      .catch((e) => console.error("[invoices] emailed, but the time wasn't recorded:", e));
    return { ok: true, to, madeLink };
  } catch (e) {
    return fail(e);
  }
}
