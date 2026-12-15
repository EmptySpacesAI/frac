"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { BASELINES, BASELINE_LABEL, type BaselineId } from "@/lib/runwayBaselines";
import { parseMoneyInput } from "@/lib/money";

// Money inputs are text with a decimal keypad, like every other money field:
// type="number" rejects "5,000", shows spin buttons and marks 5050 invalid at
// step=100 (L21).
function parseDollars(s: string): number {
  const c = parseMoneyInput(s);
  return c !== null && c > 0 ? c / 100 : 0;
}

export default function RunwayForm({
  initialBaseline,
  initialOneTime,
  initialMonthlyRevenue,
}: {
  initialBaseline: BaselineId;
  initialOneTime: number;
  initialMonthlyRevenue: number;
}) {
  const router = useRouter();
  const sp = useSearchParams();
  const [pending, start] = useTransition();
  const [baseline, setBaseline] = useState<BaselineId>(initialBaseline);
  const [oneTime, setOneTime] = useState(initialOneTime ? String(initialOneTime) : "");
  const [monthlyRev, setMonthlyRev] = useState(
    initialMonthlyRevenue ? String(initialMonthlyRevenue) : ""
  );
  // Back/forward brings the URL's numbers into the fields. Not by remounting
  // the form on them, as it was: Apply changed them too, and the remount
  // dropped focus from the button just pressed (R-M58).
  const fromUrl = `${initialBaseline}|${initialOneTime}|${initialMonthlyRevenue}`;
  const [shown, setShown] = useState(fromUrl);
  if (shown !== fromUrl) {
    setShown(fromUrl);
    setBaseline(initialBaseline);
    setOneTime(initialOneTime ? String(initialOneTime) : "");
    setMonthlyRev(initialMonthlyRevenue ? String(initialMonthlyRevenue) : "");
  }

  function apply() {
    if (pending) return;
    const params = new URLSearchParams(sp.toString());
    params.set("baseline", baseline);
    const ot = parseDollars(oneTime);
    const mr = parseDollars(monthlyRev);
    if (ot > 0) params.set("oneTime", String(ot));
    else params.delete("oneTime");
    if (mr > 0) params.set("monthlyRevenue", String(mr));
    else params.delete("monthlyRevenue");
    start(() => router.replace(`/reports/runway?${params.toString()}`));
  }

  function reset() {
    if (pending) return;
    setOneTime("");
    setMonthlyRev("");
    setBaseline("lastMonth");
    start(() => router.replace("/reports/runway"));
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        apply();
      }}
    >
    <FieldGroup>
      <FieldSet className="gap-0">
        <FieldLegend variant="label">Burn baseline</FieldLegend>
        <ToggleGroup
          type="single"
          spacing={0}
          variant="outline"
          size="sm"
          value={baseline}
          onValueChange={(v) => v && setBaseline(v as BaselineId)}
          aria-label="Burn baseline"
          className="flex-wrap"
        >
          {BASELINES.map((id) => (
            <ToggleGroupItem key={id} value={id}>
              {BASELINE_LABEL[id]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </FieldSet>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="runway-one-time">One-time spend ($)</FieldLabel>
          <Input
            id="runway-one-time"
            type="text"
            inputMode="decimal"
            placeholder="e.g. 5000 for a bonus pool"
            value={oneTime}
            onChange={(e) => setOneTime(e.target.value)}
            // The hint is read with the field (R-L90).
            aria-describedby="runway-one-time-hint"
          />
          <FieldDescription id="runway-one-time-hint">Subtract from cash before computing runway.</FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="runway-monthly-revenue">Assumed monthly revenue ($)</FieldLabel>
          <Input
            id="runway-monthly-revenue"
            type="text"
            inputMode="decimal"
            placeholder="e.g. 5000 if you expect MRR"
            value={monthlyRev}
            onChange={(e) => setMonthlyRev(e.target.value)}
            aria-describedby="runway-monthly-revenue-hint"
          />
          <FieldDescription id="runway-monthly-revenue-hint">Add to baseline income side — reduces effective burn.</FieldDescription>
        </Field>
      </div>

      <div className="flex gap-2">
        {/* aria-disabled, not disabled: a disabled button loses focus (R-M58). */}
        <Button type="submit" aria-disabled={pending}>
          {pending && <Spinner />}
          {pending ? "Computing…" : "Apply"}
        </Button>
        <Button type="button" variant="outline" onClick={reset} aria-disabled={pending}>
          Reset
        </Button>
      </div>
    </FieldGroup>
    </form>
  );
}
