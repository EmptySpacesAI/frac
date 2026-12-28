"use client";

import { useState } from "react";
import Link from "next/link";
import { CircleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, withNext } from "@/lib/auth/constants";
import { answered, authClient, authErrorMessage } from "../authClient";

const MESSAGES: Record<string, string> = {
  INVALID_TOKEN: "This link has expired or was already used.",
  PASSWORD_TOO_SHORT: `Use at least ${PASSWORD_MIN_LENGTH} characters.`,
  PASSWORD_TOO_LONG: "That password is too long.",
};

export default function ResetForm({ token, next }: { token: string; next: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [spent, setSpent] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // aria-disabled rather than disabled, so the button keeps focus (R-M60).
    if (pending) return;
    const newPassword = String(new FormData(e.currentTarget).get("password") ?? "");
    setPending(true);
    setError(null);
    const { error } = await answered(() => authClient.resetPassword({ newPassword, token }));
    if (error) {
      setPending(false);
      setSpent(error.code === "INVALID_TOKEN");
      setError(authErrorMessage(error, MESSAGES));
      return;
    }
    window.location.assign(withNext("/login?reset=1", next));
  }

  return (
    <form onSubmit={submit}>
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor="reset-password">New password</FieldLabel>
          <Input
            id="reset-password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            aria-describedby="reset-password-rule"
          />
          {/* Said, not a placeholder that goes as typing starts (R-L13). */}
          <FieldDescription id="reset-password-rule">At least {PASSWORD_MIN_LENGTH} characters.</FieldDescription>
        </Field>
        {error && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>
              {error}{" "}
              {spent && (
                <Link href={withNext("/login?mode=forgot", next)} className="underline underline-offset-2">
                  Email me a new link
                </Link>
              )}
            </AlertDescription>
          </Alert>
        )}
        <Button type="submit" size="lg" className="w-full" aria-disabled={pending}>
          {pending && <Spinner />}
          {pending ? "Setting your password…" : "Set password"}
        </Button>
      </FieldGroup>
    </form>
  );
}
