"use client";

import { Trash2 } from "lucide-react";
import ConfirmButton from "@/components/ConfirmButton";
import { useSettingsDialog } from "@/components/SettingsDialog";
import { Button } from "@/components/ui/button";
import { removeHomeOffice } from "./actions";

export function OpenSettingsButton() {
  const settings = useSettingsDialog();
  // Closed, the dialog hands focus back to this button.
  return <Button onClick={(e) => settings.open(e.currentTarget)}>Open settings</Button>;
}

export function RemoveHomeOfficeButton({ id, name }: { id: string; name: string }) {
  return (
    <ConfirmButton
      variant="outline"
      size="sm"
      action={() => removeHomeOffice(id)}
      done="Home office removed."
      confirm={{ title: `Remove ${name}?`, description: "What was typed goes with it. Nothing in the books changes, as none of it is there.", yes: "Remove", no: "Keep it", destructive: true }}
    >
      <Trash2 />
      Remove
    </ConfirmButton>
  );
}
