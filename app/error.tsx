"use client";

import { startTransition, useEffect } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { BRAND, supportMailto } from "@/lib/brand";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";

// Outside the app shell: /login, /welcome, and the shell itself failing.
export default function RootError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  useEffect(() => {
    console.error(error);
  }, [error]);
  // reset() alone re-renders the server payload that already failed; refetch
  // it first, so a database that was waking up gets a second chance (S67).
  const retry = () =>
    startTransition(() => {
      router.refresh();
      reset();
    });
  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <Empty className="max-w-md border">
        <EmptyHeader>
          <EmptyTitle as="h1">Something went wrong</EmptyTitle>
          <EmptyDescription>
            The page hit an error{error.digest ? ` (ref ${error.digest})` : ""}. Try again, or sign in afresh.
          </EmptyDescription>
        </EmptyHeader>
        <div className="flex gap-2">
          <Button onClick={retry}>Try again</Button>
          <Button variant="outline" asChild>
            <a href="/login">Sign in</a>
          </Button>
          {/* Somewhere to send the reference (S89). */}
          <Button variant="ghost" asChild>
            <a href={supportMailto({ subject: `${BRAND.name} — an error`, lines: [error.digest ? `Reference: ${error.digest}` : "", "What I was doing:"] })}>Email us</a>
          </Button>
        </div>
      </Empty>
    </main>
  );
}
