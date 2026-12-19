"use client";

import { useId } from "react";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TAX_CATEGORIES, TAX_FORMS, taxCategoriesFor, taxCategoryLabel, type TaxCategory, type TaxForm } from "@/lib/taxForms";

const NONE = "none";

/**
 * Where an income or expense account lands on the company's return. The
 * options name the line on the company's own form once its business type is
 * set (Settings); before that, and for a nonprofit, the category alone.
 */
export default function TaxLineField({
  type,
  form,
  value,
  onChange,
  disabled,
}: {
  type: "INCOME" | "EXPENSE";
  form: TaxForm | null;
  value: TaxCategory | null;
  onChange: (value: TaxCategory | null) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const note = value ? (TAX_CATEGORIES[value] as { note?: string }).note : undefined;
  return (
    <Field>
      <FieldLabel htmlFor={id}>Tax line</FieldLabel>
      <Select value={value ?? NONE} onValueChange={(v) => onChange(v === NONE ? null : (v as TaxCategory))} disabled={disabled}>
        <SelectTrigger id={id} className="w-full" aria-describedby={`${id}-hint`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>No tax line</SelectItem>
          {taxCategoriesFor(type).map((k) => (
            <SelectItem key={k} value={k}>
              {taxCategoryLabel(k, form)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <FieldDescription id={`${id}-hint`} className="text-xs">
        {note ??
          (form
            ? `Where this account's total goes on ${TAX_FORMS[form].name}, ${TAX_FORMS[form].revision}.`
            : "Set the business type in Settings to see the line on your own tax form.")}
      </FieldDescription>
    </Field>
  );
}
