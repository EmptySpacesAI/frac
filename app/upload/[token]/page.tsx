import { fileMb } from "@/lib/fileLimit";
import Brand, { ByEmptySpaces } from "@/components/Brand";
import { CircleAlert } from "lucide-react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { workspaceDb } from "@/lib/db";
import { formatDate } from "@/lib/period";
import { formatUSD } from "@/lib/money";
import { displayCents } from "@/lib/feedSigns";
import { single } from "@/lib/searchParams";
import { readUploadToken } from "@/lib/uploadLinks";
import FileField from "./FileField";

export const dynamic = "force-dynamic";
export const metadata = { title: "Attach a file", robots: { index: false } };

type SP = Promise<{ done?: string | string[]; error?: string | string[] }>;

const ERRORS: Record<string, string> = {
  size: `That file is over ${fileMb(10)} MB.`,
  file: "Pick a PDF, PNG, JPEG or WebP to attach.",
  link: "That link has lapsed or isn't one of ours — ask for a new one.",
  attach: `That file couldn't be attached. Pick a PDF, PNG, JPEG or WebP under ${fileMb(10)} MB, or ask for a new link.`,
};

// Where an assistant sends someone to attach a receipt it can't carry itself
// (lib/uploadLinks.ts, S73). The link is the authority: no sign-in. A plain
// form, so it works on a phone with nothing but a file picker.
export default async function UploadPage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: SP }) {
  const [{ token }, sp] = await Promise.all([params, searchParams.then(single)]);
  const claim = await readUploadToken(token);
  const txn = claim.ok
    ? await workspaceDb(claim.workspaceId).transaction.findUnique({
        where: { id: claim.transactionId },
        select: { date: true, description: true, amountCents: true, source: true },
      })
    : null;
  // Only our own codes: the page needs no sign-in, so free text from the
  // query string would be someone else's words shown on our domain. After an
  // upload the link is spent (R-L15): that is the success, not an error.
  const error =
    sp.done === "1"
      ? null
      : !claim.ok
        ? claim.error
        : sp.error && Object.hasOwn(ERRORS, sp.error)
          ? ERRORS[sp.error]
          : !txn
            ? "That transaction is gone."
            : null;

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-muted/50 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-4">
            <Brand />
          </div>
          <CardTitle className="text-lg">
            <h1>Attach a file</h1>
          </CardTitle>
          {txn && (
            <CardDescription>
              To {txn.description} · {formatDate(txn.date)} ·{" "}
              <span className="font-mono">{formatUSD(displayCents(txn.source, txn.amountCents), { signed: true })}</span>
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {sp.done === "1" && (
            <p role="status">Attached. You can close this page; for another file, ask the assistant for a new link.</p>
          )}
          {/* As the app's other refusals look, and read with the file field (R-L93). */}
          {error && (
            <Alert variant="destructive" id="upload-error">
              <CircleAlert />
              <AlertTitle className="wrap-break-word">{error}</AlertTitle>
            </Alert>
          )}
          {claim.ok && txn && (
            <form action={`/api/documents/upload/${token}`} method="post" encType="multipart/form-data" className="space-y-3">
              {/* What is taken is said before a file is picked, not only after one is refused. */}
              <div className="space-y-1.5">
                <label htmlFor="upload-file" className="block font-medium">
                  File
                </label>
                <FileField
                  id="upload-file"
                  name="file"
                  accept="application/pdf,image/png,image/jpeg,image/webp"
                  required
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? "upload-hint upload-error" : "upload-hint"}
                  className="block w-full text-sm"
                />
                <p id="upload-hint" className="text-xs text-muted-foreground">
                  A PDF, PNG, JPEG or WebP, up to {fileMb(10)} MB.
                </p>
              </div>
              <Button type="submit" className="w-full">
                Attach
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
      <ByEmptySpaces />
    </main>
  );
}
