"use client";

import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import AccountCombobox, { type AccountOption } from "@/components/AccountCombobox";
import FormDialog, { CheckField, DateField, FormField, TextField } from "@/components/FormDialog";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { amountOrZero as cents, dollarsInput, formatUSD } from "@/lib/money";
import { formatDate, ledgerDay, toInputDate } from "@/lib/period";
import { canBeMonthEnd, carriedOver, FREQUENCIES, nextAfter, outstanding, type Frequency, type Progress, type Schedule } from "@/lib/recurrence";
import { badAmount as malformed } from "../transactions/amountField";
import { saveRecurring } from "./actions";

type Line = { accountId: string; debitCents: number; creditCents: number; memo?: string | null };
/** What the form starts from: one being edited, or an entry in the books to repeat. */
export type RecurringDraft = Partial<Schedule & Progress> & {
  id?: string;
  fromEntryId?: string;
  name: string;
  direction: "OUT" | "IN" | null;
  auto?: boolean;
  firstOn: Date;
  lines: Line[];
};

type Kind = "OUT" | "IN" | "ENTRY";
/** One line as typed. For money out or in, what is typed is `debit`: the side follows from the direction. */
type Row = { key: string; accountId: string; debit: string; credit: string; memo: string | null };

// A side with nothing on it starts empty, not "0.00".
const dollars = (cents: number) => (cents ? dollarsInput(cents) : "");
const row = (l?: Line): Row => ({
  key: Math.random().toString(36).slice(2),
  accountId: l?.accountId ?? "",
  debit: dollars(l?.debitCents ?? 0),
  credit: dollars(l?.creditCents ?? 0),
  memo: l?.memo ?? null,
});

