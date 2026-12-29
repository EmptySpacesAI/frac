"use client";

import { startTransition, useRef, useTransition } from "react";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import AccountCombobox from "@/components/AccountCombobox";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { announce } from "@/components/Announcer";
import { recategorize, undoRecategorize } from "./actions";
import type { AccountType } from "@/lib/types";
import type { Suggestion } from "@/lib/ai/suggest";

type Option = { id: string; code: string; name: string; type: AccountType };

// P&L categories first, then the balance-sheet accounts a bank-feed event can
// be repointed to. Money between the company's own banks is not a category —
// it is "Match transfer" — so the balance-sheet groups are labelled for what
// they are and no rule is learned from them (H4). Split offers the same.
export const CATEGORY_GROUPS: Array<{ type: AccountType; label: string }> = [
  { type: "EXPENSE", label: "Expense" },
  { type: "INCOME", label: "Income" },
  { type: "ASSET", label: "Assets" },
  { type: "LIABILITY", label: "Liabilities" },
  { type: "EQUITY", label: "Equity" },
];

export default function CategoryCell({
  lineId,
  current,
  isUncategorized,
  options,
  disabled,
  label,
  suggestion = null,
}: {
  lineId: string;
  // The line's account — possibly archived since, so not among `options`.
  current: Option;
  isUncategorized: boolean;
  options: Option[];
  // The entry is in a closed period (lib/lock.ts): shown, not changeable.
  disabled?: boolean;
  /** Accessible name; the visible text is only the current account. */
  label: string;
  /** What the model thinks it is (lib/ai/suggest.ts): shown, and booked only by a click here. */
  suggestion?: Suggestion | null;
}) {
  const [pending, start] = useTransition();
  const cell = useRef<HTMLSpanElement>(null);

  function onChange(newId: string) {
    if (newId === current.id) return;
    // One pick at a time, and said: a second pick while the first saves was
    // dropped without a word, the cell still showing the first (R-L73).
    if (pending) {
      // It asks for something to be done, so it stays until read.
      toast.message("Still saving the last pick — try again in a moment.", { duration: Infinity });
      return;
    }
    // Where the keyboard goes once this row has moved on: in "To review" a
    // categorised row leaves the list, so the next row's picker, else the
    // list itself; elsewhere the row stays and Radix hands focus back to this
    // trigger — which is why it is never disabled while saving (sweep S18).
    const row = cell.current?.closest("tr");
    let next: HTMLElement | null = null;
    for (let r = row?.nextElementSibling; r && !next; r = r.nextElementSibling) {
      next = r.querySelector<HTMLElement>("[data-category-cell] button");
    }
    start(async () => {
      // The action revalidates the page; the fresh tree comes back with the
      // response, so no router.refresh() here (M37).
      const r = await runAction(() => recategorize({ lineId, accountId: newId }));
      if (!r.ok) return;
      const picked = options.find((o) => o.id === newId);
      if (picked) announce(`Category set to ${picked.name}.`);
      if (r.reason) {
        // Why no rule was learned, and what to do about it: not a message to
        // lose after six seconds.
        toast.message(r.reason, { duration: Infinity });
      } else if (r.siblingsFixed > 0) {
        const undo = r.undo;
        toast.success(
          `Got it — ${r.siblingsFixed} more from the same place ${r.siblingsFixed === 1 ? "was" : "were"} moved too.`,
          // A wrong click on a payee paid forty times is forty lines in the
          // wrong place; this puts all of them, and the rule, back (S57).
          undo
            ? {
                // Until dismissed: Undo is the only way back from a pick that
                // moved forty lines, and ten seconds isn't enough to reach it
                // by keyboard or screen reader (WCAG 2.2.1, R-M44).
                duration: Infinity,
                action: {
                  label: "Undo",
                  // React's own startTransition, not this cell's: in To review
                  // the row has left the list by now. Inside a transition, a
                  // lapsed session's redirect still navigates.
                  onClick: () => {
                    startTransition(async () => {
                      const u = await runAction(() => undoRecategorize(undo));
                      if (!u.ok) return;
                      // Every line re-picked since keeps its pick, and then nothing was put back.
                      if (u.restored === 0) toast.message("Nothing to undo: those lines have been changed since.");
                      else toast.success(`Undone — ${u.restored} ${u.restored === 1 ? "line" : "lines"} back where they were.`);
                    });
                  },
                },
              }
            : undefined
        );
      }
      followFocus(cell.current, next);
    });
  }

  return (
    <span ref={cell} data-category-cell className="contents" aria-busy={pending || undefined}>
      <AccountCombobox
        accounts={options}
        value={current.id}
        current={current}
        onChange={onChange}
        groups={CATEGORY_GROUPS}
        showCode={false}
        variant="ghost"
        size="sm"
        disabled={disabled}
        aria-label={label}
        className={cn(
          "-ml-2.5 w-56 text-sm disabled:opacity-100",
          isUncategorized && "text-warning hover:text-warning aria-expanded:text-warning"
        )}
      />
      {suggestion && !disabled && (
        <span className="mt-0.5 mb-1 block max-w-56 pl-2 text-xs text-muted-foreground">
          <Button
            variant="outline"
            size="xs"
            className="max-w-full text-foreground"
            aria-disabled={pending}
            aria-label={`Use the suggested category, ${suggestion.name}, for ${label.replace(/^Category for /, "")}`}
            onClick={() => onChange(suggestion.accountId)}
          >
            <Check />
            <span className="truncate" title={suggestion.name}>{suggestion.name}</span>
          </Button>
          <span className="mt-0.5 block whitespace-normal">Suggested by AI{suggestion.reason && `: ${suggestion.reason}`}</span>
        </span>
      )}
    </span>
  );
}

/**
 * Once the re-rendered list is in: if this cell's row is gone, focus the next
 * row's picker (or the table, when it was the last); if it stays and the
 * suggestion just accepted has gone from it, its own picker. Polls briefly, since the
 * transition commits after the action's promise settles.
 */
function followFocus(cell: HTMLElement | null, next: HTMLElement | null) {
  const table = cell?.closest("table") ?? null;
  let tries = 0;
  const tick = () => {
    const waiting = ++tries < 40;
    // Somewhere the person has gone meanwhile is theirs to be.
    const lost = !document.activeElement || document.activeElement === document.body;
    if (cell?.isConnected) {
      if (lost) cell.querySelector("button")?.focus();
      // The row stays, or the new list hasn't landed yet: looking once gave up
      // before a slow page had drawn it.
      return void (waiting && setTimeout(tick, 50));
    }
    if (!lost) return;
    if (next?.isConnected) return next.focus();
    if (waiting) return void setTimeout(tick, 50);
    if (table?.isConnected) {
      table.setAttribute("tabindex", "-1");
      table.focus();
    }
  };
  setTimeout(tick, 50);
}
