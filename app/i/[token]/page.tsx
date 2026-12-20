import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { Download, ExternalLink } from "lucide-react";
import { ByEmptySpaces, Logo } from "@/components/Brand";
import InvoiceDocument from "@/components/invoices/InvoiceDocument";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { BRAND } from "@/lib/brand";
import { mayOpenInvoice, openInvoiceLink } from "@/lib/invoiceLinks";
import { clientIp } from "@/lib/oauthHttp";

export const dynamic = "force-dynamic";
// The title names nothing: a link preview or a browser's history shouldn't say whose invoice it is.
// No referrer: the payment site it links to mustn't be handed this page's address.
export const metadata = { title: "Invoice", robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * An invoice as the customer it was sent to opens it, signed in to nothing:
 * the link's token is the authority (lib/invoiceLinks.ts). Shows that one
 * invoice, and no way to anything else of the company's.
 */
export default async function PublicInvoicePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!mayOpenInvoice(clientIp({ headers: await headers() }))) {
    return (
      <main className="flex min-h-screen items-center justify-center p-6 text-sm">
        <h1>Too many invoices opened from here. Wait ten minutes, then reload.</h1>
      </main>
    );
  }
  const invoice = await openInvoiceLink(token);
  if (!invoice) notFound();
  const owed = invoice.state === "open" || invoice.state === "part" || invoice.state === "overdue";

  return (
    <main className="min-h-screen bg-muted/50 px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-3xl space-y-4">
        {invoice.state === "void" && (
          <p role="note" className="rounded-md border bg-card px-4 py-3 text-sm">
            {invoice.company} called this invoice off. There is nothing to pay.
          </p>
        )}
        {owed && invoice.paymentUrl && (
          <Card className="flex-row flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-8">
            <p className="min-w-0 flex-1 basis-60 text-sm text-muted-foreground">
              Opens <span className="font-medium break-all text-foreground">{new URL(invoice.paymentUrl).hostname}</span>, a page{" "}
              {invoice.company} chose. {BRAND.name} takes no payments: make sure you know who you are paying.
            </p>
            <Button asChild>
              <a href={invoice.paymentUrl} target="_blank" rel="noopener noreferrer nofollow">
                Pay this invoice
                <ExternalLink />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </Button>
          </Card>
        )}
        <Card className="gap-0 py-0">
          <InvoiceDocument invoice={invoice} heading="h1" />
        </Card>
        <div className="flex justify-end">
          <Button asChild variant="outline" size="sm">
            <a href={`/i/${token}/pdf`} download>
              <Download />
              Download PDF
            </a>
          </Button>
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-3 px-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-2">
            <Logo className="h-4" /> keeps {invoice.company}&rsquo;s books. Questions about this invoice go to them.
          </span>
          <ByEmptySpaces />
        </footer>
      </div>
    </main>
  );
}