export default function RecurringDialog({
  workspaceId,
  draft,
  accounts,
  funds,
  today,
  closedThrough,
  startOpen,
  open,
  onOpenChange,
  onCloseAutoFocus,
  children,
}: {
  workspaceId: string;
  draft?: RecurringDraft;
  accounts: AccountOption[];
  /** The banks and cards money can move through. */
  funds: AccountOption[];
  today: string;
  /** The last closed day: what is due by it waits, whatever is ticked here. */
  closedThrough: string | null;
  /** Open as the page loads, for a link that asks for the form. Closed, it clears the link. */
  startOpen?: boolean;
  /** For one opened from a row's menu (RowMenu.tsx), which has no button of its own. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** The button that opens it, where it has one. */
  children?: React.ReactNode;
}) {
  const router = useRouter();
  const seed = () => {
    const d = draft?.direction ?? null;
    const through = d && draft!.lines.find((l) => (d === "OUT" ? l.creditCents : l.debitCents) > 0);
    const parts = draft && d ? draft.lines.filter((l) => l !== through) : [];
    return {
      kind: (draft ? (d ?? "ENTRY") : "OUT") as Kind,
      name: draft?.name ?? "",
      through: through ? through.accountId : "",
      parts: parts.length ? parts.map((l) => row({ ...l, debitCents: l.debitCents + l.creditCents, creditCents: 0 })) : [row()],
      grid: draft && !d ? draft.lines.map(row) : [row(), row()],
      frequency: draft?.frequency ?? ("MONTHLY" as Frequency),
      firstOn: draft ? toInputDate(draft.firstOn) : today,
      ends: !!draft?.lastOn,
      lastOn: draft?.lastOn ? toInputDate(draft.lastOn) : today,
      monthEnd: draft?.monthEnd ?? false,
      auto: draft?.auto ?? true,
    };
  };
  const [f, setF] = useState(seed);
  const [tried, setTried] = useState(false);
  const set = <K extends keyof typeof f>(k: K) => (v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  const entry = f.kind === "ENTRY";
  const rows = entry ? f.grid : f.parts;
  const setRows = entry ? set("grid") : set("parts");
  const total = rows.reduce((n, r) => n + cents(r.debit), 0);
  const credits = rows.reduce((n, r) => n + cents(r.credit), 0);
  const gap = (r: Row) =>
    !r.accountId
      ? "Pick an account."
      : malformed(r.debit) || (entry && malformed(r.credit))
        ? "Type an amount, like 1,200."
        : (cents(r.debit) > 0) === (entry && cents(r.credit) > 0)
          ? entry
            ? "Type a debit or a credit."
            : "Type an amount, like 1,200."
          : null;
  const wrong = {
    name: f.name.trim() ? null : "Say what it is.",
    through: entry || f.through ? null : "Pick the account.",
  };
  const unbalanced = entry && total !== credits && rows.every((r) => !gap(r)) ? `Debits must equal credits: they're ${formatUSD(Math.abs(total - credits))} apart.` : null;
  const complete = !wrong.name && !wrong.through && !unbalanced && rows.every((r) => !gap(r));

  const firstOn = ledgerDay(f.firstOn)!;
  const monthEnds = canBeMonthEnd({ frequency: f.frequency, firstOn });
  const from = draft?.fromEntryId ? draft.firstOn : null;
  const dates: Schedule = {
    frequency: f.frequency,
    firstOn,
    lastOn: f.ends ? ledgerDay(f.lastOn)! : null,
    monthEnd: monthEnds && f.monthEnd,
  };
  const waiting = draft?.waiting ?? [];
  const schedule: Schedule & Progress = {
    ...dates,
    handledThrough: draft?.id ? carriedOver({ frequency: draft.frequency!, handledThrough: draft.handledThrough ?? null, waiting }, dates) : from,
    waiting,
  };
  const now = ledgerDay(today)!;
  const due = outstanding(schedule, now).filter((d) => !closedThrough || d > ledgerDay(closedThrough)!).length;
  const coming: Date[] = [];
  for (let d = nextAfter(schedule, schedule.handledThrough && schedule.handledThrough > now ? schedule.handledThrough : now); d && coming.length < 3; d = nextAfter(schedule, d)) coming.push(d);

  return (
    <FormDialog
      trigger={children}
      title={draft?.id ? "Edit recurring entry" : "Add a recurring entry"}
      description={
        draft?.id
          ? "A change is to the ones still to come. What is booked already stays as it is."
          : draft?.fromEntryId
            ? `The one on ${formatDate(draft.firstOn)} is in the books already. This books the ones after it.`
            : "Something the books need again and again, and no connected bank brings in."
      }
      submitLabel={draft?.id ? "Save" : "Add"}
      wide
      startOpen={startOpen}
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      // The link that opened it has done its work: a reload shouldn't open it again.
      onClosed={startOpen ? () => router.replace("/recurring") : undefined}
      onOpen={() => {
        if (draft) setF(seed());
        setTried(false);
      }}
      onSubmit={() => {
        setTried(true);
        if (!complete) return null;
        const part = (r: Row) => (f.kind === "OUT" ? { debitCents: cents(r.debit), creditCents: 0 } : { debitCents: 0, creditCents: cents(r.debit) });
        const lines: Line[] = entry
          ? rows.map((r) => ({ accountId: r.accountId, debitCents: cents(r.debit), creditCents: cents(r.credit), memo: r.memo }))
          : [
              ...rows.map((r) => ({ accountId: r.accountId, ...part(r) })),
              { accountId: f.through, debitCents: f.kind === "IN" ? total : 0, creditCents: f.kind === "OUT" ? total : 0 },
            ];
        return async () => {
          const r = await saveRecurring(
            workspaceId,
            {
              name: f.name,
              direction: entry ? null : f.kind,
              lines,
              frequency: f.frequency,
              firstOn: f.firstOn,
              lastOn: f.ends ? f.lastOn : null,
              monthEnd: schedule.monthEnd,
              auto: f.auto,
            },
            { id: draft?.id, fromEntryId: draft?.fromEntryId }
          );
          if (r.ok) {
            toast.success(r.message);
            if (!draft) setF(seed());
          }
          return r;
        };
      }}
    >
      <ToggleGroup type="single" spacing={0} variant="outline" size="sm" value={f.kind} onValueChange={(v) => v && set("kind")(v as Kind)} aria-label="What it books">
        <ToggleGroupItem value="OUT">Money out</ToggleGroupItem>
        <ToggleGroupItem value="IN">Money in</ToggleGroupItem>
        <ToggleGroupItem value="ENTRY">Journal entry</ToggleGroupItem>
      </ToggleGroup>
      <TextField required label="Name" value={f.name} onChange={set("name")} placeholder={entry ? "Month-end accrual" : "Workshop rent"} maxLength={200} error={tried ? wrong.name : null} hint="Each one it books is called this." />
      {!entry && (
        <FormField required label={f.kind === "OUT" ? "Paid from" : "Received into"} error={tried ? wrong.through : null} hint="A bank or card that isn't connected. A connected one sends its own payments.">
          {(a) => (
            <AccountCombobox {...a} accounts={funds} groups={FUNDS} value={f.through} onChange={set("through")} placeholder="Which account…" aria-label={f.kind === "OUT" ? "Paid from" : "Received into"} className="w-full" />
          )}
        </FormField>
      )}
      <Rows rows={rows} onChange={setRows} entry={entry} accounts={entry ? accounts : accounts.filter((a) => a.id !== f.through)} wrong={tried ? gap : () => null} />
      {tried && unbalanced && <FieldError>{unbalanced}</FieldError>}

      <div className="grid gap-4 sm:grid-cols-2">
        <FormField label="How often">
          {(a) => (
            <Select value={f.frequency} onValueChange={(v) => set("frequency")(v as Frequency)}>
              <SelectTrigger {...a} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(FREQUENCIES).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </FormField>
        <DateField required label="First date" value={f.firstOn} onChange={set("firstOn")} />
      </div>
      {monthEnds && <CheckField label="Always on the month's last day" hint={`Off, it stays on the ${firstOn.getUTCDate()}th.`} checked={f.monthEnd} onChange={set("monthEnd")} />}
      <CheckField label="It ends" checked={f.ends} onChange={set("ends")} />
      {f.ends && <DateField label="Last date" value={f.lastOn} onChange={set("lastOn")} />}
      <CheckField
        label="Book it by itself"
        hint={f.auto ? "On the day it is due. Off, it waits on this page until you press Book." : "It waits on this page until you press Book, or skip it."}
        checked={f.auto}
        onChange={set("auto")}
      />
      <p className="rounded-md bg-muted/60 px-3 py-2 text-sm" aria-live="polite">
        {due > 0 && (f.auto ? `${due} due already, booked when you save. ` : `${due} due already, and will wait for you. `)}
        {coming.length > 0 ? `Next: ${coming.map(formatDate).join("; ")}${coming.length === 3 ? "…" : "."}` : "Nothing to come after today."}
      </p>
    </FormDialog>
  );
}

// Hoisted: an inline array would defeat AccountCombobox's useMemo (L18).
const FUNDS = [
  { type: "ASSET" as const, label: "Bank" },
  { type: "LIABILITY" as const, label: "Card or other liability" },
];

/** What it was for, in one line or more; for a journal entry, its debits and credits. */
function Rows({ rows, onChange, entry, accounts, wrong }: { rows: Row[]; onChange: (rows: Row[]) => void; entry: boolean; accounts: AccountOption[]; wrong: (r: Row) => string | null }) {
  const id = useId();
  const least = entry ? 2 : 1;
  const list = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const patch = (key: string, p: Partial<Row>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...p } : r)));
  function remove(key: string, i: number) {
    flushSync(() => onChange(rows.filter((x) => x.key !== key)));
    // The pressed button is gone: focus the one now in its place, or the
    // button that adds a line once none are left, not the top of the dialog (R-M60).
    const left = list.current?.querySelectorAll<HTMLButtonElement>("[data-remove]") ?? [];
    (left[Math.min(i, left.length - 1)] ?? addButton.current)?.focus();
  }
  const amount = (r: Row, i: number, side: "debit" | "credit", label: string, error: string | null) => (
    <Input
      className="w-full text-right font-mono"
      inputMode="decimal"
      autoComplete="off"
      placeholder={entry ? label : "0.00"}
      aria-label={`Line ${i + 1} ${label.toLowerCase()}`}
      aria-invalid={error && r.accountId ? true : undefined}
      aria-describedby={error ? `${id}-${r.key}` : undefined}
      value={r[side]}
      onChange={(e) => patch(r.key, { [side]: e.target.value, ...(entry ? { [side === "debit" ? "credit" : "debit"]: "" } : {}) })}
    />
  );
  return (
    <div ref={list} className="grid gap-2" role="group" aria-label={entry ? "Debits and credits" : "What it is for"}>
      <span className="text-sm leading-snug font-medium" aria-hidden="true">
        {entry ? "Debits and credits" : "What it is for"}
      </span>
      {rows.map((r, i) => {
        const error = wrong(r);
        return (
          <div key={r.key}>
            <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
              <AccountCombobox
                accounts={accounts}
                value={r.accountId}
                onChange={(accountId) => patch(r.key, { accountId })}
                aria-label={`Line ${i + 1} account`}
                aria-required
                // The amount beside it is marked instead once an account is picked.
                aria-invalid={!!error && !r.accountId}
                aria-describedby={error && !r.accountId ? `${id}-${r.key}` : undefined}
                className="w-full min-w-0 sm:flex-1"
              />
              <div className="flex min-w-0 flex-1 gap-2 sm:w-56 sm:flex-none">
                {amount(r, i, "debit", entry ? "Debit" : "Amount", error)}
                {entry && amount(r, i, "credit", "Credit", error)}
              </div>
              {rows.length > least && (
                <Button type="button" variant="ghost" size="icon-sm" data-remove className="text-muted-foreground" aria-label={`Remove line ${i + 1}`} onClick={() => remove(r.key, i)}>
                  <Trash2 />
                </Button>
              )}
            </div>
            {error && (
              <FieldError id={`${id}-${r.key}`} className="mt-1 text-xs">
                {error}
              </FieldError>
            )}
          </div>
        );
      })}
      <Button ref={addButton} type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => onChange([...rows, row()])}>
        <Plus />
        {entry ? "Add line" : "Split it"}
      </Button>
    </div>
  );
}
