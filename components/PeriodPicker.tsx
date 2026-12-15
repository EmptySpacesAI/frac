"use client";

import { useState } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import type { DateRange } from "react-day-picker";
import { CalendarIcon } from "lucide-react";
import { calendarDay, FAR_PAST, formatDate, parseInputDate, toInputDate, type PresetId } from "@/lib/period";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

const PRESETS: { id: PresetId; label: string }[] = [
  { id: "month", label: "This month" },
  { id: "lastMonth", label: "Last month" },
  { id: "qtd", label: "QTD" },
  { id: "ytd", label: "YTD" },
  { id: "all", label: "All time" },
];


export default function PeriodPicker({
  from,
  to,
  activePreset,
}: {
  from: Date;
  to: Date;
  activePreset: PresetId | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<DateRange | undefined>();
  // Shown as "All time", not "Through <date>": All time runs through
  // tomorrow (lib/period.ts), and that date read as a mistake.
  const allTime = activePreset === "all";

  // Preserve other params (q, account, etc.) when changing period.
  function go(updates: Record<string, string>) {
    const p = new URLSearchParams(sp.toString());
    // A new period starts from its first page.
    for (const k of ["from", "to", "period", "page"]) p.delete(k);
    for (const [k, v] of Object.entries(updates)) p.set(k, v);
    router.replace(`${pathname}?${p.toString()}`);
  }

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <ToggleGroup
        type="single"
        spacing={0}
        variant="outline"
        size="sm"
        value={activePreset ?? ""}
        onValueChange={(v) => v && go({ period: v })}
        aria-label="Period"
        className="flex-wrap"
      >
        {PRESETS.map((p) => (
          <ToggleGroupItem key={p.id} value={p.id}>
            {p.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>

      <Popover
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          // The server's dates are UTC midnight and end of day; the calendar
          // works in local days. Through the "YYYY-MM-DD" string, so a US
          // browser doesn't highlight (and Apply) the day before (sweep S15).
          setDraft(o ? { from: parseInputDate(toInputDate(from)), to: parseInputDate(toInputDate(to)) } : undefined);
        }}
      >
        {/* Named for what it is, not by its dates alone; "to" rather than the
            en dash, which a screen reader may skip. */}
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className="font-normal"
            aria-label={`Period: ${allTime ? "All time" : `${formatDate(from)} to ${formatDate(to)}`}`}
          >
            <CalendarIcon />
            {allTime ? "All time" : `${formatDate(from)} – ${formatDate(to)}`}
          </Button>
        </PopoverTrigger>
        {/* Named: an unnamed dialog was announced as just "dialog" (R-L89). */}
        <PopoverContent className="w-auto p-0" align="end" aria-label="Custom date range">
          <Calendar
            mode="range"
            numberOfMonths={2}
            defaultMonth={parseInputDate(toInputDate(to))}
            captionLayout="dropdown"
            // DatePicker's bounds: without them the year dropdown ran from 100 years back.
            startMonth={FAR_PAST}
            endMonth={new Date(new Date().getFullYear() + 5, 11)}
            selected={draft}
            onSelect={setDraft}
          />
          <div className="flex justify-end gap-2 border-t p-2">
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={!draft?.from || !draft?.to}
              onClick={() => {
                if (!draft?.from || !draft?.to) return;
                setOpen(false);
                go({ from: calendarDay(draft.from), to: calendarDay(draft.to) });
              }}
            >
              Apply
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
