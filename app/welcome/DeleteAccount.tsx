"use client";

import { useState } from "react";
import DeleteAccountDialog from "@/components/DeleteAccountDialog";
import { Button } from "@/components/ui/button";

/** /welcome's way out for someone who signed up and wants no company after all (R-M3). */
export default function DeleteAccount({ email }: { email: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs text-muted-foreground" onClick={() => setOpen(true)}>
        Delete account
      </Button>
      <DeleteAccountDialog email={email} open={open} onOpenChange={setOpen} />
    </>
  );
}
