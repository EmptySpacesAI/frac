import { CircleAlert } from "lucide-react";
import { headers } from "next/headers";
import { demoOffered } from "@/lib/auth/workspace";
import Brand, { ByEmptySpaces } from "@/components/Brand";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { canSendEmail } from "@/lib/auth/email";
import { signInProviders } from "@/lib/auth/server";
import { safeNextPath } from "@/lib/auth/constants";
import { getSession } from "@/lib/auth/session";
import { Button } from "@/components/ui/button";
import { FieldSeparator } from "@/components/ui/field";
import Link from "next/link";
import { BRAND } from "@/lib/brand";
import EmailSignIn from "./EmailSignIn";
import SignInButtons from "./SignInButtons";
import WarmUp from "./WarmUp";
import { single } from "@/lib/searchParams";

type SearchParams = Promise<{
  next?: string;
  error?: string;
  deleted?: string;
  reset?: string;
  mode?: string;
}>;

export const dynamic = "force-dynamic";

// The one page a stranger or a crawler reaches (every other path redirects
// here), so its title is the product's, not "Sign in" — that is what a search
// result shows. Canonical, so "/", "/login?next=…" and "/login" count as one.
export const metadata = {
  title: { absolute: `${BRAND.name} — ${BRAND.tagline}` },
  alternates: { canonical: "/login" },
};

// Better Auth sends a failed sign-in back here with ?error=<code>. Anything not
// listed shows the code itself, which is what to search the logs for.
const ERRORS: Record<string, string> = {
  access_denied: "Sign-in was cancelled.",
  email_not_verified:
    "That account's email address isn't verified with the provider. Verify it there, or sign in another way.",
  account_not_linked:
    "You already have an account with this email, and the provider didn't confirm the address is verified, so it wasn't linked. Sign in the way you did before.",
  // Better Auth also returns this when the user row is missing; disabled is the case that happens.
  unable_to_create_session: "Your account is disabled. Ask an owner of your company if that's a mistake.",
  email_not_found: "The provider didn't share an email address, so there's nothing to sign you in as.",
  account_reassigned:
    "That address is already someone else's account here. If it was passed on to you, ask an owner to invite you under an address of your own.",
};

export default async function LoginPage({ searchParams }: { searchParams: SearchParams }) {
  const { next, error, deleted, reset, mode } = single(await searchParams);
  // Someone already signed in who lands here (a bookmark, Back) is offered
  // the way in rather than only the sign-in buttons (A1-25). Not waited on
  // for long: this page renders while a sleeping database wakes.
  const session = await Promise.race([
    getSession().catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 1500)),
  ]);
  // A code is echoed only when it looks like one; anything else is
  // attacker-chosen copy inside a destructive alert (L11).
  const code = error && /^[a-z0-9_]{1,64}$/.test(error) ? error : error ? "unknown" : null;
  const message = code
    ? Object.hasOwn(ERRORS, code)
      ? ERRORS[code]
      : `Sign-in failed (${code}). Try again.`
    : null;

  const canEmail = canSendEmail();
  // Only where a demo company exists (the hosted app; lib/demoCompany.ts).
  // Every browser sends Sec-Fetch-Site; a health check doesn't, and must not
  // be what keeps the database awake (demoOffered).
  const hasDemo = !session && (await demoOffered((await headers()).has("sec-fetch-site")));

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-muted/50 p-4">
      <WarmUp />
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-4">
            <Brand />
          </div>
          <CardTitle className="text-lg">
            <h1>Sign in</h1>
          </CardTitle>
          <CardDescription>
            {BRAND.tagline.charAt(0).toUpperCase() + BRAND.tagline.slice(1)}.
            {signInProviders.length > 0 && canEmail
              ? " New here? GitHub or Google makes your account as you sign in, or create one below with your email."
              : signInProviders.length > 0
                ? " New here? GitHub or Google makes your account as you sign in."
                : canEmail
                  ? " New here? Create an account below with your email."
                  : ""}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {deleted === "1" && !message && (
            <p className="text-sm text-muted-foreground" role="status">
              Your account is deleted. What you recorded stays in your companies&rsquo; books.
            </p>
          )}
          {reset === "1" && !message && (
            <p className="text-sm text-muted-foreground" role="status">
              Your password is set. Sign in with it.
            </p>
          )}
          {message && (
            <Alert variant="destructive">
              <CircleAlert />
              <AlertDescription>{message}</AlertDescription>
            </Alert>
          )}
          {session && !message && (
            <Button asChild className="w-full">
              <Link href={safeNextPath(next)}>Continue as {session.email}</Link>
            </Button>
          )}
          {signInProviders.length > 0 && (
            <>
              <SignInButtons providers={signInProviders} callbackURL={safeNextPath(next)} />
              <FieldSeparator className="my-1 [&_[data-slot=field-separator-content]]:bg-card">or</FieldSeparator>
            </>
          )}
          <EmailSignIn
            callbackURL={safeNextPath(next)}
            initialMode={mode === "sign-up" || mode === "forgot" ? mode : "sign-in"}
            canEmail={canEmail}
          />
          {hasDemo && (
            <p className="pt-1 text-center text-sm">
              {/* A plain link: /demo is a route that sets a cookie, not a page to prefetch. */}
              <a href="/demo" className="font-medium underline underline-offset-4">
                Look around a demo company first
              </a>
              <span className="text-muted-foreground"> (no account needed)</span>
            </p>
          )}
          <p className="pt-1 text-xs text-muted-foreground">
            By continuing you agree to {BRAND.name}&apos;s{" "}
            <a href={BRAND.site.terms} className="underline underline-offset-2 hover:text-foreground">
              terms of service
            </a>{" "}
            and{" "}
            <a href={BRAND.site.privacy} className="underline underline-offset-2 hover:text-foreground">
              privacy policy
            </a>
            .
          </p>
        </CardContent>
      </Card>
      {/* The site, the policy and the maker, linked from the sign-in page: a
          page that is only "Continue with Google / GitHub" on a new domain is
          what Chrome's Safe Browsing takes for a phishing kit (it flagged
          my.usefrac.app on 2026-10-13). */}
      <a href={BRAND.site.url} className="text-sm text-muted-foreground transition-colors hover:text-foreground">
        What is {BRAND.name}? {BRAND.site.url.replace("https://", "")}
      </a>
      <ByEmptySpaces />
    </main>
  );
}
