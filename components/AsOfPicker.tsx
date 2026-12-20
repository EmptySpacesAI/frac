"use client";

import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { asOfPresetDate, calendarDay, parseInputDate, toInputDate, type AsOfPresetId } from "@/lib/period";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import DatePicker from "./DatePicker";

const PRESETS: { id: Exclude<AsOfPresetId, null>; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "monthEnd", label: "Month end" },
  { id: "yearEnd", label: "Year end" },
];

export default function AsOfPicker({
  date,
  activePreset,
  today,
  fiscalStart,
}: {
  date: Date;
  activePreset: AsOfPresetId;
  /** The company's today, "YYYY-MM-DD" (lib/companyClock.ts → companyNow): what the presets count from. */
  today: string;
  /** The month the fiscal year starts in (lib/settings.ts → fiscalStartMonth): where "Year end" falls. */
  fiscalStart: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();

  function go(asOf: string) {
    // The rest of the page's choices stay: the basis it is on.
    const p = new URLSearchParams(sp.toString());
    p.set("asOf", asOf);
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
        // From the company's today, as the page's default and its pressed
        // preset are: the browser's own clock, in another zone around
        // midnight, put each a day off and left none pressed. Through a local
        // midnight and back, so the browser's zone can't move the day.
        onValueChange={(v) =>
          v && go(calendarDay(asOfPresetDate(v as Exclude<AsOfPresetId, null>, parseInputDate(today) ?? new Date(), fiscalStart)))
        }
        aria-label="As of"
        className="flex-wrap"
      >
        {PRESETS.map((p) => (
          <ToggleGroupItem key={p.id} value={p.id}>
            {p.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <DatePicker value={toInputDate(date)} onChange={go} className="h-7" aria-label="As of date" />
    </div>
  );
}
