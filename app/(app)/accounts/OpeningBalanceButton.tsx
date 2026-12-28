"use client";

import { useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { CircleAlert, Scale } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import DatePicker from "@/components/DatePicker";
import { formatUSD } from "@/lib/money";
import { runAction } from "@/lib/runAction";
import { setOpeningBalance } from "./actions";
import { BRAND } from "@/lib/brand";

/**
 * "The statement said $X on this day" for one bank account: books the gap
 * from the books as an opening balance against 3950 (lib/reconcile.ts). For a
 * bank with no balance feed, or a history that starts after the account did.
 */
export default function OpeningBalanceButton({
  accountId,
  accountName,
  mercuryNotYetConnected = false,
}: {
  accountId: string;
  accountName: string;
  /**
   * Mercury's own account (1070) before its feed is connected: an opening
   * balance here makes Connect refuse later, as the feed books the history
   * itself (lib/syncMercury.ts) — said before, not after (R-L77).
   */
  mercuryNotYetConnected?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState("");
  const [balance, setBalance] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Set once Book was pressed with the date or the balance empty.
  const [tried, setTried] = useState(false);
  const [pending, start] = useTransition();
  const id = useId();

  function submit() {
    if (pending) return;
    if (!date || !balance.trim()) {
      // Not a disabled button that never says why: the empty field says so.
      setTried(true);
      document.getElementById(!date ? `${id}-date` : `${id}-balance`)?.focus();
      return;
    }
    setError(null);
    start(async () => {
      const r = await runAction(() => setOpeningBalance({ accountId, date, balance }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setOpen(false);
      setDate("");
      setBalance("");
      setTried(false);
      toast.success(`Booked ${formatUSD(r.differenceCents, { signed: true })} so ${accountName} matches the statement.`);
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o && pending) return;
        // A refusal from the last try is not this one's.
        if (o) setError(null);
        setOpen(o);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <Scale />
          Match a statement
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Match {accountName} to a statement</DialogTitle>
            <DialogDescription>
              The balance your bank&rsquo;s statement shows at the end of a day. {BRAND.name} books the difference from the
              books as an opening balance that day (3950 Opening Balance Equity), so the books start where the bank
              did. Use the day before the first transaction here when the history starts late.
            </DialogDescription>
          </DialogHeader>
          {mercuryNotYetConnected && (
            <Alert variant="warning">
              <CircleAlert />
              <AlertDescription>
                This is Mercury&rsquo;s account. If you&rsquo;ll connect Mercury, do that instead: its feed books
                the history itself, and Connect refuses while this account has an opening balance.
              </AlertDescription>
            </Alert>
          )}
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor={`${id}-date`}>Statement date</FieldLabel>
              <DatePicker
                id={`${id}-date`}
                value={date}
                onChange={setDate}
                // A button can't carry aria-required, so its name says it.
                aria-label="Statement date (required)"
                aria-invalid={tried && !date}
                aria-describedby={tried && !date ? `${id}-date-error` : undefined}
              />
              {tried && !date && <FieldError id={`${id}-date-error`}>Pick the statement&rsquo;s date.</FieldError>}
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-balance`}>Balance that day</FieldLabel>
              <Input
                id={`${id}-balance`}
                inputMode="decimal"
                placeholder="12,345.67"
                value={balance}
                onChange={(e) => setBalance(e.target.value)}
                required
                aria-required
                aria-invalid={(tried && !balance.trim()) || undefined}
                aria-describedby={tried && !balance.trim() ? `${id}-balance-hint ${id}-balance-error` : `${id}-balance-hint`}
              />
              <FieldDescription id={`${id}-balance-hint`} className="text-xs">
                In dollars. Negative if the account was overdrawn.
              </FieldDescription>
              {tried && !balance.trim() && (
                <FieldError id={`${id}-balance-error`}>Enter the balance the statement shows.</FieldError>
              )}
            </Field>
          </FieldGroup>
          {error && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => !pending && setOpen(false)} aria-disabled={pending}>
              Cancel
            </Button>
            {/* Never disabled: pressed early it says what's missing, and while
                it runs focus stays put if it's refused (R-M60). */}
            <Button type="submit" aria-disabled={pending}>
              {pending && <Spinner />}
              {pending ? "Booking…" : "Book the difference"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
