"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import FormDialog, { CheckField, DateField, FormField, TextField } from "@/components/FormDialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { assetProblem, depreciationBy, finalMonth, firstMonth, monthEnd, monthNo, type AssetTerms } from "@/lib/assetMath";
import { dollarsInput, formatUSD, parseMoneyInput } from "@/lib/money";
import { formatMonthYear, ledgerDay, toInputDate } from "@/lib/period";
import { saveAsset } from "./actions";

/** What the form edits: a plain object, as an asset read through Prisma can't cross to the browser. */
type AssetDraft = AssetTerms & {
  id: string;
  name: string;
  kind: string;
  assetAccountId: string;
  accumulatedAccountId: string | null;
  expenseAccountId: string | null;
};

export default function AssetDialog({
  workspaceId,
  asset,
  kinds,
  accounts,
  today,
  children,
}: {
  workspaceId: string;
  asset?: AssetDraft;
  kinds: Record<string, string>;
  accounts: AccountOption[];
  today: string;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const seed = () => ({
    name: asset?.name ?? "",
    kind: asset?.kind ?? "EQUIPMENT",
    cost: asset ? dollarsInput(asset.costCents) : "",
    salvage: asset?.salvageCents ? dollarsInput(asset.salvageCents) : "",
    years: asset?.lifeMonths ? String(Math.round((asset.lifeMonths / 12) * 100) / 100) : "5",
    inService: asset ? toInputDate(asset.inServiceOn) : today,
    depreciated: asset ? asset.method === "STRAIGHT_LINE" : true,
    before: !!asset?.depreciateFrom,
    taken: asset?.depreciateFrom ? dollarsInput(asset.openingDepreciationCents) : "",
    from: asset?.depreciateFrom ? toInputDate(asset.depreciateFrom) : today,
    account: asset?.assetAccountId ?? "",
    accumulated: asset?.accumulatedAccountId ?? "",
    expense: asset?.expenseAccountId ?? "",
  });
  const [f, setF] = useState(seed);
  const [tried, setTried] = useState(false);
  const set = <K extends keyof typeof f>(k: K) => (v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  const depreciated = f.depreciated && f.kind !== "LAND";
  // Years as typed, kept as the months they come to: 2.5 is 30.
  const years = /^\d{1,3}(\.\d{1,2})?$/.test(f.years.trim()) ? Number(f.years) : 0;
  const cost = parseMoneyInput(f.cost);
  const salvage = f.salvage.trim() ? parseMoneyInput(f.salvage) : 0;
  const taken = f.before ? parseMoneyInput(f.taken.trim() || "0") : 0;
  const terms: AssetTerms = {
    costCents: cost ?? 0,
    salvageCents: depreciated ? (salvage ?? 0) : 0,
    method: depreciated ? "STRAIGHT_LINE" : "NONE",
    lifeMonths: depreciated ? Math.round(years * 12) : null,
    inServiceOn: ledgerDay(f.inService)!,
    openingDepreciationCents: depreciated ? (taken ?? 0) : 0,
    depreciateFrom: depreciated && f.before ? ledgerDay(f.from)! : null,
  };
  const wrong = {
    name: f.name.trim() ? null : "Give it a name.",
    cost: cost ? null : "Type what it cost, like 12,000.",
    salvage: !depreciated || salvage !== null ? null : "Type an amount, or leave it empty.",
    years: !depreciated || Math.round(years * 12) >= 1 ? null : "A number of years, like 5.",
    taken: !depreciated || taken !== null ? null : "Type an amount, or 0.",
  };
  const complete = Object.values(wrong).every((w) => w === null);
  const problem = complete ? assetProblem(terms) : null;
  const ends = complete && !problem ? finalMonth(terms) : null;
  const said = (k: keyof typeof wrong) => (tried ? wrong[k] : null);

  return (
    <FormDialog
      trigger={children}
      title={asset ? "Edit asset" : "Add an asset"}
      description="Something the business will use for more than a year. Its cost is spread over the time it lasts."
      submitLabel={asset ? "Save" : "Add asset"}
      wide
      onOpen={() => {
        if (asset) setF(seed());
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (!complete) return null;
        return async () => {
          const r = await saveAsset(workspaceId, asset?.id ?? null, {
            ...terms,
            name: f.name,
            kind: f.kind,
            inServiceOn: f.inService,
            depreciateFrom: depreciated && f.before ? f.from : null,
            assetAccountId: f.account || null,
            accumulatedAccountId: (depreciated && f.accumulated) || null,
            expenseAccountId: (depreciated && f.expense) || null,
          });
          if (r.ok) {
            toast.success(r.message);
            if (!asset) {
              setF(seed());
              router.push(`/assets/${r.id}`);
            }
          }
          return r;
        };
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField label="Name" value={f.name} onChange={set("name")} required placeholder="Delivery van" maxLength={80} error={said("name")} />
        <FormField label="Kind">
          {(a) => (
            <Select value={f.kind} onValueChange={set("kind")}>
              <SelectTrigger {...a} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(kinds).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </FormField>
        <TextField label="Cost" value={f.cost} onChange={set("cost")} required placeholder="12,000" numeric error={said("cost")} hint="With delivery, tax and setup" />
        <DateField label="In use since" value={f.inService} onChange={set("inService")} required hint="The day it was ready to use" />
      </div>
      {f.kind !== "LAND" && (
        <CheckField
          label="Depreciate it"
          hint="Off for something that keeps its value, or that is under your tax preparer's limit for writing off at once."
          checked={f.depreciated}
          onChange={set("depreciated")}
        />
      )}
      {depreciated && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField label="Lasts, in years" value={f.years} onChange={set("years")} required placeholder="5" numeric error={said("years")} />
            <TextField
              label="Worth at the end"
              value={f.salvage}
              onChange={set("salvage")}
              placeholder="0"
              numeric
              error={said("salvage")}
              hint="What it could still be sold for. Often nothing."
            />
          </div>
          <CheckField
            label="Part of it was depreciated before these books"
            hint="Then give what was taken by then, and the first month to book here."
            checked={f.before}
            onChange={set("before")}
          />
          {f.before && (
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField label="Already taken" value={f.taken} onChange={set("taken")} placeholder="0" numeric error={said("taken")} />
              <DateField label="Go on from the month of" value={f.from} onChange={set("from")} required />
            </div>
          )}
        </>
      )}
      <FormField label="Asset account" hint="Where the purchase is filed on Transactions.">
        {(a) => (
          <AccountCombobox {...a} accounts={accounts} groups={[{ type: "ASSET" }]} value={f.account} onChange={set("account")} emptyOption={asset ? undefined : "Equipment & Vehicles"} className="w-full" />
        )}
      </FormField>
      {depreciated && (
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Depreciation so far">
            {(a) => (
              <AccountCombobox {...a} accounts={accounts} groups={[{ type: "ASSET" }]} value={f.accumulated} onChange={set("accumulated")} emptyOption={asset?.accumulatedAccountId ? undefined : "Accumulated Depreciation"} className="w-full" />
            )}
          </FormField>
          <FormField label="Expense account">
            {(a) => (
              <AccountCombobox {...a} accounts={accounts} groups={[{ type: "EXPENSE" }]} value={f.expense} onChange={set("expense")} emptyOption={asset?.expenseAccountId ? undefined : "Depreciation"} className="w-full" />
            )}
          </FormField>
        </div>
      )}
      {problem && <p className="text-sm text-destructive">{problem}</p>}
      {ends !== null && (
        <p className="rounded-md bg-muted/60 px-3 py-2 text-sm" aria-live="polite">
          <span className="font-mono">{formatUSD(depreciationBy(terms, firstMonth(terms)))}</span> a month from {formatMonthYear(monthEnd(firstMonth(terms)))} to{" "}
          {formatMonthYear(monthEnd(ends))}
          {monthNo(ledgerDay(today)!) >= firstMonth(terms) ? ". The months that have passed are booked when you save." : "."}
        </p>
      )}
    </FormDialog>
  );
}
