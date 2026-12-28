"use client";

import { useState } from "react";
import { toast } from "sonner";
import FormDialog, { CheckField, DateField, FormField, TextField } from "@/components/FormDialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { COSTS, homeOfficeFigure, homeOfficeProblem, NO_COSTS, SIMPLIFIED_MAX_SQFT, type CostKey, type Costs, type HomeOfficeMethod, type HomeOfficeTerms } from "@/lib/homeOfficeMath";
import { dollarsInput, formatUSD, parseMoneyInput } from "@/lib/money";
import { ledgerDay } from "@/lib/period";
import { saveHomeOffice } from "./actions";

type HomeOfficeDraft = {
  id: string;
  person: string;
  method: HomeOfficeMethod;
  officeSqft: number;
  homeSqft: number | null;
  startedOn: string | null;
  endedOn: string | null;
  costs: Costs;
  itemizes: boolean;
  carriedInCents: number;
  incomeCents: number | null;
};

const KEYS = Object.keys(COSTS) as CostKey[];
/** An amount field's first text: nothing for none, as an empty field reads back as nothing paid. */
const dollars = (cents: number | null | undefined) => (cents ? dollarsInput(cents) : "");
/** As lib/homeOffice.ts → personKey, which can't come to the browser. */
const key = (person: string) => person.trim().toLowerCase();
/** An amount, with nothing typed as nothing paid; null when it can't be read. */
const amount = (v: string) => (v.trim() === "" ? 0 : parseMoneyInput(v));
const sqft = (v: string) => (/^\d{1,3}(,?\d{3})*$/.test(v.trim()) ? Number(v.replace(/,/g, "")) : null);
const BAD = "Type an amount, like 1,250.";

