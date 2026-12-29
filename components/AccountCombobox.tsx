"use client";

import { useMemo, useState } from "react";
import { ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ACCOUNT_TYPE_LABEL } from "@/lib/accounts";
import type { AccountType } from "@/lib/types";
import { cn } from "@/lib/utils";

export type AccountOption = { id: string; code: string; name: string; type: AccountType };

const ALL_TYPES: AccountType[] = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];

/**
 * Pick an account: a searchable list grouped by account type (search matches
 * code or name). Replaces the `<select>`s with `<optgroup>`s.
 *
 * - `groups` sets which types appear, in what order, under what heading
 *   (default: all five, labelled by ACCOUNT_TYPE_LABEL).
 * - `emptyOption` adds a first choice whose value is "" — e.g. "All accounts".
 * - `current` names the account `value` points at when `accounts` doesn't
 *   offer it (an archived one): shown on the trigger, not listed.
 * - `variant="ghost"` for an inline cell that should look like text until hovered.
 */
export default function AccountCombobox({
  accounts,
  value,
  onChange,
  groups,
  emptyOption,
  current,
  placeholder = "Select account…",
  showCode = true,
  variant = "outline",
  size = "default",
  disabled,
  className,
  id,
  "aria-label": ariaLabel,
  "aria-required": ariaRequired,
  "aria-invalid": ariaInvalid,
  "aria-describedby": ariaDescribedBy,
}: {
  accounts: AccountOption[];
  value: string;
  onChange: (id: string) => void;
  groups?: Array<{ type: AccountType; label?: string }>;
  emptyOption?: string;
  current?: AccountOption;
  placeholder?: string;
  showCode?: boolean;
  variant?: "outline" | "ghost";
  size?: "default" | "sm";
  disabled?: boolean;
  className?: string;
  id?: string;
  /**
   * What the picker is for. Without it the trigger is named only by its
   * current value ("Software"), which tells a screen reader nothing about
   * which of the six pickers on a page this is. The trigger is then read as
   * "<label>: <value>", since the label replaces the visible value.
   */
  "aria-label"?: string;
  /** For a picker a form can't be sent without. */
  "aria-required"?: boolean;
  /**
   * What FormField hands its control: the trigger is marked when the choice is
   * missing or wrong, and tied to its hint and its error, so a form can focus
   * it and a screen reader says why.
   */
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}) {
  const [open, setOpen] = useState(false);

  const grouped = useMemo(() => {
    const order: Array<{ type: AccountType; label?: string }> = groups ?? ALL_TYPES.map((type) => ({ type }));
    return order
      .map(({ type, label }) => ({
        type,
        label: label ?? ACCOUNT_TYPE_LABEL[type],
        items: accounts.filter((a) => a.type === type),
      }))
      .filter((g) => g.items.length > 0);
  }, [accounts, groups]);

  const selected = accounts.find((a) => a.id === value) ?? (current?.id === value ? current : undefined);
  const text = (a: AccountOption) => (showCode ? `${a.code} · ${a.name}` : a.name);
  const shown = selected ? text(selected) : value === "" && emptyOption ? emptyOption : placeholder;
  // As DatePicker names its trigger. The code and name without the "·",
  // which a screen reader reads out as "middle dot".
  const spoken = selected
    ? showCode
      ? `${selected.code} ${selected.name}`
      : selected.name
    : value === "" && emptyOption
      ? emptyOption
      : "none";

  function pick(id: string) {
    setOpen(false);
    if (id !== value) onChange(id);
  }

  return (
    // modal: inside a Dialog, the dialog's scroll lock would otherwise swallow
    // wheel events on this (portaled) list, so it couldn't be scrolled.
    <Popover open={open} onOpenChange={setOpen} modal>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant={variant}
          size={size}
          role="combobox"
          // No aria-haspopup / aria-controls of our own: cmdk replaces the
          // list's id, so ours pointed at nothing. Radix's — a dialog, by the
          // popover's own id — are true (R-L89).
          aria-expanded={open}
          aria-label={ariaLabel ? `${ariaLabel}: ${spoken}` : undefined}
          aria-required={ariaRequired || undefined}
          aria-invalid={ariaInvalid || undefined}
          aria-describedby={ariaDescribedBy}
          disabled={disabled}
          className={cn(
            "justify-between font-normal",
            !selected && !(value === "" && emptyOption) && "text-muted-foreground",
            className
          )}
        >
          <span className="truncate">{shown}</span>
          <ChevronsUpDown className="opacity-50" />
        </Button>
      </PopoverTrigger>
      {/* Named: a dialog with no name was announced as just "dialog" (R-L89). */}
      <PopoverContent className="w-(--radix-popover-trigger-width) min-w-64 p-0" align="start" aria-label={ariaLabel ?? "Accounts"}>
        {/* cmdk's value is what typing matches against: code and name, never
            the id — a cuid's letters would fuzzy-match unrelated accounts. */}
        <Command label={ariaLabel ?? "Search accounts"}>
          <CommandInput placeholder="Search accounts…" />
          <CommandList>
            <CommandEmpty>No account matches.</CommandEmpty>
            {emptyOption && (
              <>
                <CommandGroup>
                  <CommandItem value={`__empty ${emptyOption}`} onSelect={() => pick("")} data-checked={value === ""}>
                    {emptyOption}
                  </CommandItem>
                </CommandGroup>
                <CommandSeparator />
              </>
            )}
            {grouped.map((g) => (
              <CommandGroup key={g.type} heading={g.label}>
                {g.items.map((a) => (
                  <CommandItem
                    key={a.id}
                    value={`${a.code} ${a.name}`}
                    onSelect={() => pick(a.id)}
                    data-checked={a.id === value}
                  >
                    {showCode && <span className="w-10 shrink-0 text-muted-foreground">{a.code}</span>}
                    <span className="truncate">{a.name}</span>
                    {/* cmdk sets aria-selected itself (the highlighted row), so
                        the current choice is said in words (D2-17). */}
                    {a.id === value && <span className="sr-only"> (current)</span>}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
