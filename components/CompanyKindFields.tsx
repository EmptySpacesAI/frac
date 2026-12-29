"use client";

import { useId } from "react";
import { RequiredMark } from "@/components/FormDialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ENTITY_TYPES, ENTITY_TYPE_KEYS, INDUSTRIES, INDUSTRY_KEYS, type EntityType, type Industry } from "@/lib/companyProfile";

/**
 * How the business is taxed and what it does: the two answers that pick its
 * chart of accounts (lib/workspaces.ts → chartFor). A nonprofit is its own
 * chart, so it isn't asked for an industry. Both are needed before a company
 * can be made or its kind saved: the lists say so, and `errors` puts what is
 * still missing under the list it belongs to, once the form was sent without it.
 */
/** What a company's kind still lacks, in the words shown under the list it belongs to. */
export function missingKind(entityType: EntityType | null, industry: Industry | null): { entityType: string | null; industry: string | null } {
  return {
    entityType: entityType ? null : "Choose a business type.",
    // Asked for once the type says an industry applies.
    industry: entityType && entityType !== "NONPROFIT" && !industry ? "Choose an industry." : null,
  };
}

export default function CompanyKindFields({
  entityType,
  industry,
  onEntityType,
  onIndustry,
  disabled,
  errors,
}: {
  entityType: EntityType | null;
  industry: Industry | null;
  onEntityType: (v: EntityType) => void;
  onIndustry: (v: Industry) => void;
  disabled?: boolean;
  errors?: { entityType?: string | null; industry?: string | null };
}) {
  const id = useId();
  const described = (field: "type" | "industry", error?: string | null) =>
    error ? `${id}-${field}-error ${id}-${field}-hint` : `${id}-${field}-hint`;
  return (
    <>
      <Field>
        <FieldLabel htmlFor={`${id}-type`}>
          <span>
            Business type
            <RequiredMark />
          </span>
        </FieldLabel>
        <Select value={entityType ?? ""} onValueChange={(v) => onEntityType(v as EntityType)} disabled={disabled}>
          <SelectTrigger
            id={`${id}-type`}
            className="w-full"
            aria-required
            aria-invalid={errors?.entityType ? true : undefined}
            aria-describedby={described("type", errors?.entityType)}
          >
            <SelectValue placeholder="How it's taxed…" />
          </SelectTrigger>
          <SelectContent>
            {ENTITY_TYPE_KEYS.map((k) => (
              <SelectItem key={k} value={k}>
                {ENTITY_TYPES[k].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <FieldDescription id={`${id}-type-hint`} className="text-xs">
          {entityType ? ENTITY_TYPES[entityType].hint : "Sets up the owner's accounts and which tax form the books line up with."}
        </FieldDescription>
        {errors?.entityType && <FieldError id={`${id}-type-error`}>{errors.entityType}</FieldError>}
      </Field>
      {entityType !== "NONPROFIT" && (
        <Field>
          <FieldLabel htmlFor={`${id}-industry`}>
            <span>
              Industry
              <RequiredMark />
            </span>
          </FieldLabel>
          <Select value={industry ?? ""} onValueChange={(v) => onIndustry(v as Industry)} disabled={disabled}>
            <SelectTrigger
              id={`${id}-industry`}
              className="w-full"
              aria-required
              aria-invalid={errors?.industry ? true : undefined}
              aria-describedby={described("industry", errors?.industry)}
            >
              <SelectValue placeholder="What it does…" />
            </SelectTrigger>
            <SelectContent>
              {INDUSTRY_KEYS.map((k) => (
                <SelectItem key={k} value={k}>
                  {INDUSTRIES[k].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldDescription id={`${id}-industry-hint`} className="text-xs">
            {industry ? INDUSTRIES[industry].hint : "Adds the income and cost accounts that kind of business uses."}
          </FieldDescription>
          {errors?.industry && <FieldError id={`${id}-industry-error`}>{errors.industry}</FieldError>}
        </Field>
      )}
    </>
  );
}
