"use client";

import { useState } from "react";
import { CalendarIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { calendarDay, FAR_PAST, formatInputDate, parseInputDate } from "@/lib/period";
import { cn } from "@/lib/utils";

/**
 * A date field. Takes and gives "YYYY-MM-DD" — the same shape as
 * `<input type="date">` and lib/period's toInputDate, so callers and URL params
 * don't change; the picked day is read in local time (calendarDay). The calendar's year dropdown runs from 2000 to five years out,
 * so a post-dated entry in January and an opening balance from the
 * incorporation year are both reachable (L19).
 */
export default function DatePicker({
  value,
  onChange,
  className,
  id,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
}: {
  value: string;
  onChange: (value: string) => void;
  className?: string;
  id?: string;
  "aria-label"?: string;
  /** For a date a form refused, and the hint or error that goes with it. */
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}) {
  const [open, setOpen] = useState(false);
  // Local midnight for the calendar (react-day-picker works in local time);
  // the label comes straight from the string so it can't drift a day.
  const date = parseInputDate(value);
  const label = formatInputDate(value);
  const thisYear = new Date().getFullYear();
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          // Not a submit inside a dialog's <form> (R-L70).
          type="button"
          variant="outline"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={ariaLabel ? `${ariaLabel}: ${label ?? "no date"}` : undefined}
          aria-invalid={ariaInvalid || undefined}
          aria-describedby={ariaDescribedBy}
          className={cn("justify-start font-normal", !date && "text-muted-foreground", className)}
        >
          <CalendarIcon />
          {label ?? "Pick a date"}
        </Button>
      </PopoverTrigger>
      {/* Named: an unnamed dialog was announced as just "dialog" (R-L89). */}
      <PopoverContent className="w-auto p-0" align="start" aria-label={ariaLabel ?? "Pick a date"}>
        <Calendar
          mode="single"
          // Focus opens on the chosen day (or today), not on the month list.
          autoFocus
          selected={date}
          defaultMonth={date}
          captionLayout="dropdown"
          startMonth={FAR_PAST}
          endMonth={new Date(thisYear + 5, 11)}
          onSelect={(d) => {
            // No day comes back for a press on the one already chosen: the
            // date stays, and the picker closes as for any other choice.
            if (d) onChange(calendarDay(d));
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
