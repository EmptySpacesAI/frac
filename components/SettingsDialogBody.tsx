"use client";

import { FISCAL_MONTHS } from "@/lib/fiscalYear";
import { useId, useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { CircleAlert } from "lucide-react";
import { runAction } from "@/lib/runAction";
import { deleteCompany, renameCompany, setAiEnabled, setBusinessType, setFiscalYear, setTimeZone } from "@/app/(app)/workspaceActions";
import CompanyKindFields, { missingKind } from "@/components/CompanyKindFields";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { FieldGroup } from "@/components/ui/field";
import { profileLabel, type CompanyProfile } from "@/lib/companyProfile";
import { TIME_ZONES } from "@/lib/period";
import { BRAND } from "@/lib/brand";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import ThemeToggle from "@/components/ThemeToggle";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";

/** What SettingsDialogProvider is given about the company, and hands on. */
export type GeneralSettings = {
  workspace: { id: string; name: string };
  isOwner: boolean;
  /** What the company is (lib/workspaces.ts → profileOf); null when it hasn't said. */
  profile: CompanyProfile | null;
  /** The company's IANA zone (lib/settings.ts → companyTimeZone). */
  timeZone: string;
  /** The month the fiscal year starts in, 1 to 12 (lib/settings.ts → fiscalStartMonth). */
  fiscalStart: number;
  /** Whether AI is on for the company; null where this server has no key for it (lib/ai/config.ts). */
  ai: boolean | null;
};

/**
 * Settings → General itself: the dialog and every setting in it. A file of its
 * own because SettingsDialog.tsx, which holds whether it is open, is loaded by
 * every page, and this is fetched the first time somebody opens it. The dialog's
 * frame is here with its settings, not left behind with the provider, so that
 * nothing shows until all of it can: a frame that opened empty would grow, and
 * move, as the settings arrived.
 */
export default function SettingsDialogBody({
  open,
  onOpenChange,
  onCloseAutoFocus,
  workspace,
  isOwner,
  timeZone,
  fiscalStart,
  profile,
  ai,
}: GeneralSettings & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Hands focus back to whatever opened it (hooks/use-focus-return). */
  onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Focus goes to the dialog itself, not its first field: that would
          select the company name, one keystroke from replacing it. */}
      <DialogContent
        className="gap-0 p-0 sm:max-w-lg"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement).focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader className="p-6 pb-4">
          <DialogTitle>General</DialogTitle>
          <DialogDescription>{workspace.name}</DialogDescription>
        </DialogHeader>
        <Separator />
        {/* Mounted per open, so the field starts from the saved name. */}
        <CompanyName workspaceId={workspace.id} name={workspace.name} isOwner={isOwner} />
        <Separator />
        <CompanyKind workspaceId={workspace.id} profile={profile} isOwner={isOwner} />
        <Separator />
        <CompanyTimeZone workspaceId={workspace.id} timeZone={timeZone} isOwner={isOwner} />
        <Separator />
        <FiscalYear workspaceId={workspace.id} fiscalStart={fiscalStart} isOwner={isOwner} />
        {ai !== null && (
          <>
            <Separator />
            <AiSwitch workspaceId={workspace.id} on={ai} isOwner={isOwner} />
          </>
        )}
        <Separator />
        <Row label="Theme" hint="For this browser. System follows your device.">
          <ThemeToggle />
        </Row>
        {isOwner && (
          <>
            <Separator />
            <DeleteCompany workspaceId={workspace.id} name={workspace.name} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Why a setting wasn't saved, said in the dialog, under the setting. Not a
 * toast: one raised over a modal dialog is outside it, where a screen reader
 * doesn't go and the keyboard can't reach to dismiss it.
 */
function Refused({ children, className }: { children: string | null; className?: string }) {
  if (!children) return null;
  return (
    <Alert variant="destructive" className={className}>
      <CircleAlert />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function Row({
  label,
  hint,
  htmlFor,
  hintId,
  error = null,
  children,
}: {
  label: string;
  hint: string;
  htmlFor?: string;
  /** For the control's aria-describedby, so the hint is read with it (R-L90). */
  hintId?: string;
  /** Why the last change here was refused. */
  error?: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-6 py-5">
      <div className="min-w-0">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-sm font-medium">
            {label}
          </label>
        ) : (
          <div className="text-sm font-medium">{label}</div>
        )}
        <p id={hintId} className="mt-0.5 text-xs text-muted-foreground">
          {hint}
        </p>
      </div>
      {children}
      <Refused className="w-full">{error}</Refused>
    </div>
  );
}

function CompanyName({ workspaceId, name, isOwner }: { workspaceId: string; name: string; isOwner: boolean }) {
  const id = useId();
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const dirty = value.trim() !== name && value.trim() !== "";

  // The action revalidates the layout; its response carries the new name to
  // the sidebar and to `name` here (M37).
  function save(e: React.FormEvent) {
    e.preventDefault();
    if (!dirty || pending) return;
    setError(null);
    start(async () => {
      const r = await runAction(() => renameCompany(workspaceId, value), { quiet: true });
      if (r.ok) toast.success(r.message);
      else setError(r.error);
    });
  }

  return (
    <Row
      label="Company name"
      hint={isOwner ? "The name on every report." : "The name on every report. An owner can change it."}
      htmlFor={id}
      hintId={`${id}-hint`}
      error={error}
    >
      <form onSubmit={save} className="flex w-full items-center gap-2">
        <Input
          id={id}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          maxLength={80}
          disabled={!isOwner}
          autoComplete="off"
          aria-describedby={`${id}-hint`}
        />
        {isOwner && (
          // aria-disabled, not disabled: saved, the name is no longer
          // changed, and a disabled Save would drop focus to the top (R-M60).
          <Button type="submit" variant="outline" aria-disabled={!dirty || pending}>
            {pending && <Spinner />}
            Save
          </Button>
        )}
      </form>
    </Row>
  );
}

/**
 * What the company is. Saved with a button, not on change: it adds accounts
 * to the chart and changes where an owner's money books.
 */
function CompanyKind({ workspaceId, profile, isOwner }: { workspaceId: string; profile: CompanyProfile | null; isOwner: boolean }) {
  const [entityType, setEntityType] = useState(profile?.entityType ?? null);
  const [industry, setIndustry] = useState(profile?.industry ?? null);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Save is never disabled: saved, the form is unchanged, and a button that
  // went disabled under the keyboard dropped focus to the top (R-M60). Pressed
  // with nothing to save, it says why instead: what is missing, under its
  // list, or that nothing has changed.
  const [tried, setTried] = useState(false);
  const [unchanged, setUnchanged] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const statusId = useId();
  const missing = missingKind(entityType, industry);
  const ready = !missing.entityType && !missing.industry;
  const changed = entityType !== (profile?.entityType ?? null) || (entityType !== "NONPROFIT" && industry !== (profile?.industry ?? null));

  function save(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    if (!ready) {
      flushSync(() => setTried(true));
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    if (!changed) return setUnchanged(true);
    start(async () => {
      const r = await runAction(() => setBusinessType(workspaceId, { entityType, industry: industry ?? "OTHER" }), { quiet: true });
      if (r.ok) toast.success(r.message);
      else setError(r.error);
    });
  }

  if (!isOwner) {
    return (
      <Row label="Business type" hint="Sets the owner's accounts and the tax form. An owner can change it.">
        <span className="text-sm text-muted-foreground">{profile ? profileLabel(profile) : "Not set"}</span>
      </Row>
    );
  }
  return (
    <form ref={form} onSubmit={save} noValidate className="space-y-4 px-6 py-5">
      <div>
        <div className="text-sm font-medium">Business type</div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {profile
            ? "Changing it adds the accounts the new kind of business uses and renames the owner's accounts. Nothing is removed and no transaction moves."
            : "Not set yet. Setting it adds the owner's accounts and your industry's, and lines the books up with your tax form."}
        </p>
      </div>
      <FieldGroup className="gap-4">
        <CompanyKindFields
          entityType={entityType}
          industry={industry}
          onEntityType={(v) => {
            setEntityType(v);
            setUnchanged(false);
          }}
          onIndustry={(v) => {
            setIndustry(v);
            setUnchanged(false);
          }}
          errors={tried ? missing : undefined}
        />
      </FieldGroup>
      <Refused>{error}</Refused>
      <div className="flex items-center gap-3">
        <Button type="submit" size="sm" aria-disabled={pending} aria-describedby={statusId}>
          {pending && <Spinner />}
          {pending ? "Saving…" : "Save"}
        </Button>
        {/* Always here, its words changing, so it is read as well as seen. */}
        <p id={statusId} role="status" className="text-xs text-muted-foreground">
          {unchanged && !changed ? "Nothing has changed since it was saved." : ""}
        </p>
      </div>
    </form>
  );
}

/**
 * The month the fiscal year starts in: where YTD and QTD start, and where the
 * statements close a year into retained earnings (lib/fiscalYear.ts).
 */
function FiscalYear({ workspaceId, fiscalStart, isOwner }: { workspaceId: string; fiscalStart: number; isOwner: boolean }) {
  const hintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function change(next: string) {
    const month = Number(next);
    if (month === fiscalStart || pending) return;
    setError(null);
    start(async () => {
      const r = await runAction(() => setFiscalYear(workspaceId, month), { quiet: true });
      if (r.ok) toast.success(r.message);
      else setError(r.error);
    });
  }

  return (
    <Row
      label="Fiscal year starts"
      hint={
        isOwner
          ? "The first month of your tax year: January for most businesses. Reports, YTD and the year-end close follow it. No transaction changes."
          : "The first month of the tax year. An owner can change it."
      }
      hintId={hintId}
      error={error}
    >
      {/* Not disabled while it saves, as the time zone isn't (R-M60). */}
      <Select value={String(fiscalStart)} onValueChange={change} disabled={!isOwner}>
        <SelectTrigger className="w-56" aria-label="Fiscal year starts" aria-describedby={hintId}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {FISCAL_MONTHS.map((m) => (
            <SelectItem key={m.value} value={String(m.value)}>
              {m.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}

/**
 * AI on or off for the company. What is sent, and to whom, is said here in
 * full before anything is: this text, lib/ai/ and docs/ai.md → "What is sent"
 * have to agree.
 */
function AiSwitch({ workspaceId, on, isOwner }: { workspaceId: string; on: boolean; isOwner: boolean }) {
  const hintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function change() {
    if (pending) return;
    setError(null);
    start(async () => {
      const r = await runAction(() => setAiEnabled(workspaceId, !on), { quiet: true });
      if (r.ok) toast.success(r.message);
      else setError(r.error);
    });
  }

  return (
    <div className="space-y-3 px-6 py-5">
      <div className="flex items-center justify-between gap-6">
        <div className="text-sm font-medium">
          AI help <span className="font-normal text-muted-foreground">· {on ? "On" : "Off"}</span>
        </div>
        {isOwner && (
          <Button variant="outline" size="sm" onClick={change} aria-disabled={pending} aria-describedby={hintId}>
            {pending && <Spinner />}
            {on ? "Turn off AI" : "Turn on AI"}
          </Button>
        )}
      </div>
      <Refused>{error}</Refused>
      <div id={hintId} className="space-y-2 text-xs text-muted-foreground">
        <p>
          Adds Ask, a chat that answers questions from your books, and suggests a category for payees {BRAND.name}{" "}
          doesn&rsquo;t know. It never changes the books: you accept a suggestion or you don&rsquo;t.
        </p>
        <p>It runs on Claude, made by Anthropic. When someone here uses it, this is sent to Anthropic:</p>
        <ul className="list-disc space-y-1 pl-4">
          <li>
            For a question: the question, the conversation so far, and whatever in your books it takes to answer it.
            That can be balances, reports, transactions with their amounts and people&rsquo;s names, invoices and
            bills with who they are for and from, and inventory items.
          </li>
          <li>
            For a suggestion: payees&rsquo; names as your bank writes them, your chart of accounts and your type of
            business. No amounts.
          </li>
        </ul>
        <p>Never bank logins or what is in attached files.</p>
        {!isOwner && <p>An owner can turn it {on ? "off" : "on"}.</p>}
      </div>
    </div>
  );
}

/**
 * Deletes the company for good (S64). Behind a typed name, with the export
 * pointed out first: nothing can bring the books back.
 */
function DeleteCompany({ workspaceId, name }: { workspaceId: string; name: string }) {
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const deleteRef = useRef<HTMLButtonElement>(null);

  function remove(e: React.FormEvent) {
    e.preventDefault();
    if (typed.trim() !== name || pending) return;
    setError(null);
    start(async () => {
      // Deleted, the action redirects and nothing comes back here.
      const r = await runAction(() => deleteCompany(workspaceId, typed), { quiet: true });
      if (!r.ok) setError(r.error);
    });
  }

  // Each of Delete… and Cancel swaps itself out; focus follows to what
  // replaced it rather than dropping to the top of the dialog (R-M60).
  function cancel() {
    if (pending) return;
    flushSync(() => setConfirming(false));
    deleteRef.current?.focus();
  }

  if (!confirming) {
    return (
      <Row label="Delete company" hint="Its books, bank connections, receipts and team, for good.">
        {/* The destructive variant, not red text on the outline button: that
            was 4.3:1 on the dialog in dark mode, 3.4:1 hovered. */}
        <Button ref={deleteRef} variant="destructive" onClick={() => setConfirming(true)}>
          Delete…
        </Button>
      </Row>
    );
  }
  return (
    <form onSubmit={remove} className="space-y-3 px-6 py-5">
      <label htmlFor={id} className="block text-sm">
        This deletes <span className="font-medium">{name}</span> and everything in it — no undo. Download what you
        want to keep first (Reports → Year-end). Type the company&rsquo;s name to confirm.
      </label>
      <div className="flex items-center gap-2">
        {/* autoFocus: it takes the place of the Delete… just pressed. */}
        <Input id={id} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoFocus />
        <Button type="submit" variant="destructive" disabled={typed.trim() !== name} aria-disabled={pending}>
          {pending && <Spinner />}
          Delete
        </Button>
        <Button type="button" variant="ghost" onClick={cancel} aria-disabled={pending}>
          Cancel
        </Button>
      </div>
      <Refused>{error}</Refused>
    </form>
  );
}

const US_ZONE: Record<string, string> = {
  "America/New_York": "Eastern — New York",
  "America/Chicago": "Central — Chicago",
  "America/Denver": "Mountain — Denver",
  "America/Phoenix": "Arizona — Phoenix",
  "America/Los_Angeles": "Pacific — Los Angeles",
  "America/Anchorage": "Alaska — Anchorage",
  "Pacific/Honolulu": "Hawaii — Honolulu",
};
const zoneLabel = (z: string) => US_ZONE[z] ?? (z.split("/").pop() ?? z).replace(/_/g, " ");

/**
 * The company's time zone (S36): the day a bank's evening transaction is
 * booked on, and where "this month" starts on the Overview.
 */
function CompanyTimeZone({ workspaceId, timeZone, isOwner }: { workspaceId: string; timeZone: string; isOwner: boolean }) {
  const hintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const zones: readonly string[] = (TIME_ZONES as readonly string[]).includes(timeZone) ? TIME_ZONES : [timeZone, ...TIME_ZONES];

  function change(next: string) {
    if (next === timeZone || pending) return;
    setError(null);
    start(async () => {
      const r = await runAction(() => setTimeZone(workspaceId, next), { quiet: true });
      if (r.ok) toast.success(r.message);
      else setError(r.error);
    });
  }

  return (
    <Row
      label="Time zone"
      hint={
        isOwner
          ? "The day a bank's timestamp is booked on, from the next sync. Your bank's own zone is usually right."
          : "The day a bank's timestamp is booked on. An owner can change it."
      }
      hintId={hintId}
      error={error}
    >
      {/* Not disabled while it saves: the list hands focus back to its
          trigger as it closes, and a disabled one can't take it (R-M60). */}
      <Select value={timeZone} onValueChange={change} disabled={!isOwner}>
        <SelectTrigger className="w-56" aria-label="Time zone" aria-describedby={hintId}>
          <SelectValue placeholder={zoneLabel(timeZone)} />
        </SelectTrigger>
        <SelectContent>
          {zones.map((z) => (
            <SelectItem key={z} value={z}>
              {zoneLabel(z)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}
