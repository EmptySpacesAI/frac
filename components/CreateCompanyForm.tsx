"use client";

import { useId, useState, useTransition } from "react";
import { CircleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";
import { createCompany } from "@/app/welcome/actions";
import CompanyKindFields from "@/components/CompanyKindFields";
import type { EntityType, Industry } from "@/lib/companyProfile";

// Name and kind of business → company. Shared by /welcome (first sign-in) and the in-app "New
// company" page; the action sets the workspace cookie and redirects, so on
// success this form never sees a response.
export default function CreateCompanyForm() {
  const id = useId();
  const [name, setName] = useState("");
  const [entityType, setEntityType] = useState<EntityType | null>(null);
  const [industry, setIndustry] = useState<Industry | null>(null);
  // A nonprofit's chart is its own; anything else says what it does.
  const ready = !!name.trim() && !!entityType && (entityType === "NONPROFIT" || !!industry);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending || !ready) return;
    setError(null);
    start(async () => {
      // A successful createCompany redirects, which Next implements as a
      // throw; runAction lets it propagate.
      const r = await runAction(
        async () => (await createCompany(name, { entityType, industry: industry ?? "OTHER" })) ?? { ok: true as const },
        { quiet: true }
      );
      if (!r.ok) setError(r.error);
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {error && (
        <Alert variant="destructive" id={`${id}-error`}>
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={id}>Company name</FieldLabel>
          {/* The hint, and why a name was refused, read with the field (R-L90). */}
          <Input
            id={id}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Acme, Inc."
            autoComplete="organization"
            autoFocus
            maxLength={80}
            required
            aria-invalid={!!error || undefined}
            aria-describedby={error ? `${id}-error ${id}-hint` : `${id}-hint`}
          />
          <FieldDescription id={`${id}-hint`}>The name on every report. You can rename it later.</FieldDescription>
        </Field>
        <CompanyKindFields entityType={entityType} industry={industry} onEntityType={setEntityType} onIndustry={setIndustry} disabled={pending} />
      </FieldGroup>
      {/* Not disabled while it runs, so focus stays put if it's refused (R-M60). */}
      <Button type="submit" className="w-full" disabled={!ready} aria-disabled={pending}>
        {pending && <Spinner />}
        Create company
      </Button>
    </form>
  );
}
