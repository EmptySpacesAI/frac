"use client";

import { useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { CircleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FieldGroup } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { FormField } from "@/components/FormDialog";
import { runAction } from "@/lib/runAction";
import { createCompany } from "@/app/welcome/actions";
import CompanyKindFields, { missingKind } from "@/components/CompanyKindFields";
import type { EntityType, Industry } from "@/lib/companyProfile";

// Name and kind of business → company. Shared by /welcome (first sign-in) and the in-app "New
// company" page; the action sets the workspace cookie and redirects, so on
// success this form never sees a response.
export default function CreateCompanyForm() {
  const form = useRef<HTMLFormElement>(null);
  const [name, setName] = useState("");
  const [entityType, setEntityType] = useState<EntityType | null>(null);
  const [industry, setIndustry] = useState<Industry | null>(null);
  // Once Create was pressed with something missing, each gap is named under
  // its field until it is filled.
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Why the server refused the name, said under it. Any other refusal, and a
  // request that never arrived, is said above the form.
  const [nameRefused, setNameRefused] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const kind = missingKind(entityType, industry);
  const nameMissing = !name.trim();
  const ready = !nameMissing && !kind.entityType && !kind.industry;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setNameRefused(null);
    if (!ready) {
      // Create is never disabled: pressed early, it says what is missing and
      // goes to the first of it.
      flushSync(() => setTried(true));
      form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    start(async () => {
      // A successful createCompany redirects, which Next implements as a
      // throw; runAction lets it propagate.
      const r = await runAction(
        async () => (await createCompany(name, { entityType, industry: industry ?? "OTHER" })) ?? { ok: true as const },
        { quiet: true }
      );
      if (r.ok) return;
      if ("field" in r && r.field === "name") {
        flushSync(() => setNameRefused(r.error));
        form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      } else setError(r.error);
    });
  }

  const nameError = tried && nameMissing ? "Enter the company’s name." : nameRefused;

  return (
    <form ref={form} onSubmit={submit} noValidate className="space-y-4">
      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <FieldGroup>
        {/* The hint, and what is wrong with the name, read with the field. */}
        <FormField required label="Company name" hint="The name on every report. You can rename it later." error={nameError}>
          {(a) => (
            <Input
              {...a}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameRefused(null);
              }}
              placeholder="Acme, Inc."
              autoComplete="organization"
              autoFocus
              maxLength={80}
            />
          )}
        </FormField>
        <CompanyKindFields
          entityType={entityType}
          industry={industry}
          onEntityType={setEntityType}
          onIndustry={setIndustry}
          disabled={pending}
          errors={tried ? kind : undefined}
        />
      </FieldGroup>
      {/* Not disabled while it runs, so focus stays put if it's refused (R-M60). */}
      <Button type="submit" className="w-full" aria-disabled={pending}>
        {pending && <Spinner />}
        {pending ? "Creating…" : "Create company"}
      </Button>
    </form>
  );
}
