"use client";

import { useState, useTransition } from "react";
import { Lock, LockOpen } from "lucide-react";
import { toast } from "sonner";
import { runAction } from "@/lib/runAction";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import DatePicker from "@/components/DatePicker";
import { formatDate, formatInputDate, toInputDate } from "@/lib/period";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { Spinner } from "@/components/ui/spinner";
import { closeBooks, reopenBooks } from "./actions";

export default function LockCard({
  workspaceId,
  canClose,
  lock,
  suggestedThrough,
}: {
  workspaceId: string;
  canClose: boolean;
  lock: { through: Date; since: Date | null; landedSince: number } | null;
  // The last day of the fiscal year the page is showing.
  suggestedThrough: Date;
}) {
  const [pending, start] = useTransition();
  const [through, setThrough] = useState(toInputDate(suggestedThrough));

  // The actions revalidate; no router.refresh() (M37).
  function close() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => closeBooks(workspaceId, { through }));
      if (r.ok) toast.success("Books closed");
    });
  }

  function reopen() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => reopenBooks(workspaceId));
      if (r.ok) toast.success("Books reopened");
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2" className="flex items-center gap-2">
          {lock ? <Lock className="size-4" /> : <LockOpen className="size-4" />}
          {lock ? `Closed through ${formatDate(new Date(lock.through))}` : "Books are open"}
        </CardTitle>
        <CardDescription>
          {lock
            ? "Nothing dated on or before that day can be re-categorised, split, paired, added or deleted. A wrong category is fixed with Reclassify, by an entry dated today; Reverse is for what didn't happen."
            : "Once the return is filed, close the books through the year end so the numbers it was filed from stop moving."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {lock && lock.landedSince > 0 && (
          <div className="flex items-center gap-2 text-sm">
            <Badge variant="warning">{lock.landedSince}</Badge>
            <span>
              {lock.landedSince === 1 ? "entry has" : "entries have"} landed in the closed period
              since it was closed — a bank posting late — so the closed numbers have moved. They&rsquo;re on
              the Journal page, dated on or before {formatDate(new Date(lock.through))}.
            </span>
          </div>
        )}
        {!canClose ? (
          <p className="text-sm text-muted-foreground">An owner or an accountant can close or reopen the books.</p>
        ) : lock ? (
          <div className="space-y-4">
            {/* Next year's close extends this one; reopening isn't needed for
                that, and would open the filed year in between (S48). */}
            <CloseForm
              through={through}
              setThrough={setThrough}
              pending={pending}
              onClose={close}
              label="Close through a later day"
              after={new Date(lock.through)}
            />
            <ReopenBooks pending={pending} onReopen={reopen} through={new Date(lock.through)} />
          </div>
        ) : (
          <CloseForm through={through} setThrough={setThrough} pending={pending} onClose={close} label="Close the books" />
        )}
      </CardContent>
    </Card>
  );
}

function ReopenBooks({ pending, onReopen, through }: { pending: boolean; onReopen: () => void; through: Date }) {
  // Reopened, the card shows the plain close form and this button goes with
  // the closed one's: focus goes on to the new form's button (R-M60).
  const keep = useFocusFallback(closeButton);
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          ref={keep}
          variant="ghost"
          size="sm"
          // aria-disabled, not disabled: a disabled button drops the focus it
          // has (R-M60).
          aria-disabled={pending}
          onClick={(e) => pending && e.preventDefault()}
        >
          <LockOpen />
          Reopen the books
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Reopen the books?</AlertDialogTitle>
          <AlertDialogDescription>
            Anything through {formatDate(through)} becomes editable again. If a return was filed from
            these numbers, an amended one may be needed for what changes.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep closed</AlertDialogCancel>
          <AlertDialogAction onClick={onReopen}>Reopen</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function CloseForm({
  through,
  setThrough,
  pending,
  onClose,
  label,
  after,
}: {
  through: string;
  setThrough: (v: string) => void;
  pending: boolean;
  onClose: () => void;
  label: string;
  /** The current close, when extending one: the new date must be later. */
  after?: Date;
}) {
  const tooEarly = !!after && !!through && through <= toInputDate(after);
  // Closing swaps this form for the one beside Reopen (or reopening, back):
  // focus goes on to the new one's button.
  const keep = useFocusFallback(closeButton);
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field className="w-44">
        <FieldLabel htmlFor="close-through">Close through</FieldLabel>
        <DatePicker id="close-through" value={through} onChange={setThrough} className="w-full" aria-label="Close through" />
      </Field>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button
            ref={keep}
            data-close-books
            disabled={!through || tooEarly}
            aria-disabled={pending}
            onClick={(e) => pending && e.preventDefault()}
          >
            {pending && <Spinner />}
            <Lock />
            {label}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Close the books through {formatInputDate(through) ?? through}?</AlertDialogTitle>
            <AlertDialogDescription>
              Nothing dated on or before that day can then be re-categorised, split, paired,
              added or deleted. A wrong category is fixed with Reclassify, by an entry dated
              today; Reverse is for what didn&rsquo;t happen. An owner or an accountant can reopen them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Not yet</AlertDialogCancel>
            <AlertDialogAction onClick={onClose}>Close the books</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {tooEarly && (
        <p className="basis-full text-xs text-muted-foreground">Pick a day after the current close.</p>
      )}
    </div>
  );
}

/** Whichever close form's button is on the card: where focus goes when the one pressed is replaced. */
function closeButton(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-close-books]");
}
