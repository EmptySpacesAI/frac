import Link from "next/link";
import { Check } from "lucide-react";
import type { SetupStatus } from "@/lib/setup";
import type { SyncTarget } from "@/lib/syncWorkspace";
import { cn } from "@/lib/utils";
import BankLogo, { BANK_LABEL } from "@/components/BankLogo";
import CopyButton from "@/components/CopyButton";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import SyncNow from "./SyncNow";
import { BRAND } from "@/lib/brand";

// The Overview of a company with nothing booked yet: the steps between an
// empty chart of accounts and a first screen of burn and runway, and what that
// screen will show. Once anything is booked, the page is the dashboard.

const BANKS: Array<{ target: SyncTarget; detail: string }> = [
  { target: "brex", detail: "Checking and card" },
  { target: "ramp", detail: "Cards" },
  { target: "mercury", detail: "Checking, savings and IO card" },
  { target: "meow", detail: "Business checking" },
  { target: "wise", detail: "Every currency" },
  { target: "simplefin", detail: "Any other US bank" },
];

type Step = {
  title: string;
  done: boolean;
  /** Said beside the title once the step is done. */
  result?: string;
  body: React.ReactNode;
};

export default function SetupView({
  workspaceId,
  companyName,
  isOwner,
  status,
  mcpUrl,
}: {
  workspaceId: string;
  companyName: string;
  isOwner: boolean;
  status: SetupStatus;
  mcpUrl: string;
}) {
  const connected = new Set(status.banks.map((b) => b.target));
  const steps: Step[] = [
    {
      title: "Books opened",
      done: true,
      result: `${status.accounts} accounts`,
      body: (
        <>
          <p>
            A chart of accounts for your kind of business: the owner&rsquo;s accounts, your industry&rsquo;s income and
            costs, and a tax line on each. Settings has the business type.
          </p>
          <Button variant="outline" size="sm" asChild className="mt-3">
            <Link href="/accounts">Review the chart of accounts</Link>
          </Button>
          <p className="mt-3">
            Moving from QuickBooks, Xero, Wave or GnuCash? The chart of accounts has <span className="font-medium">Import your books</span>, which
            brings your accounts and history over.
          </p>
        </>
      ),
    },
    {
      title: "Connect a bank",
      done: status.banks.length > 0,
      result: status.banks.map((b) => BANK_LABEL[b.target]).join(", "),
      body: (
        <>
          <p>
            {status.banks.length > 0
              ? "Connected. The first sync pulls your history (Meow's last year — match an older account to a statement); after that, feeds sync twice a day."
              : `Paste an API key from your bank or card. ${BRAND.name} only ever reads with it — it never moves money — checks it with them, stores it encrypted, and pulls your history.`}
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {BANKS.map(({ target, detail }) => {
              const isConnected = connected.has(target);
              const inner = (
                <>
                  <BankLogo target={target} className="size-8" />
                  <span className="min-w-0">
                    <span className="block font-medium text-foreground">{BANK_LABEL[target]}</span>
                    <span className="block truncate text-xs" title={isConnected ? undefined : detail}>
                      {isConnected ? "Connected" : detail}
                    </span>
                  </span>
                  {isConnected && <Check aria-hidden className="ml-auto size-4 shrink-0 text-positive" />}
                </>
              );
              const tile = "flex items-center gap-3 border bg-background p-3 text-muted-foreground";
              // A member can't connect a bank (Integrations says so too), so
              // the tiles only link for an owner.
              return isOwner ? (
                <Link
                  key={target}
                  href={isConnected ? "/integrations" : `/integrations?connect=${target}`}
                  aria-label={isConnected ? `${BANK_LABEL[target]}: connected` : `Connect ${BANK_LABEL[target]}`}
                  className={cn(tile, "transition-colors hover:border-foreground/40 hover:bg-muted/50")}
                >
                  {inner}
                </Link>
              ) : (
                <div key={target} className={tile}>
                  {inner}
                </div>
              );
            })}
          </div>
          <p className="mt-3 text-xs">
            {!isOwner && "An owner connects banks. "}
            {status.banks.length > 0 && status.transactions === 0 ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                Nothing has come in yet.
                <SyncNow workspaceId={workspaceId} />
              </span>
            ) : (
              <>
                Banking elsewhere?{" "}
                <Link href="/accounts" className="underline underline-offset-2 hover:text-foreground">
                  Add the account as a bank
                </Link>{" "}
                (an asset, marked as a bank account), then import the file its bank lets you download (QBO, QFX, OFX or CSV) from the account&rsquo;s page — or{" "}
                <Link href="/transactions" className="underline underline-offset-2 hover:text-foreground">
                  add its transactions by hand
                </Link>
                .
              </>
            )}
          </p>
        </>
      ),
    },
    {
      title: "Connect your AI",
      done: status.assistants > 0,
      result: `${status.assistants} connected`,
      body: (
        <>
          <p>
            Give Claude, ChatGPT, Claude Code or Cursor this address. It signs in as you and can read every report, or
            keep the ledger with you.
          </p>
          <div className="mt-3 flex max-w-xl items-center gap-2">
            {/* Cut short on a phone; the title has it whole (R-L92). */}
            <code
              className="flex h-8 min-w-0 flex-1 items-center truncate border bg-background px-3 font-mono text-xs text-foreground"
              title={mcpUrl}
            >
              {mcpUrl}
            </code>
            <CopyButton text={mcpUrl} label="Copy the MCP address" />
          </div>
          <Button variant="outline" size="sm" asChild className="mt-3">
            <Link href="/mcp">Set up an assistant</Link>
          </Button>
        </>
      ),
    },
    {
      title: "Invite your team",
      done: status.teammates > 0,
      result: `${status.teammates} ${status.teammates === 1 ? "teammate" : "teammates"}`,
      body: (
        <>
          <p>As an owner, who can connect banks and close the year, or a member, who keeps the books.</p>
          {status.invited > 0 && (
            <p className="mt-2 text-xs">
              {status.invited} invited, not joined yet. {BRAND.name} doesn&rsquo;t email invitations — tell them to sign in with that
              address and accept.
            </p>
          )}
          {isOwner ? (
            <Button variant="outline" size="sm" asChild className="mt-3">
              <Link href="/team">Invite someone</Link>
            </Button>
          ) : (
            <p className="mt-3 text-xs">An owner invites people.</p>
          )}
        </>
      ),
    },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  const current = steps.findIndex((s) => !s.done);

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
      <Card className="gap-0 py-0">
        <CardHeader className="border-b py-4">
          <CardTitle as="h2">{`Set up ${companyName}`}</CardTitle>
          <CardDescription>
            {doneCount} of {steps.length} done
          </CardDescription>
          {/* Progress, one segment a step. The description above says it in words. */}
          <div aria-hidden className="col-span-full mt-2 flex gap-1">
            {steps.map((s) => (
              <span key={s.title} className={cn("h-1 flex-1", s.done ? "bg-positive" : "bg-foreground/10")} />
            ))}
          </div>
        </CardHeader>
        <ol className="p-5 sm:p-6">
          {steps.map((step, i) => {
            const isCurrent = i === current;
            const last = i === steps.length - 1;
            return (
              <li key={step.title} className="relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-4">
                {/* The line down to the next step: the order the steps go in. */}
                {!last && <span aria-hidden className="absolute top-8 bottom-1 left-[0.875rem] w-px bg-border" />}
                <span
                  className={cn(
                    "relative z-[1] flex size-7 items-center justify-center border bg-card",
                    step.done && "border-positive bg-positive/10 text-positive",
                    isCurrent && "border-primary"
                  )}
                >
                  {step.done ? (
                    <Check className="size-4" aria-hidden />
                  ) : (
                    <span aria-hidden className={cn("size-2", isCurrent ? "bg-primary" : "bg-muted-foreground/40")} />
                  )}
                </span>
                <div className={cn("min-w-0", !last && "pb-7")}>
                  <h3 className="flex min-h-7 flex-wrap items-center gap-x-3 font-medium">
                    {step.title}
                    {step.done && step.result && (
                      <span className="text-xs font-normal text-muted-foreground">{step.result}</span>
                    )}
                    <span className="sr-only">{step.done ? "(done)" : isCurrent ? "(next)" : "(to do)"}</span>
                  </h3>
                  <div className="mt-1 text-sm text-muted-foreground">{step.body}</div>
                </div>
              </li>
            );
          })}
        </ol>
      </Card>

      <Preview />
    </div>
  );
}

