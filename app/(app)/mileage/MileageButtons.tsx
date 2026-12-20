"use client";

import { BookCheck, Trash2, Undo2 } from "lucide-react";
import ConfirmButton from "@/components/ConfirmButton";
import { bookMileage, removeTrip, undoBooking } from "./actions";

export function BookMileageButton({ workspaceId, year, amount, account }: { workspaceId: string; year: number; amount: string; account: string }) {
  return (
    <ConfirmButton
      variant="outline"
      action={() => bookMileage(workspaceId, year)}
      done="Booked."
      confirm={{
        title: `Book ${amount} of mileage?`,
        description: `One entry a month: an expense, from ${account}, as no money left the bank. The trips in it can't be changed while it is booked.`,
        yes: "Book it",
      }}
    >
      <BookCheck />
      Book {amount}
    </ConfirmButton>
  );
}

export function UndoBookingButton({ entryId, month }: { entryId: string; month: string }) {
  return (
    <ConfirmButton
      variant="ghost"
      size="sm"
      action={() => undoBooking(entryId)}
      done={`${month} is off the books. Its trips are still here.`}
      confirm={{ title: `Undo the booking for ${month}?`, description: "The entry comes off the books. The trips stay, and can be changed and booked again.", yes: "Undo booking" }}
    >
      <Undo2 />
      Undo
      <span className="sr-only"> the booking for {month}</span>
    </ConfirmButton>
  );
}

export function RemoveTripButton({ id, label }: { id: string; label: string }) {
  return (
    <ConfirmButton
      variant="ghost"
      size="icon-sm"
      className="text-muted-foreground"
      aria-label={`Remove the trip ${label}`}
      action={() => removeTrip(id)}
      done="Trip removed."
      confirm={{ title: "Remove this trip?", description: label, yes: "Remove trip", no: "Keep it", destructive: true }}
    >
      <Trash2 />
    </ConfirmButton>
  );
}
