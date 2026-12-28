// Not "Invoice": the tab and the history say there is none here.
export const metadata = { title: "This invoice link doesn't work", robots: { index: false, follow: false } };

/** A link taken back, mistyped, or never made: the customer is told who can help, which isn't us. */
export default function InvoiceNotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-2 p-6 text-center text-sm">
      <h1 className="font-heading text-lg font-medium">This invoice link doesn&rsquo;t work</h1>
      <p className="max-w-sm text-muted-foreground">
        It may have been taken back, or copied without its end. Ask whoever sent you the invoice for a new one.
      </p>
    </main>
  );
}
