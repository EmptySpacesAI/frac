"use client";

import { useId, useLayoutEffect, useRef, useState, useTransition } from "react";
import { flushSync } from "react-dom";
import { CircleAlert } from "lucide-react";
import DatePicker from "@/components/DatePicker";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { runAction } from "@/lib/runAction";

/**
 * A dialog with a form in it: add or edit a row of a register (Loans, Assets,
 * Mileage, Recurring, Home office, a statement to reconcile). The fields live in the caller; what is the same each
 * time is here: the draft is kept until it's saved, a refusal is said inline,
 * a save that is running can't be dismissed, and Save is never disabled.
 *
 * `onSubmit` returns null when something is missing, after marking it: the
 * first field marked aria-invalid then takes focus.
 *
 * It opens from its `trigger`, or, for one opened from a row's menu, from
 * `open` and `onOpenChange`. That one has no trigger for focus to go back to,
 * so its caller says where with `onCloseAutoFocus` (hooks/use-focus-return).
 */
export default function FormDialog({
  trigger,
  title,
  description,
  submitLabel = "Save",
  onOpen,
  onSubmit,
  wide,
  startOpen = false,
  open: openProp,
  onOpenChange,
  onCloseAutoFocus,
  onClosed,
  children,
}: {
  /** The button that opens it. Left out where `open` does. */
  trigger?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  submitLabel?: string;
  /** Seed the draft, each time it opens. */
  onOpen?: () => void;
  onSubmit: () => (() => Promise<{ ok: true } | { ok: false; error: string }>) | null;
  wide?: boolean;
  /** Open as the page loads, for a link that asks for the form. */
  startOpen?: boolean;
  /** Whether it is open, where the caller holds that. With it, `onOpenChange` is told of every close. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Where focus goes as it closes, for one with no trigger. */
  onCloseAutoFocus?: (event: Event) => void;
  /** Saved, or put away. */
  onClosed?: () => void;
  children: React.ReactNode;
}) {
  const [openHere, setOpenHere] = useState(startOpen);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : openHere;
  const setOpen = (o: boolean) => {
    if (!controlled) setOpenHere(o);
    onOpenChange?.(o);
  };
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const body = useRef<HTMLFormElement>(null);
  // A save can move its row (a date, a name) and its button with it.
  const keep = useFocusFallback();

  function close() {
    setOpen(false);
    onClosed?.();
  }

  // Opened by its caller, nothing here saw it open: the draft is seeded as it
  // appears, before the frame that shows it.
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (controlled && open && !wasOpen.current) {
      setError(null);
      onOpen?.();
    }
    wasOpen.current = open;
  });

  function submit() {
    if (pending) return;
    let run: ReturnType<typeof onSubmit> = null;
    flushSync(() => {
      setError(null);
      run = onSubmit();
    });
    const send = run as ReturnType<typeof onSubmit>;
    if (!send) {
      body.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    start(async () => {
      const r = await runAction(send, { quiet: true });
      if (r.ok) close();
      else setError(r.error);
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        if (!o) return close();
        // Where the caller holds `open`, the effect above seeds it.
        if (!controlled) {
          setError(null);
          onOpen?.();
        }
        setOpen(true);
      }}
    >
      {trigger && (
        <DialogTrigger asChild ref={keep}>
          {trigger}
        </DialogTrigger>
      )}
      <DialogContent className={wide ? "max-h-[90dvh] overflow-y-auto sm:max-w-xl" : "max-h-[90dvh] overflow-y-auto sm:max-w-md"} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <form
          ref={body}
          className="contents"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <FieldGroup className="gap-4">{children}</FieldGroup>
          {error && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => !pending && close()} aria-disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" aria-disabled={pending}>
              {pending && <Spinner />}
              {pending ? "Saving…" : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type FieldProps = {
  label: string;
  /** What is wrong with it, once Save was pressed. */
  error?: string | null;
  hint?: React.ReactNode;
  /** The form can't be sent without it: said to a screen reader, and marked for the eye. */
  required?: boolean;
  className?: string;
};

/** The mark beside a required field's label. The control says "required" itself, so this one is for the eye only. */
export function RequiredMark() {
  return (
    <span aria-hidden="true" className="text-destructive">
      {" *"}
    </span>
  );
}

/** A label, its control, a hint, and what is wrong with it. `children` gets the ids that tie them together. */
export function FormField({
  label,
  error,
  hint,
  required,
  className,
  children,
}: FieldProps & {
  children: (a: { id: string; "aria-describedby"?: string; "aria-invalid"?: true; "aria-required"?: true }) => React.ReactNode;
}) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ");
  return (
    <Field className={className}>
      <FieldLabel htmlFor={id}>
        <span>
          {label}
          {required && <RequiredMark />}
        </span>
      </FieldLabel>
      {children({
        id,
        "aria-describedby": describedBy || undefined,
        "aria-invalid": error ? true : undefined,
        "aria-required": required ? true : undefined,
      })}
      {hint && (
        <FieldDescription id={`${id}-hint`} className="text-xs">
          {hint}
        </FieldDescription>
      )}
      {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  );
}

export function TextField({
  value,
  onChange,
  placeholder,
  numeric,
  maxLength,
  list,
  ...field
}: FieldProps & {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** A number or an amount: the phone's number pad, and figures in mono. */
  numeric?: boolean;
  maxLength?: number;
  list?: string;
}) {
  return (
    <FormField {...field}>
      {(a) => (
        <Input
          {...a}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          maxLength={maxLength}
          list={list}
          inputMode={numeric ? "decimal" : undefined}
          autoComplete="off"
          className={numeric ? "font-mono" : undefined}
        />
      )}
    </FormField>
  );
}

export function DateField({ value, onChange, ...field }: FieldProps & { value: string; onChange: (value: string) => void }) {
  const id = useId();
  const describedBy = [field.hint ? `${id}-hint` : "", field.error ? `${id}-error` : ""].filter(Boolean).join(" ");
  return (
    <Field className={field.className}>
      {/* The picker is a button that says its own label and date. */}
      <span className="text-sm leading-snug font-medium" aria-hidden="true">
        {field.label}
        {field.required && <RequiredMark />}
      </span>
      <DatePicker
        value={value}
        onChange={onChange}
        // A button can't carry aria-required, so its name says it.
        aria-label={field.required ? `${field.label} (required)` : field.label}
        aria-describedby={describedBy || undefined}
        aria-invalid={field.error ? true : undefined}
        className="w-full"
      />
      {field.hint && (
        <FieldDescription id={`${id}-hint`} className="text-xs">
          {field.hint}
        </FieldDescription>
      )}
      {field.error && <FieldError id={`${id}-error`}>{field.error}</FieldError>}
    </Field>
  );
}

export function CheckField({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: React.ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <Field>
      <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium">
        <input
          id={id}
          type="checkbox"
          className="size-4 accent-foreground"
          checked={checked}
          aria-describedby={hint ? `${id}-hint` : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
      </label>
      {hint && (
        <FieldDescription id={`${id}-hint`} className="text-xs">
          {hint}
        </FieldDescription>
      )}
    </Field>
  );
}
