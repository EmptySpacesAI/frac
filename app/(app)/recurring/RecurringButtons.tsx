"use client";

import { BookCheck, Trash2 } from "lucide-react";
import ConfirmButton from "@/components/ConfirmButton";
import { bookOne, removeRecurring, skipOne } from "./actions";

type One = { id: string; date: string; label: string };

export function BookButton({ id, date, label }: One) {
  return (
    <ConfirmButton size="sm" action={() => bookOne(id, date)} done="Booked.">
      <BookCheck />
      Book
      <span className="sr-only"> {label}</span>
    </ConfirmButton>
  );
}

export function SkipButton({ id, date, label }: One) {
  return (
    <ConfirmButton
      size="sm"
      variant="ghost"
      action={() => skipOne(id, date)}
      done="Skipped."
      confirm={{ title: "Skip this one?", description: `${label} stays out of the books and won't come up again. The ones after it still do.`, yes: "Skip it" }}
    >
      Skip
      <span className="sr-only"> {label}</span>
    </ConfirmButton>
  );
}

export function RemoveButton({ id, name }: { id: string; name: string }) {
  return (
    <ConfirmButton
      variant="ghost"
      size="icon-sm"
      className="text-muted-foreground"
      aria-label={`Remove ${name}`}
      action={() => removeRecurring(id)}
      done={`Removed ${name}.`}
      confirm={{
        title: `Remove ${name}?`,
        description: "It won't be booked again, and any still waiting go with it. What it has booked stays in the books.",
        yes: "Remove it",
        no: "Keep it",
        destructive: true,
      }}
    >
      <Trash2 />
    </ConfirmButton>
  );
}
