"use client";

import { useTransition } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import ConfirmButton from "@/components/ConfirmButton";
import { Button } from "@/components/ui/button";
import { runAction } from "@/lib/runAction";
import { removeCustomer, restoreCustomer } from "../actions";

export function RemoveCustomerButton({ id, name, hasInvoices }: { id: string; name: string; hasInvoices: boolean }) {
  return (
    <ConfirmButton
      variant="ghost"
      size="icon-sm"
      aria-label={`${hasInvoices ? "Archive" : "Delete"} ${name}`}
      title={hasInvoices ? `Archive ${name}?` : `Delete ${name}?`}
      description={hasInvoices ? "Their invoices stay as they are. You can restore them here." : "They have no invoices. This can't be undone."}
      confirm={hasInvoices ? "Archive" : "Delete"}
      done={hasInvoices ? `Archived ${name}.` : `Deleted ${name}.`}
      destructive={!hasInvoices}
      run={() => removeCustomer(id)}
    >
      <Trash2 />
    </ConfirmButton>
  );
}

export function RestoreCustomerButton({ id, name }: { id: string; name: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-disabled={pending}
      aria-label={`Restore ${name}`}
      onClick={() =>
        !pending &&
        start(async () => {
          const r = await runAction(() => restoreCustomer(id));
          if (r.ok) toast.success(`Restored ${name}.`);
        })
      }
    >
      Restore
    </Button>
  );
}
