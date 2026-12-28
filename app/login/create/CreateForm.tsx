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
import { BRAND } from "@/lib/brand";

// /sign-up/finish words its own errors (lib/auth/signUp.ts); none need replacing.
const MESSAGES: Record<string, string> = {};

export default function CreateForm({ token, email, next }: { token: string; email: string; next: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ code?: string; text: string } | null>(null);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // aria-disabled rather than disabled, so the button keeps focus (R-M60).
    if (pending) return;
    const form = new FormData(e.currentTarget);
    setPending(true);
    setError(null);
    const { error } = await answered(() =>
      authClient.$fetch("/sign-up/finish", {
        method: "POST",
        body: { token, name: String(form.get("name") ?? ""), password: String(form.get("password") ?? "") },
      })
    );
    if (error) {
      setPending(false);
      // Better Auth's error body ({code, message}) is spread onto it, untyped by $fetch.
      setError({ code: (error as { code?: string }).code, text: authErrorMessage(error, MESSAGES) });
      return;
    }
    // Signed in: a full load, so the app's server components see the cookie.
    window.location.assign(next);
  }

  return (
    <form onSubmit={submit}>
      {/* For a password manager: the account this password belongs to. */}
      <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor="create-name">Your name</FieldLabel>
          {/* Hints are tied to their fields, so a screen reader says them (R-L13). */}
          <Input id="create-name" name="name" autoComplete="name" required maxLength={80} aria-describedby="create-name-hint" />
          <FieldDescription id="create-name-hint">
            As it appears on a bank transfer: it's how {BRAND.name} recognises money you put in or take out as the owner.
          </FieldDescription>
        </Field>
        <Field>
          <FieldLabel htmlFor="create-password">Password</FieldLabel>
          <Input
            id="create-password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            aria-describedby="create-password-rule"
          />
          <FieldDescription id="create-password-rule">At least {PASSWORD_MIN_LENGTH} characters.</FieldDescription>
        </Field>
        {error && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>
              {error.text}{" "}
              {error.code === "INVALID_TOKEN" && (
                <Link href={withNext("/login?mode=sign-up", next)} className="underline underline-offset-2">
                  Email me a new link
                </Link>
              )}
              {error.code === "USER_ALREADY_EXISTS" && (
                <Link href={withNext("/login", next)} className="underline underline-offset-2">
                  Sign in
                </Link>
              )}
            </AlertDescription>
          </Alert>
        )}
        <Button type="submit" size="lg" className="w-full" aria-disabled={pending}>
          {pending && <Spinner />}
          {pending ? "Creating your account…" : "Create account"}
        </Button>
      </FieldGroup>
    </form>
  );
}