// What this page becomes once money moves: the dashboard's figures, named and
// defined, waiting for their first numbers.
function Preview() {
  const figures = [
    { label: "Cash on hand", detail: "Every bank balance, in US dollars, with twelve months of history." },
    { label: "Burn", detail: "This month so far, against the same days of last month." },
    { label: "Runway", detail: "The month the cash runs out, at last month's burn." },
    { label: "Revenue", detail: "The last 30 days. Money raised isn't counted." },
  ];
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="border-b py-4">
        <CardTitle as="h2">Lights up after the first transaction</CardTitle>
        <CardDescription>What this page shows once money moves.</CardDescription>
      </CardHeader>
      <dl className="divide-y">
        {figures.map((f) => (
          <div key={f.label} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 px-5 py-4 sm:px-6">
            <dt className="font-medium">{f.label}</dt>
            <dd aria-hidden className="row-span-2 font-mono text-lg text-muted-foreground/60">
              $—
            </dd>
            <dd className="mt-0.5 text-sm text-muted-foreground">{f.detail}</dd>
          </div>
        ))}
      </dl>
      {/* A flat line where the cash chart will be. */}
      <div aria-hidden className="border-t px-5 py-5 sm:px-6">
        <svg viewBox="0 0 300 48" preserveAspectRatio="none" className="h-12 w-full text-muted-foreground/40">
          <line x1="0" y1="40" x2="300" y2="40" stroke="currentColor" strokeWidth="2" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
        </svg>
        <div className="mt-1 flex justify-between text-xs text-muted-foreground/70">
          <span>12 months ago</span>
          <span>Today</span>
        </div>
      </div>
    </Card>
  );
}
