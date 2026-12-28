"use client";

import { useRef, useState, useTransition } from "react";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { useFocusFallback } from "@/hooks/use-focus-fallback";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { runAction } from "@/lib/runAction";
import { removeTrip } from "./actions";
import TripDialog, { type TripDraft } from "./TripDialog";

/** Edit and Remove: what can be done to a trip that isn't booked, behind one button on its row. */
export default function TripRowMenu({
  workspaceId,
  places,
  day,
  trip,
  label,
}: {
  workspaceId: string;
  places: string[];
  day: string;
  trip: TripDraft;
  /** Where it went and when, for the button's accessible name. */
  label: string;
}) {
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [pending, start] = useTransition();
  const menu = useRef<HTMLButtonElement | null>(null);
  const focus = useFocusReturn();
  // Removed, the row goes and this menu with it.
  const keep = useFocusFallback();

  function remove() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => removeTrip(trip.id));
      if (r.ok) toast.success("Trip removed.");
    });
  }

  return (
    <>
      {/* modal={false}: the menu hands off to a dialog. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={(node) => {
              menu.current = node;
              return keep(node);
            }}
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={`Actions for the trip ${label}`}
          >
            {pending ? <Spinner /> : <MoreHorizontal />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-40">
          <DropdownMenuItem
            onSelect={() => {
              focus.remember(menu.current);
              setEditing(true);
            }}
          >
            <Pencil />
            Edit…
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => {
              focus.remember(menu.current);
              setAsking(true);
            }}
          >
            <Trash2 />
            Remove…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <TripDialog workspaceId={workspaceId} places={places} day={day} trip={trip} open={editing} onOpenChange={setEditing} onCloseAutoFocus={focus.restore} />
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent ref={keep} onCloseAutoFocus={focus.restore}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this trip?</AlertDialogTitle>
            <AlertDialogDescription>{label}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove}>
              Remove trip
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
