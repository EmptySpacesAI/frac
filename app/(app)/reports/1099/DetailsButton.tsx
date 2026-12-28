"use client";

import { useId, useState, useTransition } from "react";
import { CircleAlert } from "lucide-react";
import { toast } from "sonner";
import Money from "@/components/Money";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import type { TaxParty } from "@/lib/form1099";
import { maskedTin, partyProblems, TIN_TYPE_KEYS, TIN_TYPES, US_STATES, type NameType, type PartyField, type PartyFields, type TinType } from "@/lib/form1099Fields";
import { runAction } from "@/lib/runAction";
import { removeContractorDetails, saveContractorDetails, savePayerDetails } from "./actions";

/** A payee of the year that is nobody's yet, or this contractor's. */
export type PayeeChoice = { payee: string; totalCents: number };

type Props = {
  workspaceId: string;
  party: TaxParty | null;
  /** The button's words, and who it is for when read on its own. */
  label: string;
  about: string;
} & ({ who: "company"; companyName: string } | { who: "contractor"; payee: string; choices: PayeeChoice[] });

const NOTHING: PartyFields = {
  nameType: "B",
  businessName: "",
  firstName: "",
  middleName: "",
  lastName: "",
  tinType: null,
  tin: "",
  address1: "",
  address2: "",
  city: "",
  state: "",
  zip: "",
  phone: "",
};

