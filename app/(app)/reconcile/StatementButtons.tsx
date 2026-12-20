"use client";

import { useRouter } from "next/navigation";
import { Trash2, Undo2 } from "lucide-react";
import ConfirmButton from "@/components/ConfirmButton";
import { discardStatement, undoStatement } from "./actions";

export function UndoButton({ id, name }: { id: string; name: string }) {
  return (
    <ConfirmButton
      variant="outline"
      action={() => undoStatement(id)}
      done="Open again."
      confirm={{
        title: "Undo this reconciliation?",
        description: `${name} opens again with its ticks on it, so you can fix it and finish it once more. Nothing in your books changes.`,
        yes: "Undo it",
        no: "Keep it",
      }}
    >
      <Undo2 />
      Undo
    </ConfirmButton>
  );
}

export function DiscardButton({ id }: { id: string }) {
  const router = useRouter();
  return (
    <ConfirmButton
      variant="outline"
      action={() => discardStatement(id)}
      done="Discarded."
      onDone={() => router.push("/reconcile")}
      confirm={{
        title: "Discard this statement?",
        description: "Its ticks go. Nothing in your books changes, and you can start it again.",
        yes: "Discard",
        no: "Keep it",
        destructive: true,
      }}
    >
      <Trash2 />
      Discard
    </ConfirmButton>
  );
}
