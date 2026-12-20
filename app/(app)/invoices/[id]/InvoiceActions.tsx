"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Ban, Link2, Mail, Send, Trash2 } from "lucide-react";
import { toast } from "sonner";
import ConfirmButton from "@/components/ConfirmButton";
import CopyButton from "@/components/CopyButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { DocumentState } from "@/lib/documentMath";
import { runAction } from "@/lib/runAction";
import { deleteDraft, emailLink, issueInvoice, makeLink, revokeLink, voidInvoice } from "../actions";

/** What can be done with the whole invoice: issue it, share it, send it, call it off. */
export default function InvoiceActions({
  id,
  state,
  hasPayments,
  closed,
  linkUrl,
  email,
}: {
  id: string;
  state: DocumentState;
  hasPayments: boolean;
  closed: boolean;
  linkUrl: string | null;
  /** Null when this server has no mail set up. */
  email: { to: string | null; sent: boolean } | null;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  if (state === "draft") {
    return (
      <>
        <ConfirmButton
          action={() => deleteDraft(id)}
          confirm={{
            title: "Delete this draft?",
            description: "Nobody has seen it, and it has no number. This can't be undone.",
            yes: "Delete draft", destructive: true,
          }}
          variant="outline"
          aria-label="Delete draft"
          done="Draft deleted."
          onDone={() => router.push("/invoices")}
        >
          <Trash2 />
        </ConfirmButton>
        <Button
          type="button"
          aria-disabled={pending}
          onClick={() =>
            !pending &&
            start(async () => {
              const r = await runAction(() => issueInvoice(id));
              if (r.ok) toast.success(`Issued as ${r.number}`);
            })
          }
        >
          {pending ? <Spinner /> : <Send />}
          Issue invoice
        </Button>
      </>
    );
  }
  return (
    <>
      {state !== "void" && !hasPayments && (
        <ConfirmButton
          action={() => voidInvoice(id)}
          confirm={{
            title: "Void this invoice?",
            description: closed
              ? "It is dated in a closed period, so on the accrual reports it comes off today rather than on its own day. It keeps its number, and the customer's link says it was called off."
              : "It keeps its number and counts for nothing. The customer's link says it was called off.",
            yes: "Void invoice", destructive: true,
          }}
          variant="outline"
          done="Invoice voided."
        >
          <Ban />
          Void
        </ConfirmButton>
      )}
      <ShareLink id={id} url={linkUrl} />
      {email && state !== "void" && (
        <ConfirmButton
          action={() => emailLink(id)}
          confirm={{
            title: email.sent ? "Send it again?" : "Email this invoice?",
            description: email.to
              ? `${email.to} gets a short email with the amount, the due date and a link to the invoice. The words are the same for everyone, and replies come to you.`
              : "This customer has no email address. Add one under Customers, or copy the link and send it yourself.",
            yes: "Send",
          }}
          variant="default"
          done={`Sent to ${email.to}.`}
        >
          <Mail />
          {email.sent ? "Email again" : "Email it"}
        </ConfirmButton>
      )}
    </>
  );
}

function ShareLink({ id, url }: { id: string; url: string | null }) {
  const [pending, start] = useTransition();
  // Made just now, before the page's own refresh brings it.
  const [made, setMade] = useState<string | null>(null);
  const shown = url ?? made;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          <Link2 />
          Link
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>The customer&rsquo;s link</DialogTitle>
          <DialogDescription>
            Anyone who has it can open this one invoice, without signing in. Nothing else of yours can be reached from it.
          </DialogDescription>
        </DialogHeader>
        {shown ? (
          <>
            <div className="flex gap-2">
              <Input readOnly value={shown} aria-label="Link to the invoice" onFocus={(e) => e.target.select()} className="font-mono text-xs" />
              <CopyButton text={shown} label="Copy the link" />
            </div>
            <div className="flex justify-between gap-2">
              <Button asChild variant="outline" size="sm">
                <a href={shown} target="_blank" rel="noopener noreferrer">
                  See it as they do
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              </Button>
              <ConfirmButton
                action={() => revokeLink(id)}
                confirm={{
                  title: "Take this link back?",
                  description: "Whoever has it can't open the invoice any more, one already emailed included. You can make a new one.",
                  yes: "Take it back", destructive: true,
                }}
                size="sm"
                variant="ghost"
                done="Link taken back."
                onDone={() => setMade(null)}
              >
                Take it back
              </ConfirmButton>
            </div>
          </>
        ) : (
          <Button
            type="button"
            aria-disabled={pending}
            onClick={() =>
              !pending &&
              start(async () => {
                const r = await runAction(() => makeLink(id));
                if (r.ok) setMade(r.url);
              })
            }
          >
            {pending ? <Spinner /> : <Link2 />}
            Make a link
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}