export default function HomeOfficeDialog({
  workspaceId,
  year,
  office,
  partner,
  carriedIn,
  children,
}: {
  workspaceId: string;
  year: number;
  office?: HomeOfficeDraft;
  /** A partnership: it is one partner's home, limited to their income from it. */
  partner: boolean;
  /** What an earlier year kept back, by lowercased name. */
  carriedIn: Record<string, number>;
  children: React.ReactNode;
}) {
  const seed = () => ({
    person: office?.person ?? "",
    method: office?.method ?? ("SIMPLIFIED" as HomeOfficeMethod),
    office: office ? String(office.officeSqft) : "",
    home: office?.homeSqft ? String(office.homeSqft) : "",
    part: !!(office?.startedOn || office?.endedOn),
    from: office?.startedOn ?? `${year}-01-01`,
    to: office?.endedOn ?? `${year}-12-31`,
    itemizes: office?.itemizes ?? false,
    // Null until it is typed: then it is what that earlier year kept back for
    // whoever is named, as a new year has none and the simplified method keeps none.
    carried: office?.method === "ACTUAL" ? dollars(office.carriedInCents) : (null as string | null),
    // 0 is an income, and a limit; only null is one nobody has given.
    income: office?.incomeCents == null ? "" : dollarsInput(office.incomeCents),
    costs: Object.fromEntries(KEYS.map((k) => [k, dollars(office?.costs[k])])) as Record<CostKey, string>,
  });
  const [f, setF] = useState(seed);
  const [tried, setTried] = useState(false);
  const set = <K extends keyof typeof f>(k: K) => (v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  const actual = f.method === "ACTUAL";
  const officeSqft = sqft(f.office);
  const homeSqft = sqft(f.home);
  const costs = Object.fromEntries(KEYS.map((k) => [k, amount(f.costs[k])])) as Record<CostKey, number | null>;
  const carriedText = f.carried ?? dollars(carriedIn[key(f.person)]);
  const carried = amount(carriedText);
  const income = amount(f.income);
  const readable = officeSqft !== null && (!actual || (homeSqft !== null && carried !== null && KEYS.every((k) => costs[k] !== null))) && (!partner || income !== null);
  const terms: HomeOfficeTerms | null = readable
    ? {
        year,
        method: f.method,
        officeSqft,
        homeSqft: actual ? homeSqft : null,
        startedOn: f.part ? ledgerDay(f.from) ?? null : null,
        endedOn: f.part ? ledgerDay(f.to) ?? null : null,
        costs: actual ? (costs as Costs) : NO_COSTS,
        itemizes: actual && f.itemizes,
        carriedInCents: actual ? carried! : 0,
      }
    : null;
  const problem = terms && homeOfficeProblem(terms);
  const figure = terms && !problem ? homeOfficeFigure(terms, null) : null;
  const bad = (wrong: boolean, what: string) => (tried && wrong ? what : null);

  return (
    <FormDialog
      trigger={children}
      wide
      title={office ? `Home office, ${year}` : `Add a home office for ${year}`}
      description="A part of the home used regularly, and only, for the business."
      submitLabel={office ? "Save" : "Add home office"}
      onOpen={() => {
        setF(seed());
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (!readable || (partner && !f.person.trim())) return null;
        return async () => {
          const r = await saveHomeOffice(workspaceId, office?.id ?? null, {
            year,
            person: f.person,
            method: f.method,
            officeSqft,
            homeSqft: actual ? homeSqft : null,
            startedOn: f.part ? f.from : null,
            endedOn: f.part ? f.to : null,
            costs: actual ? costs : NO_COSTS,
            itemizes: f.itemizes,
            carriedInCents: actual ? carried : 0,
            // Nothing typed is not known yet, rather than none.
            incomeCents: partner && f.income.trim() !== "" ? income : null,
          });
          if (r.ok) toast.success(r.message);
          return r;
        };
      }}
    >
      {partner && (
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            label="Whose home"
            value={f.person}
            onChange={set("person")}
            required
            maxLength={80}
            error={bad(!f.person.trim(), "Say which partner's home it is.")}
          />
          <TextField label="Their income from the partnership" value={f.income} onChange={set("income")} numeric error={bad(income === null, BAD)} hint="Less their own expenses for it. The deduction can't be more." />
        </div>
      )}
      <FormField label="Method">
        {(a) => (
          <Select value={f.method} onValueChange={(v) => set("method")(v as HomeOfficeMethod)}>
            <SelectTrigger id={a.id} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="SIMPLIFIED">Simplified: $5 a square foot</SelectItem>
              <SelectItem value="ACTUAL">Actual costs, by floor area</SelectItem>
            </SelectContent>
          </Select>
        )}
      </FormField>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          label="Office, square feet"
          value={f.office}
          onChange={set("office")}
          required
          numeric
          error={bad(officeSqft === null, "Type its floor area, like 150.")}
          hint={actual ? undefined : `Up to ${SIMPLIFIED_MAX_SQFT} count`}
        />
        {actual && <TextField label="Whole home, square feet" value={f.home} onChange={set("home")} required numeric error={bad(homeSqft === null, "Type its floor area, like 1,500.")} />}
      </div>
      <CheckField label={`It was the office for only part of ${year}`} checked={f.part} onChange={set("part")} />
      {f.part && (
        <div className="grid gap-4 sm:grid-cols-2">
          <DateField label="First day" value={f.from} onChange={set("from")} required />
          <DateField label="Last day" value={f.to} onChange={set("to")} required />
        </div>
      )}
      {actual && (
        <>
          <fieldset className="flex flex-col gap-4">
            <legend className="mb-1 text-sm font-medium">What the home cost{f.part ? " between those days" : ` in ${year}`}</legend>
            <p className="text-xs text-muted-foreground">
              {f.part ? "Only what was for the time it was the office. " : ""}Leave out anything already filed as a business expense in the books.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              {KEYS.map((k) => (
                <TextField
                  key={k}
                  label={COSTS[k]}
                  value={f.costs[k]}
                  onChange={(v) => setF((s) => ({ ...s, costs: { ...s.costs, [k]: v } }))}
                  numeric
                  error={bad(costs[k] === null, BAD)}
                  hint={k === "direct" ? "Painting or repairing that room: counts whole" : undefined}
                />
              ))}
            </div>
          </fieldset>
          <CheckField label="Itemized deductions on the tax return" hint="Then the office's share of mortgage interest and property tax is deducted first, whatever the profit." checked={f.itemizes} onChange={set("itemizes")} />
          <TextField label="Carried over from an earlier year" value={carriedText} onChange={set("carried")} numeric error={bad(carried === null, BAD)} hint="What that year's limit kept back, from its Form 8829" />
        </>
      )}
      <p className="bg-muted px-3 py-2 text-sm" aria-live="polite">
        {problem ??
          (figure
            ? `${formatUSD(figure.beforeLimitCents)} before the limit${figure.share !== null ? `, at ${(figure.share * 100).toFixed(1)}% of the home` : figure.months !== 12 ? `, for ${figure.months} of 12 months` : ""}.`
            : "Fill it in to see what it comes to.")}
      </p>
    </FormDialog>
  );
}
