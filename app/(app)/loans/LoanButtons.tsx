"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Pencil, Split, Trash2 } from "lucide-react";
import { toast } from "sonner";
import ConfirmButton from "@/components/ConfirmButton";
import FormDialog, { TextField } from "@/components/FormDialog";
import { Button } from "@/components/ui/button";
import { dollarsInput, formatUSD, parseMoneyInput } from "@/lib/money";
import { removeLoan, setInterest, splitPayments } from "./actions";

export function SplitPaymentsButton({ loanId, count }: { loanId: string; count: number }) {
  return (
    <ConfirmButton
      action={() => splitPayments(loanId)}
      done="Split."
      confirm={{
        title: `Split ${count} ${count === 1 ? "payment" : "payments"}?`,
        description: "Each is booked as principal and interest, by the loan's terms. A payment's interest can be changed afterwards.",
        yes: count === 1 ? "Split it" : "Split them",
      }}
    >
      <Split />
      Split {count} {count === 1 ? "payment" : "payments"}
    </ConfirmButton>
  );
}

export function RemoveLoanButton({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  return (
    <ConfirmButton
      variant="outline"
      action={() => removeLoan(id)}
      done={`Removed ${name}.`}
      onDone={() => router.push("/loans")}
      confirm={{
        title: `Remove ${name}?`,
        description: "Its terms and schedule go. Nothing booked changes: its account stays, and its payments keep the split they have. Later payments won't be split.",
        yes: "Remove loan",
        no: "Keep it",
        destructive: true,
      }}
    >
      <Trash2 />
      Remove
    </ConfirmButton>
  );
}

/** How much of one payment was interest: the lender's figure over ours. */
export function InterestButton({
  loanId,
  transactionId,
  amountCents,
  interestCents,
  date,
}: {
  loanId: string;
  transactionId: string;
  amountCents: number;
  interestCents: number;
  date: string;
}) {
  const seed = () => dollarsInput(interestCents);
  const [value, setValue] = useState(seed);
  const [tried, setTried] = useState(false);
  const cents = parseMoneyInput(value);
  const good = cents !== null && cents <= amountCents;
  return (
    <FormDialog
      trigger={
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`Change the interest in the payment of ${date}`}>
          <Pencil />
        </Button>
      }
      title="Interest in this payment"
      description={`${formatUSD(amountCents)} paid ${date}. Use the lender's figure if you have it. 0 makes all of it principal.`}
      submitLabel="Book the split"
      onOpen={() => {
        setValue(seed());
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (!good) return null;
        return async () => {
          const r = await setInterest({ loanId, transactionId, interestCents: cents });
          if (r.ok) toast.success(r.message);
          return r;
        };
      }}
    >
      <TextField
        label="Interest"
        required
        value={value}
        onChange={setValue}
        numeric
        error={tried && !good ? `An amount from 0 to ${formatUSD(amountCents)}.` : null}
        hint={good ? `${formatUSD(amountCents - cents)} comes off the loan.` : undefined}
      />
    </FormDialog>
  );
}
