"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { ArrowRightLeft } from "lucide-react";
import AccountCombobox from "@/components/AccountCombobox";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import type { AccountType } from "@/lib/types";
import { reclassify } from "./actions";

type Option = { id: string; code: string; name: string; type: AccountType };

/**
 * Moves a closed-period transaction's category with an entry dated today,
 * the bank untouched (S34) — what Reverse can't do without also cancelling
 * the money's movement.
 */
export default function ReclassifyButton({
  lineId,
  current,
  options,
  description,
  subject = description,
}: {
  lineId: string;
  current: Option;
  options: Option[];
  description: string;
  /** What the row is, for the button's accessible name. */
  subject?: string;
}) {
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState("");
  // Set once Reclassify was pressed with no account picked: the picker then says so.
  const [tried, setTried] = useState(false);
  const [pending, start] = useTransition();
  const pickerId = `reclassify-${lineId}`;

  function submit() {
    if (pending) return;
    // Not a disabled button that never says why: the gap is named under the
    // picker, which takes focus.
    if (!to) {
      setTried(true);
      document.getElementById(pickerId)?.focus();
      return;
    }
    start(async () => {
      const r = await runAction(() => reclassify({ lineId, accountId: to }));
      if (!r.ok) return;
      setOpen(false);
      toast.success("Reclassified — a correcting entry dated today; the closed period is unchanged.");
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        // Each open starts empty: the last pick, already made, read as if
        // it were still to do (R-L72).
        if (o) setTo("");
        if (o) setTried(false);
        setOpen(o);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" aria-label={`Reclassify ${subject}`}>
          <ArrowRightLeft />
          Reclassify…
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Reclassify {description}</DialogTitle>
          <DialogDescription>
            It&rsquo;s in the closed period, so it stays as it was there. A correcting entry dated today moves it from{" "}
            {current.code} {current.name} to the account you pick; the bank side isn&rsquo;t touched.
          </DialogDescription>
        </DialogHeader>
        <AccountCombobox
          id={pickerId}
          accounts={options.filter((o) => o.id !== current.id)}
          value={to}
          onChange={setTo}
          showCode={false}
          placeholder="Move it to…"
          aria-label="Move it to"
          aria-required
          aria-invalid={tried && !to}
          aria-describedby={tried && !to ? `${pickerId}-error` : undefined}
          className="w-full"
        />
        {tried && !to && <FieldError id={`${pickerId}-error`}>Pick the account to move it to.</FieldError>}
        <DialogFooter>
          <Button variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>
            Cancel
          </Button>
          {/* Never disabled: while it runs focus stays put if it's refused
              (R-M60), and pressed early it says what's missing. */}
          <Button onClick={submit} aria-disabled={pending}>
            {pending && <Spinner />}
            {pending ? "Reclassifying…" : "Reclassify"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
