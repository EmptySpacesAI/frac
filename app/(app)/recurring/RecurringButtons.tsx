"use client";

import { BookCheck } from "lucide-react";
import ConfirmButton from "@/components/ConfirmButton";
import { bookOne, skipOne } from "./actions";

type One = { id: string; date: string; label: string };

export function BookButton({ id, date, label }: One) {
  return (
    <ConfirmButton
      size="sm"
      action={() => bookOne(id, date)}
      done="Booked."
      // It writes an entry, so it asks first, as Skip beside it does.
      confirm={{ title: "Book this one?", description: `${label} goes into the books, dated the day it was due.`, yes: "Book it" }}
    >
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
