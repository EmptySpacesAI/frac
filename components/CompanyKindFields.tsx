"use client";

import { useId } from "react";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ENTITY_TYPES, ENTITY_TYPE_KEYS, INDUSTRIES, INDUSTRY_KEYS, type EntityType, type Industry } from "@/lib/companyProfile";

/**
 * How the business is taxed and what it does: the two answers that pick its
 * chart of accounts (lib/workspaces.ts → chartFor). A nonprofit is its own
 * chart, so it isn't asked for an industry.
 */
export default function CompanyKindFields({
  entityType,
  industry,
  onEntityType,
  onIndustry,
  disabled,
}: {
  entityType: EntityType | null;
  industry: Industry | null;
  onEntityType: (v: EntityType) => void;
  onIndustry: (v: Industry) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <>
      <Field>
        <FieldLabel htmlFor={`${id}-type`}>Business type</FieldLabel>
        <Select value={entityType ?? ""} onValueChange={(v) => onEntityType(v as EntityType)} disabled={disabled}>
          <SelectTrigger id={`${id}-type`} className="w-full" aria-describedby={`${id}-type-hint`}>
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
      </Field>
      {entityType !== "NONPROFIT" && (
        <Field>
          <FieldLabel htmlFor={`${id}-industry`}>Industry</FieldLabel>
          <Select value={industry ?? ""} onValueChange={(v) => onIndustry(v as Industry)} disabled={disabled}>
            <SelectTrigger id={`${id}-industry`} className="w-full" aria-describedby={`${id}-industry-hint`}>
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
        </Field>
      )}
    </>
  );
}
