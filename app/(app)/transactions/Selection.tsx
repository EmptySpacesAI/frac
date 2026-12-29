"use client";

import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import { toast } from "sonner";
import { Tag, X } from "lucide-react";
import AccountCombobox from "@/components/AccountCombobox";
import { announce } from "@/components/Announcer";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { runAction, toastError } from "@/lib/runAction";
import type { AccountType } from "@/lib/types";
import type { LabelOption } from "@/lib/labelKinds";
import type { RecategorizeUndo } from "@/lib/journalEdits";
import { recategorizeMany, undoRecategorizeMany } from "./actions";
import { CATEGORY_GROUPS } from "./CategoryCell";
import LabelsDialog from "./LabelsDialog";

type Option = { id: string; code: string; name: string; type: AccountType };

/** A row that can be ticked: its transaction, and in To review the category line a pick would move. */
export type Tickable = { id: string; lineId: string | null };

type Selection = {
  /** To review, where what is ticked can be categorised too. */
  review: boolean;
  /** What is ticked and still on screen, at the moment of asking. */
  selected: () => Set<string>;
  subscribe: (onChange: () => void) => () => void;
  toggle: (id: string) => void;
  setMany: (ids: string[], on: boolean) => void;
  /** Moves the keyboard to the bar's first control. */
  focusBar: () => void;
};

// The ticks live outside React state, and the context's value never changes:
// with the Set in the value, one tick re-rendered every row on the page. Each
// row subscribes to its own box instead (useIsSelected), so a tick re-renders
// that row, the bar and the header's box (R-L112).
function tickStore() {
  let ticked = new Set<string>();
  let onScreen = new Set<string>();
  let selected = new Set<string>();
  const listeners = new Set<() => void>();
  // The provider outlives paging, search and a row categorised in its own
  // cell (the page segment ignores the query string), so what counts as
  // selected is what is ticked AND still on screen.
  const derive = () => {
    selected = new Set([...ticked].filter((id) => onScreen.has(id)));
    for (const l of listeners) l();
  };
  return {
    selected: () => selected,
    subscribe: (onChange: () => void) => {
      listeners.add(onChange);
      return () => void listeners.delete(onChange);
    },
    update: (next: (ticked: Set<string>) => Set<string>) => {
      ticked = next(ticked);
      derive();
    },
    show: (ids: string[]) => {
      onScreen = new Set(ids);
      derive();
    },
  };
}

const SelectionContext = createContext<Selection | null>(null);

/** Null where the rows have no boxes: outside To review, for a company with no classes, locations or tags. */
export function useSelection(): Selection | null {
  return useContext(SelectionContext);
}

const noSubscribe = () => () => {};

/** Whether this row's box is ticked; the row re-renders only when that flips. */
export function useIsSelected(id: string | null): boolean {
  const sel = useSelection();
  return useSyncExternalStore(
    sel?.subscribe ?? noSubscribe,
    () => id !== null && sel !== null && sel.selected().has(id),
    () => false
  );
}

function useSelected(sel: Selection | null): Set<string> | null {
  return useSyncExternalStore(sel?.subscribe ?? noSubscribe, () => sel?.selected() ?? null, () => sel?.selected() ?? null);
}

/**
 * The Undo on a bulk pick's toast. The server gives an undo the time it gave
 * the pick: what it didn't reach comes back, and the toast that says how far
 * it got offers to carry on. React's own startTransition, not the bar's: the
 * bar may have gone by now, and inside a transition a lapsed session's
 * redirect still navigates.
 */
function undoMany(undo: RecategorizeUndo[]) {
  startTransition(async () => {
    const u = await runAction(() => undoRecategorizeMany(undo));
    if (!u.ok) return;
    const back = `${u.restored} ${u.restored === 1 ? "line" : "lines"} back where they were`;
    if (u.left.length > 0) {
      const left = u.left;
      toast.message(`${back} so far — that took a while, and ${left.length} ${left.length === 1 ? "pick is" : "picks are"} still to undo.`, {
        duration: Infinity,
        action: { label: "Continue", onClick: () => undoMany(left) },
      });
    } else if (u.restored > 0) {
      toast.success(`Undone — ${back}.`);
    } else if (u.refused.length === 0) {
      toast.message("Nothing to undo: those lines have been changed since.");
    }
    if (u.refused.length > 0) toastError(u.refused.join(" "));
  });
}

/**
 * Bulk mode: tick rows, then act on them once. In To review that is "Categorise
 * N as…" (S55) — each line still goes through the single-pick rules on the
 * server, and each teaches its own rule, so the next sync files that
 * counterparty itself — and everywhere, once the company has any, their class,
 * location and tags.
 */
