"use client";

import { useId } from "react";
import { Field, FieldDescription } from "@/components/ui/field";
import { BRAND } from "@/lib/brand";

/**
 * "This is a bank account" for an asset — a bank Frac has no feed for
 * (SVB, Chase, a credit union). Marked, its balance is cash: cash on hand, runway,
 * the cash-flow statement, and "paid from" in Add transaction.
 */
export default function BankAccountField({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <Field>
      <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium">
        <input
          id={id}
          type="checkbox"
          // Ink, as the transaction list's checkboxes are (R-L93).
          className="size-4 accent-foreground"
          checked={checked}
          disabled={disabled}
          aria-describedby={`${id}-hint`}
          onChange={(e) => onChange(e.target.checked)}
        />
        This is a bank account
      </label>
      <FieldDescription id={`${id}-hint`} className="text-xs">
        For a bank {BRAND.name} has no feed for, like SVB or Chase. Its balance counts as cash, and you can add
        transactions paid from it.
      </FieldDescription>
    </Field>
  );
}
