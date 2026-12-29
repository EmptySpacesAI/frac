"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert, Trash2 } from "lucide-react";
import { announce } from "@/components/Announcer";
import ConfirmButton from "@/components/ConfirmButton";
import DatePicker from "@/components/DatePicker";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { dollarsInput, parseMoneyInput } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { attachReceipt, describeReceipt, removeReceipt } from "../actions";

/** What the receipt says: typed, never read off the photo. Saving it looks for the transaction again. */
export function ReceiptDetails({ id, amountCents, date, searched }: { id: string; amountCents: number | null; date: string; searched: boolean }) {
  const router = useRouter();
  const [amount, setAmount] = useState(amountCents === null ? "" : dollarsInput(amountCents));
  const [day, setDay] = useState(date);
  const [error, setError] = useState<string | null>(null);
  // The amount as typed can't be read: said under the field, which takes focus.
  const [badAmount, setBadAmount] = useState<string | null>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  const [pending, start] = useTransition();

  function submit() {
    if (pending) return;
    const cents = amount.trim() ? parseMoneyInput(amount) : null;
    setError(null);
    if (amount.trim() && !cents) {
      setBadAmount("Enter an amount like 1,234.50.");
      amountInput.current?.focus();
      return;
    }
    setBadAmount(null);
    start(async () => {
      const r = await runAction(() => describeReceipt({ id, amountCents: cents, date: day || null }), { quiet: true });
      if (!r.ok) return setError(r.error);
      // The list beside this changes without a word of its own.
      announce(cents !== null || day ? "Looked again. The transactions that fit are listed." : "Saved.");
      // A name looked for is left behind: what was typed here is what to go by now.
      if (searched) router.replace(`/receipts/${id}`);
    });
  }

  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field>
          <FieldLabel htmlFor="receipt-amount">Total</FieldLabel>
          <InputGroup>
            <InputGroupAddon>$</InputGroupAddon>
            <InputGroupInput
              ref={amountInput}
              id="receipt-amount"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-invalid={badAmount ? true : undefined}
              aria-describedby={badAmount ? "receipt-amount-error" : undefined}
            />
          </InputGroup>
          {badAmount && <FieldError id="receipt-amount-error">{badAmount}</FieldError>}
        </Field>
        <Field>
          <FieldLabel htmlFor="receipt-date">Date on it</FieldLabel>
          <DatePicker id="receipt-date" value={day} onChange={setDay} aria-label="Date on it" />
        </Field>
      </div>
      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button type="submit" className="w-full" aria-disabled={pending}>
        {pending && <Spinner />}
        {pending ? "Looking…" : "Find its transaction"}
      </Button>
    </form>
  );
}

export function AttachButton({ receiptId, transactionId, label }: { receiptId: string; transactionId: string; label: string }) {
  return (
    <ConfirmButton action={() => attachReceipt({ receiptId, transactionId })} variant="outline" size="sm" aria-label={`Attach to ${label}`} done="Attached.">
      Attach
    </ConfirmButton>
  );
}

export function DeleteReceiptButton({ id }: { id: string }) {
  return (
    <ConfirmButton
      action={() => removeReceipt(id)}
      confirm={{ title: "Delete this receipt?", description: "The file is deleted. Nothing in your books changes.", yes: "Delete", destructive: true }}
      variant="outline"
      done="Deleted."
    >
      <Trash2 />
      Delete
    </ConfirmButton>
  );
}
