"use client";

import { useEffect, useState } from "react";
import { CircleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { withNext } from "@/lib/auth/constants";
import type { SignInProvider } from "@/lib/auth/server";
import { answered, authClient } from "./authClient";

const LABELS: Record<SignInProvider, string> = {
  google: "Continue with Google",
};

export default function SignInButtons({
  providers,
  callbackURL,
}: {
  providers: SignInProvider[];
  callbackURL: string;
}) {
  const [pending, setPending] = useState<SignInProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Back from the provider without signing in, the browser may restore this
  // page from its back/forward cache, buttons still "Redirecting…" (A1-25).
  useEffect(() => {
    const restored = (e: PageTransitionEvent) => {
      if (e.persisted) setPending(null);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  async function signIn(provider: SignInProvider) {
    // aria-disabled rather than disabled, so the pressed button keeps focus (R-M60).
    if (pending) return;
    setPending(provider);
    setError(null);
    // Redirects to the provider on success; the provider sends the browser back
    // to /api/auth/callback/<provider>, which lands on callbackURL (or on
    // /login?error=... when it fails).
    const { error } = await answered(() =>
      authClient.signIn.social({
        provider,
        callbackURL,
        // Back to /login with where they were going, so a cancelled or failed
        // attempt can be retried without losing it — an assistant's OAuth
        // connect is a `next` (S66).
        errorCallbackURL: withNext("/login", callbackURL),
      })
    );
    if (error) {
      setPending(null);
      setError(error.message ?? "Couldn't start sign-in. Try again.");
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {providers.map((p) => (
        <Button
          key={p}
          type="button"
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => signIn(p)}
          aria-disabled={pending !== null}
        >
          {pending === p ? <Spinner /> : <GoogleIcon />}
          {pending === p ? "Redirecting…" : LABELS[p]}
        </Button>
      ))}
      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function GoogleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}
