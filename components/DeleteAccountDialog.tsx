"use client";

import { useId, useState, useTransition } from "react";
import { CircleAlert } from "lucide-react";
import { deleteMyAccount } from "@/app/(app)/workspaceActions";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { runAction } from "@/lib/runAction";

/**
 * Deleting your own account (S64), behind your email typed back. Refused, with
 * the reason, while you're a company's only owner.
 */
export default function DeleteAccountDialog({
  email,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  email: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** It has no Trigger to hand focus back to: useFocusReturn's `restore` (R-M60). */
  onCloseAutoFocus?: (e: Event) => void;
}) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // Its callers keep it mounted, so each opening starts clean: otherwise a
  // refusal, Cancel and reopen shows the email still typed (Delete live) and
  // the old refusal.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setTyped("");
      setError(null);
    }
  }
  const matches = typed.trim().toLowerCase() === email.toLowerCase();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending || !matches) return;
    setError(null);
    start(async () => {
      const r = await runAction(() => deleteMyAccount(typed), { quiet: true });
      if (r && !r.ok) setError(r.error);
    });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !pending && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Delete your account?</DialogTitle>
            <DialogDescription>
              You leave every company and can&rsquo;t sign in again as this account; your API keys and connected
              assistants stop working. What you recorded stays in the books — it&rsquo;s the company&rsquo;s. If
              you&rsquo;re a company&rsquo;s only owner, hand it on or delete it first.
            </DialogDescription>
          </DialogHeader>
          <label htmlFor={id} className="block text-sm">
            Type <span className="font-medium">{email}</span> to confirm.
          </label>
          {/* The refusal is read with the field it's about (R-L90). */}
          <Input
            id={id}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            aria-describedby={error ? `${id}-error` : undefined}
          />
          {error && (
            <Alert variant="destructive" id={`${id}-error`}>
              <CircleAlert />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => !pending && onOpenChange(false)} aria-disabled={pending}>
              Cancel
            </Button>
            {/* Not disabled while it runs, so focus stays put when it's refused (R-M60). */}
            <Button type="submit" variant="destructive" disabled={!matches} aria-disabled={pending}>
              {pending && <Spinner />}
              Delete my account
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
