import { invoicePdfResponse } from "@/lib/invoicePdf";
import { mayOpenInvoice, openInvoiceLink } from "@/lib/invoiceLinks";
import { clientIp } from "@/lib/oauthHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const plain = (text: string, status: number) =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex, nofollow", "cache-control": "private, no-store" } });

/** The customer's link as a PDF: the same token, the same limit and the same one invoice as the page beside it. */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!mayOpenInvoice(clientIp(req))) return plain("Too many invoices opened from here. Wait ten minutes, then try again.", 429);
  const view = await openInvoiceLink(token);
  return view ? invoicePdfResponse(view) : plain("There is no invoice at this address.", 404);
}
