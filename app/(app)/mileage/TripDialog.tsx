"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import FormDialog, { DateField, TextField } from "@/components/FormDialog";
import { BRAND } from "@/lib/brand";
import { formatMileageRate, formatMiles, parseMiles, rateOn, tripCents } from "@/lib/mileageRates";
import { formatUSD } from "@/lib/money";
import { ledgerDay } from "@/lib/period";
import { saveTrip } from "./actions";

export type TripDraft = { id: string; date: string; purpose: string; fromPlace: string; toPlace: string; milesTenths: number };

export default function TripDialog({
  workspaceId,
  trip,
  places,
  day,
  open,
  onOpenChange,
  onCloseAutoFocus,
  children,
}: {
  workspaceId: string;
  trip?: TripDraft;
  /** Where trips have been before, to pick from while typing. */
  places: string[];
  /** The date a new one starts on. */
  day: string;
  /** For one opened from a trip's menu (TripRowMenu.tsx), which has no button of its own. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** The button that opens it, where it has one. */
  children?: React.ReactNode;
}) {
  const seed = () => ({
    date: trip?.date ?? day,
    purpose: trip?.purpose ?? "",
    fromPlace: trip?.fromPlace ?? "",
    toPlace: trip?.toPlace ?? "",
    miles: trip ? formatMiles(trip.milesTenths) : "",
  });
  const [f, setF] = useState(seed);
  const [tried, setTried] = useState(false);
  // The new trip's own id, kept while what is typed stays the same, through
  // closing and opening the form: a save whose answer was lost may have landed,
  // and sending it again must find that trip and not add a second. Something
  // typed differently is another trip.
  const sent = useRef<{ draft: string; reference: string } | null>(null);
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));

  const milesTenths = parseMiles(f.miles);
  const date = ledgerDay(f.date);
  const rate = date ? rateOn(date) : null;
  const cents = date && milesTenths ? tripCents({ date, milesTenths }) : null;
  const missing = (v: string, what: string) => (tried && !v.trim() ? what : null);

  return (
    <FormDialog
      trigger={children}
      title={trip ? "Edit trip" : "Add a trip"}
      description="Driving for the business in your own car. The way between home and your regular workplace doesn't count."
      submitLabel={trip ? "Save" : "Add trip"}
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      onOpen={() => {
        setF(seed());
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (!milesTenths || !f.purpose.trim() || !f.fromPlace.trim() || !f.toPlace.trim()) return null;
        return async () => {
          const { miles: _, ...rest } = f;
          const draft = JSON.stringify({ ...rest, milesTenths });
          if (sent.current?.draft !== draft) sent.current = { draft, reference: crypto.randomUUID() };
          const r = await saveTrip(workspaceId, trip?.id ?? null, { ...rest, milesTenths }, trip ? undefined : sent.current.reference);
          if (r.ok) {
            sent.current = null;
            toast.success(r.message);
          }
          return r;
        };
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <DateField label="Date" value={f.date} onChange={set("date")} required />
        <TextField label="Miles" value={f.miles} onChange={set("miles")} required numeric placeholder="12.4" error={tried && !milesTenths ? "Type the miles, like 12.4." : null} hint="There and back, if you drove both ways" />
      </div>
      <TextField label="What for" value={f.purpose} onChange={set("purpose")} required maxLength={200} placeholder="Measure up for a kitchen" error={missing(f.purpose, "Say what the trip was for.")} />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="From" value={f.fromPlace} onChange={set("fromPlace")} required maxLength={120} list="trip-places" error={missing(f.fromPlace, "Say where it started.")} />
        <TextField label="To" value={f.toPlace} onChange={set("toPlace")} required maxLength={120} list="trip-places" error={missing(f.toPlace, "Say where it went.")} />
      </div>
      <datalist id="trip-places">
        {places.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      <p className="bg-muted px-3 py-2 text-sm" aria-live="polite">
        {rate === null
          ? `The IRS rate for that day isn't in ${BRAND.name} yet. The trip is kept, and gets its amount when it is.`
          : cents === null
            ? `${formatMileageRate(rate.tenthCents)} a mile on that day.`
            : `${formatUSD(cents)} at ${formatMileageRate(rate.tenthCents)} a mile.`}
      </p>
    </FormDialog>
  );
}
