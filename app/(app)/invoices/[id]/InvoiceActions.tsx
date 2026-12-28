"use client";

import { useId, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Ban, Link2, Mail, Send, Trash2 } from "lucide-react";
import { announce } from "@/components/Announcer";
import ConfirmButton from "@/components/ConfirmButton";
import CopyButton from "@/components/CopyButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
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
        {/* It takes a number for good and can't be deleted after, so it asks first. Issued, this button goes: ConfirmButton sends focus on. */}
        <ConfirmButton
          action={() => issueInvoice(id)}
          confirm={{
            title: "Issue this invoice?",
            description: "It gets the next number and is owed from now on. Goods on it leave stock. An issued invoice can be changed or voided, but not deleted.",
            yes: "Issue invoice",
          }}
          variant="default"
          done="Invoice issued."
        >
          <Send />
          Issue invoice
        </ConfirmButton>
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
      {email && state !== "void" && email.to && (
        <ConfirmButton
          action={() => emailLink(id)}
          confirm={{
            title: email.sent ? "Send it again?" : "Email this invoice?",
            description: `${email.to} gets a short email with the amount, the due date and a link to the invoice. The words are the same for everyone, and replies come to you.`,
            yes: "Send",
          }}
          variant="default"
          done="Sent."
        >
          <Mail />
          {email.sent ? "Email again" : "Email it"}
        </ConfirmButton>
      )}
      {/* With nowhere to send it, the way on is the customer's address, not a Send that can only fail. */}
      {email && state !== "void" && !email.to && (
        <Button asChild variant="outline">
          <Link href="/invoices/customers">
            <Mail />
            Add their email to send it
          </Link>
        </Button>
      )}
    </>
  );
}

function ShareLink({ id, url }: { id: string; url: string | null }) {
  // Made just now, before the page's own refresh brings it.
  const [made, setMade] = useState<string | null>(null);
  // The page has it now, and from here on only the page says whether there is
  // one: kept, a link taken back in another tab would still show here.
  if (url && made) setMade(null);
  const shown = url ?? made;
  const linkId = useId();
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
              <Input id={linkId} readOnly value={shown} aria-label="Link to the invoice" onFocus={(e) => e.target.select()} className="font-mono text-xs" />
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
          <MakeLinkButton id={id} linkId={linkId} onMade={setMade} />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Its own component: made, the link takes this button's place, and focus goes to the link. */
function MakeLinkButton({ id, linkId, onMade }: { id: string; linkId: string; onMade: (url: string) => void }) {
  const [pending, start] = useTransition();
  const keep = useFocusFallback(() => document.getElementById(linkId));
  return (
    <Button
      ref={keep}
      type="button"
      aria-disabled={pending}
      onClick={() =>
        !pending &&
        start(async () => {
          const r = await runAction(() => makeLink(id));
          if (!r.ok) return;
          onMade(r.url);
          // The button is replaced by the link without a word.
          announce("Link made.");
        })
      }
    >
      {pending ? <Spinner /> : <Link2 />}
      {pending ? "Making…" : "Make a link"}
    </Button>
  );
}
