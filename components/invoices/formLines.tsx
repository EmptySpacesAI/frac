"use client";

import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { MAX_LINES } from "@/lib/documentMath";

// What the invoice form and the bill form share: their rows of lines, and how
// a refused Save says which field it is about.

/** The id of a field on line `key`: "line-3-amount". A problem names its field by this. */
export const lineFieldId = (key: number, field: string) => `line-${key}-${field}`;

/**
 * The lines of a document being written. Each keeps the key it was given, so
 * React moves no typed text between rows when one is removed. Removing a row
 * takes its own Remove button off the page with focus on it: focus goes to
 * the row that takes its place, or the one before the last.
 */
export function useLineRows<R extends { key: number }>(initial: () => R[]) {
  const [rows, setRows] = useState<R[]>(initial);
  const nextKey = useRef<number | null>(null);
  const set = (key: number, patch: Partial<R>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const full = rows.length >= MAX_LINES;

  /** Adds the row `make` builds from a fresh key and the rows as they are. */
  function add(make: (key: number, rows: R[]) => R) {
    if (full) return;
    nextKey.current ??= Math.max(0, ...rows.map((r) => r.key)) + 1;
    const key = nextKey.current++;
    setRows((rs) => [...rs, make(key, rs)]);
  }

  function remove(key: number) {
    const at = rows.findIndex((r) => r.key === key);
    if (at < 0 || rows.length === 1) return;
    const neighbour = rows[at + 1] ?? rows[at - 1];
    flushSync(() => setRows((rs) => rs.filter((r) => r.key !== key)));
    document.getElementById(lineFieldId(neighbour.key, "remove"))?.focus();
  }

  return { rows, set, add, remove, full };
}

type Problem = { fieldId: string | null; message: string };

/**
 * What a refused Save says. With a field, the words go beside it, the field
 * is marked and tied to them, and it takes focus; without one (the server's
 * own refusals) they go in the form's alert.
 */
export function useFieldProblem() {
  const [problem, setProblem] = useState<Problem | null>(null);

  function refuse(message: string, fieldId: string | null = null) {
    flushSync(() => setProblem({ fieldId, message }));
    if (fieldId) document.getElementById(fieldId)?.focus();
  }

  /** What Save refused `fieldId` for, if it is the field at fault. */
  const on = (fieldId: string) => (problem?.fieldId === fieldId ? problem.message : null);
  /** The same for any field of line `key`, with the field's id. */
  const onLine = (key: number) => (problem?.fieldId?.startsWith(`line-${key}-`) ? { fieldId: problem.fieldId, message: problem.message } : null);

  return { refuse, on, onLine, general: problem && !problem.fieldId ? problem.message : null, clear: () => setProblem(null) };
}

/** The ARIA of a field that `problem` is (or isn't) about: marked, and tied to the words under `${fieldId}-error`. */
export function invalid(fieldId: string, problem: { fieldId: string } | null, describedBy?: string): { "aria-invalid"?: true; "aria-describedby"?: string } {
  const mine = problem?.fieldId === fieldId;
  const ids = [describedBy, mine ? `${fieldId}-error` : undefined].filter(Boolean).join(" ");
  return { "aria-invalid": mine ? true : undefined, "aria-describedby": ids || undefined };
}

/** The mark beside a required field's label, as components/FormDialog.tsx draws it. For the eye: the control says "required" itself. */
export function RequiredMark() {
  return (
    <span aria-hidden="true" className="text-destructive">
      {" *"}
    </span>
  );
}
