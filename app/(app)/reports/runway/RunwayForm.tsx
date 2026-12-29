"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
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
// step=100 (L21). What a field says: dollars, 0 when it is empty, null when
// it isn't an amount. "5k" read as nothing was a scenario with no spend in
// it, beside a field that still said 5k.
function readDollars(s: string): number | null {
  if (s.trim() === "") return 0;
  const c = parseMoneyInput(s);
  return c === null ? null : c / 100;
}

const NOT_AN_AMOUNT = "Type an amount like 5,000";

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
  // Marked only once Apply is pressed, not while a figure is half typed.
  const [tried, setTried] = useState(false);
  const badOneTime = tried && readDollars(oneTime) === null;
  const badMonthlyRev = tried && readDollars(monthlyRev) === null;
  if (shown !== fromUrl) {
    setShown(fromUrl);
    setTried(false);
    setBaseline(initialBaseline);
    setOneTime(initialOneTime ? String(initialOneTime) : "");
    setMonthlyRev(initialMonthlyRevenue ? String(initialMonthlyRevenue) : "");
  }

  function apply() {
    if (pending) return;
    const ot = readDollars(oneTime);
    const mr = readDollars(monthlyRev);
    if (ot === null || mr === null) {
      setTried(true);
      document.getElementById(ot === null ? "runway-one-time" : "runway-monthly-revenue")?.focus();
      return;
    }
    setTried(false);
    const params = new URLSearchParams(sp.toString());
    params.set("baseline", baseline);
    if (ot > 0) params.set("oneTime", String(ot));
    else params.delete("oneTime");
    if (mr > 0) params.set("monthlyRevenue", String(mr));
    else params.delete("monthlyRevenue");
    start(() => router.replace(`/reports/runway?${params.toString()}`));
  }

  function reset() {
    if (pending) return;
    setTried(false);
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
        <Field data-invalid={badOneTime || undefined}>
          <FieldLabel htmlFor="runway-one-time">One-time spend ($)</FieldLabel>
          <Input
            id="runway-one-time"
            type="text"
            inputMode="decimal"
            placeholder="e.g. 5000 for a bonus pool"
            value={oneTime}
            onChange={(e) => setOneTime(e.target.value)}
            aria-invalid={badOneTime || undefined}
            // The hint is read with the field (R-L90), and so is what is wrong with it.
            aria-describedby={badOneTime ? "runway-one-time-error runway-one-time-hint" : "runway-one-time-hint"}
          />
          {badOneTime && <FieldError id="runway-one-time-error">{NOT_AN_AMOUNT}</FieldError>}
          <FieldDescription id="runway-one-time-hint">Subtract from cash before computing runway.</FieldDescription>
        </Field>
        <Field data-invalid={badMonthlyRev || undefined}>
          <FieldLabel htmlFor="runway-monthly-revenue">Assumed monthly revenue ($)</FieldLabel>
          <Input
            id="runway-monthly-revenue"
            type="text"
            inputMode="decimal"
            placeholder="e.g. 5000 if you expect MRR"
            value={monthlyRev}
            onChange={(e) => setMonthlyRev(e.target.value)}
            aria-invalid={badMonthlyRev || undefined}
            aria-describedby={badMonthlyRev ? "runway-monthly-revenue-error runway-monthly-revenue-hint" : "runway-monthly-revenue-hint"}
          />
          {badMonthlyRev && <FieldError id="runway-monthly-revenue-error">{NOT_AN_AMOUNT}</FieldError>}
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
