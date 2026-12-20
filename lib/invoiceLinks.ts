import { randomBytes } from "node:crypto";
import { systemDb, workspaceDb, type WorkspaceDb } from "@/lib/db";
import { slidingWindow } from "@/lib/slidingWindow";
import { invoiceView, type InvoiceView } from "@/lib/invoices";

// The link a customer opens an invoice with, signed in to nothing. The token
// is the authority: 256 random bits, one per invoice, deleted to take the link
// back. It names one company and one invoice (InvoiceLink, whose composite
// foreign key can't point one company's link at another's invoice), and what
// it opens is InvoiceView: what the invoice says, and nothing of the books,
// the ids or the other invoices behind it.

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

// Guessing a token is hopeless; this keeps a script from using the page to
// work the database (or wake it). Counted by who asks, as the load balancer
// saw them, and for everyone together when nothing says.
const perVisitor = slidingWindow(120, 600_000);
const unknownVisitors = slidingWindow(600, 600_000);

export function mayOpenInvoice(ip: string | null): boolean {
  return ip ? perVisitor.take(ip) : unknownVisitors.take("all");
}

export const invoicePath = (token: string) => `/i/${token}`;

/** The invoice's link, made if it has none. Null for a draft, or an invoice that isn't this company's. */
export async function makeInvoiceLink(db: WorkspaceDb, invoiceId: string): Promise<string | null> {
  const invoice = await db.invoice.findUnique({ where: { id: invoiceId }, select: { status: true } });
  if (!invoice || invoice.status === "DRAFT") return null;
  const link = await systemDb.invoiceLink.upsert({
    where: { workspaceId_invoiceId: { workspaceId: db.workspaceId, invoiceId } },
    update: {},
    create: { token: randomBytes(32).toString("base64url"), workspaceId: db.workspaceId, invoiceId },
    select: { token: true },
  });
  return link.token;
}

export async function invoiceLinkToken(db: WorkspaceDb, invoiceId: string): Promise<string | null> {
  const link = await systemDb.invoiceLink.findUnique({
    where: { workspaceId_invoiceId: { workspaceId: db.workspaceId, invoiceId } },
    select: { token: true },
  });
  return link?.token ?? null;
}

/** Takes the link back: whoever has it sees nothing from now on. A new one is a different link. */
export async function revokeInvoiceLink(db: WorkspaceDb, invoiceId: string): Promise<boolean> {
  return (await systemDb.invoiceLink.deleteMany({ where: { workspaceId: db.workspaceId, invoiceId } })).count > 0;
}

/** The one invoice a token opens, or null. */
export async function openInvoiceLink(token: string): Promise<InvoiceView | null> {
  if (!TOKEN.test(token)) return null;
  const link = await systemDb.invoiceLink.findUnique({
    where: { token },
    select: { workspaceId: true, invoiceId: true, workspace: { select: { name: true } } },
  });
  if (!link) return null;
  const view = await invoiceView(workspaceDb(link.workspaceId), link.invoiceId, link.workspace.name);
  return view && view.state !== "draft" ? view : null;
}
