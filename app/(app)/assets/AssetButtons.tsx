"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarPlus, PackageMinus, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import ConfirmButton from "@/components/ConfirmButton";
import FormDialog, { DateField, TextField } from "@/components/FormDialog";
import { Button } from "@/components/ui/button";
import { formatUSD, parseMoneyInput } from "@/lib/money";
import { bookDepreciation, disposeAsset, removeAsset, undoDisposal } from "./actions";

export function BookDepreciationButton({ months }: { months: number }) {
  return (
    <ConfirmButton variant="outline" action={bookDepreciation} done="Booked.">
      <CalendarPlus />
      Book {months} {months === 1 ? "month" : "months"}
    </ConfirmButton>
  );
}

export function RemoveAssetButton({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  return (
    <ConfirmButton
      variant="outline"
      action={() => removeAsset(id)}
      done={`Removed ${name}.`}
      onDone={() => router.push("/assets")}
      confirm={{
        title: `Remove ${name}?`,
        description: "For something added by mistake: its depreciation entries go with it. If it was sold, traded in or scrapped, record that instead.",
        yes: "Remove asset",
        no: "Keep it",
        destructive: true,
      }}
    >
      <Trash2 />
      Remove
    </ConfirmButton>
  );
}

export function UndoDisposalButton({ id, name }: { id: string; name: string }) {
  return (
    <ConfirmButton
      variant="outline"
      action={() => undoDisposal(id)}
      done={`${name} is back on the register.`}
      confirm={{
        title: `Undo the disposal of ${name}?`,
        description: "Its gain or loss comes off the books and its depreciation goes on, with the months since booked.",
        yes: "Undo disposal",
      }}
    >
      <Undo2 />
      Undo disposal
    </ConfirmButton>
  );
}

export function DisposeButton({ id, name, bookValueCents, today }: { id: string; name: string; bookValueCents: number; today: string }) {
  const [on, setOn] = useState(today);
  const [proceeds, setProceeds] = useState("");
  const [tried, setTried] = useState(false);
  const cents = parseMoneyInput(proceeds);
  return (
    <FormDialog
      trigger={
        <Button variant="outline">
          <PackageMinus />
          Sold or scrapped
        </Button>
      }
      title={`${name} is gone`}
      description={`${formatUSD(bookValueCents)} of its cost is left in the books. What it fetched over or under that is a gain or a loss.`}
      submitLabel="Book it"
      onOpen={() => {
        setOn(today);
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (cents === null) return null;
        return async () => {
          const r = await disposeAsset({ id, on, proceedsCents: cents });
          if (r.ok) toast.success(r.message);
          return r;
        };
      }}
    >
      <DateField label="Date" value={on} onChange={setOn} />
      <TextField
        label="What you got for it"
        value={proceeds}
        onChange={setProceeds}
        placeholder="0 if it was scrapped"
        numeric
        error={tried && cents === null ? "Type an amount, or 0." : null}
        hint="After selling costs. When the money reaches the bank, file that deposit to the asset's account, not to income."
      />
    </FormDialog>
  );
}
