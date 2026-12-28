"use client";

import { useEffect, useId, useRef, useState, useTransition } from "react";
import { CircleAlert, CircleCheck } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import type { ApiTokenAccess } from "@/lib/apiTokens";
import { cn } from "@/lib/utils";
import { decide } from "./actions";

const ACCESS: Array<{ value: ApiTokenAccess; label: string; detail: string }> = [
  { value: "READ", label: "Read only", detail: "Sees everything, changes nothing." },
  { value: "WRITE", label: "Read & write", detail: "Can also categorise, add and correct." },
];

// The consent page's choices: which company, how much access, Allow or Deny.
// The action answers with where to go; this navigates there itself (see
// actions.ts for why it isn't a redirect).
export default function ConsentForm({
  query,
  companies,
  defaultCompany,
  requestedAccess,
  destination,
}: {
  query: string;
  companies: Array<{ id: string; name: string; viewOnly: boolean }>;
  defaultCompany: string;
  /** What the app asked for. Every MCP client asks for everything, so it isn't the default. */
  requestedAccess: ApiTokenAccess;
  destination: string;
}) {
  const id = useId();
  const [workspaceId, setWorkspaceId] = useState(defaultCompany);
  // Read only until the person chooses more (S72): every SDK-based client
  // asks for "read write", and Allow with the default granted write.
  const [access, setAccess] = useState<ApiTokenAccess>("READ");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ allowed: boolean; navigating: boolean } | null>(null);
  const [pending, start] = useTransition();
  // Which button is working, so its label can say so.
  const [pressed, setPressed] = useState<"allow" | "deny" | null>(null);
  const sentRef = useRef<HTMLDivElement>(null);
  // A viewer's assistant only reads, whichever box is ticked (S88), so write
  // isn't offered (R-L20).
  const viewOnly = companies.find((c) => c.id === workspaceId)?.viewOnly ?? false;
  const granted: ApiTokenAccess = viewOnly ? "READ" : access;

  // The buttons that had focus are gone; the message takes it (R-M60).
  useEffect(() => {
    if (sent) sentRef.current?.focus();
  }, [sent]);

  function submit(allow: boolean) {
    // aria-disabled rather than disabled, so the pressed button keeps focus (R-M60).
    if (pending) return;
    setError(null);
    setPressed(allow ? "allow" : "deny");
    start(async () => {
      // Quiet: the error shows above the buttons, not in a toast too (R-L94).
      const r = await runAction(() => decide(query, { allow, workspaceId, access: granted }), { quiet: true });
      if (!r.ok) return setError(r.error);
      setSent({ allowed: allow, navigating: r.redirect !== null });
      if (r.redirect !== null) window.location.assign(r.redirect);
    });
  }

  if (sent) {
    // A desktop app's own page or scheme takes over from here, and this tab
    // stays behind: say what happened.
    return (
      <Alert ref={sentRef} tabIndex={-1} className="outline-none">
        <CircleCheck />
        <AlertDescription>
          {/* "Allowed", not "Connected": the app has a code, and has yet to swap it for its access. */}
          {sent.allowed ? "Allowed. " : "Not connected. "}
          {sent.navigating
            ? `Taking you back to ${destination} — if nothing happens, return to the app and close this tab.`
            : "Return to the app and close this tab."}
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-5">
      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={id}>Company</FieldLabel>
          {companies.length === 1 ? (
            // It takes focus like any field, so it shows it (R-M59).
            <input
              id={id}
              readOnly
              value={companies[0].name}
              className="rounded-sm bg-transparent text-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            />
          ) : (
            <Select value={workspaceId} onValueChange={setWorkspaceId}>
              <SelectTrigger id={id} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {companies.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium">
            Access
            {requestedAccess === "WRITE" && (
              <span className="ml-1 font-normal text-muted-foreground">— the app asked for read &amp; write</span>
            )}
          </legend>
          {ACCESS.map((a) => {
            const off = viewOnly && a.value === "WRITE";
            return (
              <label
                key={a.value}
                className={cn(
                  "flex items-start gap-3 rounded-md border p-3 text-sm transition-colors",
                  off ? "cursor-not-allowed" : "cursor-pointer",
                  granted === a.value ? "border-primary bg-primary/5" : !off && "hover:bg-muted/50"
                )}
              >
                <input
                  type="radio"
                  name="access"
                  value={a.value}
                  checked={granted === a.value}
                  disabled={off}
                  onChange={() => setAccess(a.value)}
                  className={cn("mt-0.5 accent-primary", off && "opacity-60")}
                />
                <span>
                  {/* Only the choice that is off is dimmed: why it is off is information, and stays at full contrast. */}
                  <span className={cn("font-medium", off && "opacity-60")}>{a.label}</span>
                  <span className="block text-muted-foreground">
                    {off ? "You can view this company's books only, so its assistant can only read." : a.detail}
                  </span>
                </span>
              </label>
            );
          })}
        </fieldset>
      </FieldGroup>

      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={() => submit(false)} aria-disabled={pending}>
          {pending && pressed === "deny" && <Spinner />}
          {pending && pressed === "deny" ? "Denying…" : "Deny"}
        </Button>
        <Button type="button" onClick={() => submit(true)} aria-disabled={pending}>
          {pending && pressed === "allow" && <Spinner />}
          {pending && pressed === "allow" ? "Allowing…" : "Allow"}
        </Button>
      </div>
    </div>
  );
}
