"use client";

import { useEffect, useRef, useState } from "react";
import { CircleAlert, MailCheck } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { LINK_MINUTES, PASSWORD_MAX_LENGTH, RESET_PAGE } from "@/lib/auth/constants";
import { answered, authClient, authErrorMessage } from "./authClient";
import { BRAND } from "@/lib/brand";

type EmailMode = "sign-in" | "sign-up" | "forgot";

const MESSAGES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "That email and password don't match. If you signed up with Google, use that button.",
  // 10 wrong passwords for one address hold it for up to 15 minutes (lib/auth/server.ts).
  TOO_MANY_ATTEMPTS: "Too many wrong passwords for this address. Try again in 15 minutes, or reset your password.",
  PASSWORD_TOO_LONG: "That password is too long.",
  INVALID_EMAIL: "That isn't an email address.",
};

// The page's heading is "Sign in" whatever this form is doing; this one says
// what it is doing now (R-L13). Visible once it isn't signing in.
const HEADINGS: Record<EmailMode, string> = {
  "sign-in": "Sign in with email",
  "sign-up": "Create an account",
  forgot: "Set a password",
};

/**
 * Email and password, below the Google button: sign in, ask for a
 * link to create an account (lib/auth/signUp.ts), or ask for a link to set a
 * password. Both links answer the same whether or not the address has an
 * account; the email that arrives is what differs (lib/auth/email.ts). Without
 * a way to send email, only signing in is offered.
 */
export default function EmailSignIn({
  callbackURL,
  initialMode,
  canEmail,
}: {
  callbackURL: string;
  initialMode: EmailMode;
  canEmail: boolean;
}) {
  const [mode, setMode] = useState<EmailMode>(canEmail ? initialMode : "sign-in");
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<"sign-up" | "forgot" | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const sentRef = useRef<HTMLDivElement>(null);
  const switched = useRef(false);

  // The link or button pressed is replaced by what it switched to: focus goes
  // to the new heading (the email field, back at signing in, where the
  // heading isn't shown), or to the "we've emailed you" message (R-L13).
  useEffect(() => {
    if (sent) sentRef.current?.focus();
    else if (switched.current && mode === "sign-in") emailRef.current?.focus();
    else if (switched.current) headingRef.current?.focus();
    switched.current = false;
  }, [mode, sent]);

  function switchTo(m: EmailMode) {
    setMode(m);
    setError(null);
    switched.current = true;
  }

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // aria-disabled rather than disabled, so the button keeps focus (R-M60).
    if (pending) return;
    const address = email.trim().toLowerCase();
    setPending(true);
    setError(null);
    // Where they were going rides along through a create-account link, so an
    // assistant's OAuth connect (a `next`) survives a sign-up (S66). Not a
    // set-password link: the server drops it there, since anyone can ask for
    // one to someone else's inbox (R-M5).
    const password = String(new FormData(e.currentTarget).get("password") ?? "");
    const { error } = await answered(() =>
      mode === "sign-in"
        ? authClient.signIn.email({ email: address, password })
        : mode === "sign-up"
          ? authClient.$fetch("/sign-up/start", { method: "POST", body: { email: address, next: callbackURL } })
          : authClient.requestPasswordReset({ email: address, redirectTo: RESET_PAGE })
    );
    if (error) {
      setPending(false);
      const forgot = canEmail && (error as { code?: string }).code === "INVALID_EMAIL_OR_PASSWORD" ? " Forgotten it? Use “Forgot password?”." : "";
      setError(authErrorMessage(error, MESSAGES) + forgot);
      return;
    }
    if (mode === "sign-in") {
      // A full load, so the app's server components see the new cookie.
      window.location.assign(callbackURL);
      return;
    }
    setPending(false);
    setSent(mode);
  }

  if (sent) {
    return (
      <Alert role="status" ref={sentRef} tabIndex={-1} className="outline-none">
        <MailCheck />
        <AlertDescription className="space-y-2">
          <p>
            {sent === "sign-up" ? (
              <>
                We&apos;ve emailed <strong>{email.trim().toLowerCase()}</strong> a link to create your account. If the
                address already has one, the email says how to get in instead.
              </>
            ) : (
              <>
                If <strong>{email.trim().toLowerCase()}</strong> has a {BRAND.name} account, we&apos;ve emailed it a link to set a
                password.
              </>
            )}{" "}
            The link works for {LINK_MINUTES} minutes.
          </p>
          <button
            type="button"
            className="underline underline-offset-2 hover:text-foreground"
            onClick={() => {
              setSent(null);
              switchTo("sign-in");
            }}
          >
            Back to sign in
          </button>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <form onSubmit={submit} aria-labelledby="signin-heading">
      <FieldGroup className="gap-3">
        <h2
          id="signin-heading"
          ref={headingRef}
          tabIndex={-1}
          className={mode === "sign-in" ? "sr-only" : "text-sm font-medium outline-none"}
        >
          {HEADINGS[mode]}
        </h2>
        <Field>
          <FieldLabel htmlFor="signin-email">Email</FieldLabel>
          <Input
            id="signin-email"
            ref={emailRef}
            name="email"
            type="email"
            autoComplete={mode === "sign-in" ? "username" : "email"}
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        {mode === "sign-in" && (
          <Field>
            <div className="flex items-center justify-between">
              <FieldLabel htmlFor="signin-password">Password</FieldLabel>
              {canEmail && (
                <button
                  type="button"
                  className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  onClick={() => switchTo("forgot")}
                >
                  Forgot password?
                </button>
              )}
            </div>
            <Input
              id="signin-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              maxLength={PASSWORD_MAX_LENGTH}
            />
          </Field>
        )}
        {error && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Button type="submit" size="lg" className="w-full" aria-disabled={pending}>
          {pending && <Spinner />}
          {/* The label says it is working: the spinner alone is silent to a screen reader. */}
          {pending
            ? mode === "sign-in"
              ? "Signing in…"
              : "Sending…"
            : mode === "sign-in"
              ? "Sign in"
              : mode === "sign-up"
                ? "Email me a sign-up link"
                : "Email me a link"}
        </Button>
        {canEmail && (
          <p className="text-center text-sm text-muted-foreground">
            {mode === "sign-in" ? (
              <>
                New to {BRAND.name}?{" "}
                <button type="button" className="text-foreground underline underline-offset-2" onClick={() => switchTo("sign-up")}>
                  Create an account
                </button>
              </>
            ) : (
              <button type="button" className="text-foreground underline underline-offset-2" onClick={() => switchTo("sign-in")}>
                {mode === "sign-up" ? "I have an account" : "Back to sign in"}
              </button>
            )}
          </p>
        )}
      </FieldGroup>
    </form>
  );
}