/** The company's or a contractor's details for a 1099-NEC, in a dialog. The form is made when it opens, so it always starts from what is saved. */
export default function DetailsButton(props: Props) {
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => !pending && setOpen(o)}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          {props.label}
          <span className="sr-only">: {props.about}</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DetailsForm {...props} pending={pending} start={start} close={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function DetailsForm(props: Props & { pending: boolean; start: (fn: () => Promise<void>) => void; close: () => void }) {
  const { workspaceId, party, pending, start, close } = props;
  const company = props.who === "company";
  const id = useId();
  const [v, setV] = useState<PartyFields>(() =>
    party
      ? { ...NOTHING, ...Object.fromEntries(Object.keys(NOTHING).filter((k) => k !== "tin").map((k) => [k, party[k as keyof TaxParty]])) }
      : { ...NOTHING, ...(company ? { businessName: props.companyName, tinType: "EIN" as const } : { nameType: "I" as const, tinType: "SSN" as const }) }
  );
  const [needs, setNeeds] = useState(party?.needs1099 ?? true);
  // The year's payees, and any of theirs the year has no payment to.
  const choices = company
    ? []
    : [...props.choices, ...(party?.payeeKeys ?? []).filter((k) => !props.choices.some((c) => c.payee === k)).map((payee) => ({ payee, totalCents: 0 }))];
  const [theirs, setTheirs] = useState<string[]>(() => (company ? [] : (party?.payeeKeys ?? [props.payee])));
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const problems = tried ? partyProblems(v) : {};
  const set = <K extends PartyField>(k: K, value: PartyFields[K]) => setV((was) => ({ ...was, [k]: value }));

  function submit() {
    if (pending) return;
    const wrong = partyProblems(v);
    const first = Object.keys(wrong)[0];
    if (first) {
      setTried(true);
      document.getElementById(`${id}-${first}`)?.focus();
      return;
    }
    if (!company && theirs.length === 0) return setError("Choose the payments that are theirs.");
    setError(null);
    // A kind of number with no number says nothing yet.
    const input = { ...v, tinType: v.tin.trim() || party?.tinLast4 ? v.tinType : null };
    start(async () => {
      const r = await runAction(
        () => (company ? savePayerDetails(workspaceId, input) : saveContractorDetails(workspaceId, { ...input, id: party?.id ?? null, payeeKeys: theirs, needs1099: needs })),
        { quiet: true }
      );
      if (!r.ok) return setError(r.error);
      toast.success("Details saved");
      close();
    });
  }

  function remove() {
    if (pending || !party) return;
    start(async () => {
      const r = await runAction(() => removeContractorDetails(workspaceId, party.id), { quiet: true });
      if (!r.ok) return setError(r.error);
      toast.success("Details removed");
      close();
    });
  }

  const input = (k: Exclude<PartyField, "nameType" | "tinType" | "state">, label: string, extra: React.ComponentProps<typeof Input> & { hint?: string } = {}) => {
    const { hint, ...rest } = extra;
    return (
      <Field data-invalid={problems[k] ? true : undefined}>
        <FieldLabel htmlFor={`${id}-${k}`}>{label}</FieldLabel>
        <Input
          id={`${id}-${k}`}
          value={v[k]}
          onChange={(e) => set(k, e.target.value)}
          readOnly={pending}
          maxLength={200}
          // A browser fills in the person at the keyboard, not the contractor.
          autoComplete="off"
          aria-invalid={problems[k] ? true : undefined}
          aria-describedby={problems[k] || hint ? `${id}-${k}-said` : undefined}
          {...rest}
        />
        {problems[k] ? (
          <FieldError id={`${id}-${k}-said`}>{problems[k]}</FieldError>
        ) : (
          hint && (
            <FieldDescription id={`${id}-${k}-said`} className="text-xs">
              {hint}
            </FieldDescription>
          )
        )}
      </Field>
    );
  };

  return (
    <form
      className="grid gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{company ? "Your company, as the IRS knows it" : `1099 details for ${props.payee}`}</DialogTitle>
        <DialogDescription>
          {company
            ? "The payer on every 1099-NEC: the legal name and number on your tax return."
            : "As they wrote them on their W-9. Save what you have: the list says what is still missing."}
        </DialogDescription>
      </DialogHeader>

      <FieldGroup className="gap-4">
        {!company && (
          <Field>
            <FieldLabel htmlFor={`${id}-needs`}>Do they get a 1099-NEC?</FieldLabel>
            <Select value={needs ? "yes" : "no"} onValueChange={(x) => setNeeds(x === "yes")} disabled={pending}>
              <SelectTrigger id={`${id}-needs`} className="w-full" aria-describedby={`${id}-needs-hint`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="yes">Yes</SelectItem>
                <SelectItem value="no">No: a corporation, or not a US person</SelectItem>
              </SelectContent>
            </Select>
            <FieldDescription id={`${id}-needs-hint`} className="text-xs">
              Their W-9 says what they are. A law firm gets one even when it is a corporation.
            </FieldDescription>
          </Field>
        )}

        <Field>
          <FieldLabel htmlFor={`${id}-nameType`}>Name on the {company ? "return" : "W-9"}</FieldLabel>
          <Select value={v.nameType} onValueChange={(x) => set("nameType", x as NameType)} disabled={pending}>
            <SelectTrigger id={`${id}-nameType`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="I">A person&rsquo;s</SelectItem>
              <SelectItem value="B">A business&rsquo;s</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {v.nameType === "B" ? (
          input("businessName", "Legal business name")
        ) : (
          <div className="grid gap-4 sm:grid-cols-3">
            {input("firstName", "First name")}
            {input("middleName", "Middle (optional)")}
            {input("lastName", "Last name")}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field data-invalid={problems.tinType ? true : undefined}>
            <FieldLabel htmlFor={`${id}-tinType`}>Kind of number</FieldLabel>
            <Select value={v.tinType ?? ""} onValueChange={(x) => set("tinType", x as TinType)} disabled={pending}>
              <SelectTrigger
                id={`${id}-tinType`}
                className="w-full"
                aria-invalid={problems.tinType ? true : undefined}
                aria-describedby={problems.tinType ? `${id}-tinType-said` : undefined}
              >
                <SelectValue placeholder="Choose…" />
              </SelectTrigger>
              <SelectContent>
                {TIN_TYPE_KEYS.filter((t) => !company || t === "EIN" || t === "SSN").map((t) => (
                  <SelectItem key={t} value={t}>
                    {TIN_TYPES[t]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {problems.tinType && <FieldError id={`${id}-tinType-said`}>{problems.tinType}</FieldError>}
          </Field>
          {input("tin", "Taxpayer number", {
            inputMode: "numeric",
            maxLength: 20,
            spellCheck: false,
            className: "font-mono",
            placeholder: party?.tinLast4 && party.tinType ? maskedTin(party.tinType, party.tinLast4) : undefined,
            hint: party?.tinLast4 ? "On file. Leave it empty to keep it." : "Kept encrypted. Only the last four are shown again.",
          })}
        </div>

        {input("address1", "Street address")}
        {input("address2", "Apartment or suite (optional)")}
        <div className="grid gap-4 sm:grid-cols-[1fr_6rem_7rem]">
          {input("city", "City")}
          <Field data-invalid={problems.state ? true : undefined}>
            <FieldLabel htmlFor={`${id}-state`}>State</FieldLabel>
            <Select value={v.state} onValueChange={(x) => set("state", x)} disabled={pending}>
              <SelectTrigger
                id={`${id}-state`}
                className="w-full"
                aria-invalid={problems.state ? true : undefined}
                aria-describedby={problems.state ? `${id}-state-said` : undefined}
              >
                <SelectValue placeholder="—" />
              </SelectTrigger>
              <SelectContent>
                {US_STATES.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {problems.state && <FieldError id={`${id}-state-said`}>{problems.state}</FieldError>}
          </Field>
          {input("zip", "ZIP code", { inputMode: "numeric", maxLength: 10 })}
        </div>
        {company && input("phone", "Phone (optional)", { type: "tel", maxLength: 30, hint: "For a contractor with a question about their form." })}

        {!company && choices.length > 1 && (
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">Payments that are theirs</legend>
            <p className="text-xs text-muted-foreground">The bank may spell one person several ways. Tick every one that is them.</p>
            <div className="max-h-40 divide-y overflow-y-auto rounded-md border">
              {choices.map((c) => (
                <label key={c.payee} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={theirs.includes(c.payee)}
                    disabled={pending}
                    onChange={(e) => setTheirs((was) => (e.target.checked ? [...was, c.payee] : was.filter((k) => k !== c.payee)))}
                  />
                  <span className="min-w-0 flex-1 truncate">{c.payee}</span>
                  <span className="shrink-0 font-mono text-muted-foreground">{c.totalCents ? <Money cents={c.totalCents} /> : "—"}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
      </FieldGroup>

      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <DialogFooter className="sm:justify-between">
        {!company && party ? (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button type="button" variant="ghost" aria-disabled={pending} onClick={(e) => pending && e.preventDefault()}>
                Remove details
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Remove the details for {props.payee}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Their name, address and taxpayer number are deleted, and the number can&rsquo;t be brought back. Their payments stay in the
                  books and on this list.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep them</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={remove}>
                  Remove details
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : (
          <span className="hidden sm:block" />
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button type="button" variant="outline" aria-disabled={pending} onClick={() => !pending && close()}>
            Cancel
          </Button>
          <Button type="submit" aria-disabled={pending}>
            {pending && <Spinner />}
            Save
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}