export function SelectionProvider({
  review,
  options,
  labels,
  visible,
  children,
}: {
  review: boolean;
  options: Option[];
  labels: LabelOption[];
  /** The rows on screen that can be ticked; anything else ticked earlier is dropped. */
  visible: Tickable[];
  children: React.ReactNode;
}) {
  const [store] = useState(tickStore);
  const [pending, start] = useTransition();
  const visibleKey = visible.map((r) => r.id).join(",");
  // Before paint, so a page change never shows the last page's count.
  useLayoutEffect(() => store.show(visibleKey ? visibleKey.split(",") : []), [store, visibleKey]);

  const toggle = useCallback(
    (id: string) =>
      store.update((s) => {
        const next = new Set(s);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [store]
  );
  const setMany = useCallback(
    (ids: string[], on: boolean) =>
      store.update((s) => {
        const next = new Set(s);
        for (const id of ids) {
          if (on) next.add(id);
          else next.delete(id);
        }
        return next;
      }),
    [store]
  );
  // The bar sits above the list, and Enter on a ticked row's box jumps to its
  // picker: after the table it was a thousand tab stops away (R-M47).
  const focusBar = useCallback(() => (document.getElementById(PICKER_ID) ?? document.getElementById(LABELS_ID))?.focus(), []);
  const value = useMemo(
    () => ({ review, selected: store.selected, subscribe: store.subscribe, toggle, setMany, focusBar }),
    [review, store, toggle, setMany, focusBar]
  );
  const selected = useSyncExternalStore(store.subscribe, store.selected, store.selected);
  const list = useRef<HTMLDivElement>(null);

  // Said, not only shown: the bar appearing is otherwise silent (R-M47), and
  // so is its going — except after filing, which says what it filed.
  const count = selected.size;
  const lastCount = useRef(0);
  const filed = useRef(false);
  useEffect(() => {
    if (count === lastCount.current) return;
    if (count > 0) announce(`${count} selected.${lastCount.current === 0 ? ` Press Enter on a ticked row to ${review ? "categorise" : "label"} them.` : ""}`);
    else if (!filed.current) announce("Nothing selected.");
    filed.current = false;
    lastCount.current = count;
  }, [count, review]);
  // Where the keyboard goes once the bar has gone: the list's first box, else
  // the list — not the top of the page.
  const focusList = () =>
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body && document.body.contains(document.activeElement)) return;
      const next = list.current?.querySelector<HTMLElement>('input[type="checkbox"]:not(:disabled)');
      (next ?? list.current)?.focus();
    });

  function categorise(accountId: string) {
    // The picker stays enabled while this runs, so focus has somewhere to go
    // back to (sweep S18); a second pick meanwhile is ignored instead.
    if (pending) return;
    const lineOf = new Map(visible.map((r) => [r.id, r.lineId]));
    const idOf = new Map(visible.map((r) => [r.lineId, r.id]));
    const lineIds = [...selected].map((id) => lineOf.get(id)).filter((id): id is string => !!id);
    start(async () => {
      const r = await runAction(() => recategorizeMany({ lineIds, accountId }));
      if (!r.ok) return;
      // What the time ran out on stays ticked for another go (R-M42).
      filed.current = r.moved > 0;
      store.update(() => new Set(r.left.map((lineId) => idOf.get(lineId)).filter((id): id is string => !!id)));
      const more = r.alsoMoved > 0 ? ` — and ${r.alsoMoved} more from the same places` : "";
      if (r.moved > 0) {
        const undo = r.undo;
        // Each line taught a rule and swept its payee's other lines: a wrong
        // pick here is many lines and rules to put back by hand, so the toast
        // carries an Undo — and stays until dismissed (R-M41, R-M44).
        toast.success(`Categorised ${r.moved}${more}.`, {
          duration: Infinity,
          action: undo.length ? { label: "Undo", onClick: () => undoMany(undo) } : undefined,
        });
        announce(`Categorised ${r.moved}.`);
      }
      if (r.left.length > 0) toast.message(`${r.left.length} still ticked — that took a while. Pick the category again to carry on.`, { duration: Infinity });
      if (r.refused.length > 0) toastError(r.refused.join(" "));
      // The rows filed have left To review, and the bar with them when nothing
      // is left ticked: the keyboard goes to the next row's box, else the list.
      focusList();
    });
  }

  return (
    <SelectionContext.Provider value={value}>
      {count > 0 && (
        <div
          role="region"
          aria-label="Selected transactions"
          className="sticky top-14 z-10 mx-auto mb-3 flex w-fit max-w-full flex-wrap items-center gap-3 border bg-background px-4 py-2 shadow-lg"
        >
          <span className="text-sm">
            <span className="font-mono">{count}</span> selected
          </span>
          {review && (
            <AccountCombobox
              id={PICKER_ID}
              accounts={options}
              value=""
              onChange={categorise}
              groups={CATEGORY_GROUPS}
              showCode={false}
              size="sm"
              placeholder="Categorise as…"
              aria-label={`Categorise the ${count} selected as`}
              className="w-56"
            />
          )}
          {labels.length > 0 && (
            <LabelsDialog
              ids={() => [...store.selected()]}
              labels={labels}
              subject={`${count} ${count === 1 ? "transaction" : "transactions"}`}
              onDone={() => {
                filed.current = true;
                store.update(() => new Set());
                focusList();
              }}
              trigger={
                <Button id={LABELS_ID} variant="outline" size="sm">
                  <Tag />
                  Class &amp; tags…
                </Button>
              }
            />
          )}
          {pending && (
            <>
              <Spinner />
              <span className="text-sm text-muted-foreground">Categorising…</span>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (pending) return;
              // The bar goes with what was ticked, and this button with it.
              store.update(() => new Set());
              focusList();
            }}
          >
            <X />
            Clear
          </Button>
        </div>
      )}
      <div ref={list} tabIndex={-1} className="outline-none">
        {children}
      </div>
    </SelectionContext.Provider>
  );
}

const PICKER_ID = "bulk-categorise";
const LABELS_ID = "bulk-labels";

/** The header's "all on this page" box. */
export function SelectAll({ ids }: { ids: string[] }) {
  const sel = useSelection();
  const selected = useSelected(sel);
  if (!sel || !selected || ids.length === 0) return null;
  const all = ids.every((id) => selected.has(id));
  const some = !all && ids.some((id) => selected.has(id));
  return (
    <input
      type="checkbox"
      aria-label="Select every transaction on this page"
      className="mr-2 size-4 align-middle accent-foreground"
      checked={all}
      ref={(el) => {
        if (el) el.indeterminate = some;
      }}
      onChange={() => sel.setMany(ids, !all)}
    />
  );
}
