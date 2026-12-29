"use client";

import { useMemo, useRef } from "react";

// How lib/manual.ts begins its refusal of a reference that already books
// something different (USED_FOR_SOMETHING_ELSE there, which a client component
// can't import: that file pulls in the database).
const SPENT = "That reference was already used for something else";

/**
 * The reference a hand-made transaction or journal entry is sent under
 * (lib/manual.ts): the server books a reference once, so pressing twice, or
 * again after an answer that never arrived, gets the first booking back and
 * not a second.
 *
 * `current()` makes one on the first try and gives the same one from then on,
 * through edits to the form too: a try whose answer was lost may have landed,
 * and sent again with something changed, the server says so rather than book
 * a second beside it. `refused(error)` drops the reference when that is what
 * the server said, so the press after the message goes under a new one and
 * books what the form now holds. `clear()` when the draft is done with:
 * booked, or reset.
 */
export function useDraftReference() {
  const reference = useRef<string | null>(null);
  return useMemo(
    () => ({
      current(): string {
        reference.current ??= crypto.randomUUID();
        return reference.current;
      },
      refused(error: string) {
        if (error.startsWith(SPENT)) reference.current = null;
      },
      clear() {
        reference.current = null;
      },
    }),
    []
  );
}
