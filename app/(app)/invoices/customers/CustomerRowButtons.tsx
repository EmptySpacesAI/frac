"use client";

import { useRef, useState, useTransition } from "react";
import { Archive, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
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
import { CustomerDialog } from "../CustomerButton";
import { removeCustomer, restoreCustomer } from "../actions";

type Customer = { id: string; name: string; email: string | null; address: string | null };

/** Change, and Archive or Delete: what can be done to a customer who isn't archived. */
export function CustomerRowMenu({ workspaceId, customer, hasInvoices }: { workspaceId: string; customer: Customer; hasInvoices: boolean }) {
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [pending, start] = useTransition();
  const menu = useRef<HTMLButtonElement | null>(null);
  const focus = useFocusReturn();
  // Deleted, the row goes and this menu with it; archived, the menu gives way to Restore.
  const keep = useFocusFallback();
  const { name } = customer;

  function remove() {
    if (pending) return;
    start(async () => {
      const r = await runAction(() => removeCustomer(customer.id));
      if (r.ok) toast.success(r.message);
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
            aria-label={`Actions for ${name}`}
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
            Change…
          </DropdownMenuItem>
          <DropdownMenuItem
            variant={hasInvoices ? "default" : "destructive"}
            onSelect={() => {
              focus.remember(menu.current);
              setAsking(true);
            }}
          >
            {hasInvoices ? <Archive /> : <Trash2 />}
            {hasInvoices ? "Archive…" : "Delete…"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CustomerDialog workspaceId={workspaceId} customer={customer} open={editing} onOpenChange={setEditing} onCloseAutoFocus={focus.restore} />
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent ref={keep} onCloseAutoFocus={focus.restore}>
          <AlertDialogHeader>
            <AlertDialogTitle>{hasInvoices ? `Archive ${name}?` : `Delete ${name}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {hasInvoices ? "Their invoices stay as they are. You can restore them here." : "They have no invoices. This can't be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant={hasInvoices ? "default" : "destructive"} onClick={remove}>
              {hasInvoices ? "Archive" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function RestoreCustomerButton({ id, name }: { id: string; name: string }) {
  const [pending, start] = useTransition();
  // Restored, it gives way to the row's menu.
  const keep = useFocusFallback();
  return (
    <Button
      ref={keep}
      type="button"
      variant="ghost"
      size="sm"
      aria-disabled={pending}
      aria-label={`Restore ${name}`}
      onClick={() =>
        !pending &&
        start(async () => {
          const r = await runAction(() => restoreCustomer(id));
          if (r.ok) toast.success(r.message);
        })
      }
    >
      {pending && <Spinner />}
      {pending ? "Restoring…" : "Restore"}
    </Button>
  );
}
