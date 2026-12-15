"use client";

import { startTransition, useEffect } from "react";
import { useRouter } from "next/navigation";
import { CircleAlert } from "lucide-react";
import PageHeader from "@/components/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { BRAND, supportMailto } from "@/lib/brand";

// Rendered inside the app shell (sidebar, header, sign-out still there) when a
// page throws — a garbage ?period=, a database hiccup. Before this existed the
// user got Next's unstyled error page with no way out (M3).
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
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
    <div>
      <PageHeader title="Something went wrong" subtitle="This page couldn't be shown." />
      <Alert variant="destructive" className="max-w-xl">
        <CircleAlert />
        <AlertTitle>The page hit an error{error.digest ? ` (ref ${error.digest})` : ""}.</AlertTitle>
        <AlertDescription>
          <p>
            Try again. If it keeps happening, start from the sidebar — and the reference above
            helps us find it in the logs.
          </p>
          <div className="mt-3 flex gap-2">
            <Button size="sm" onClick={retry}>
              Try again
            </Button>
            <Button size="sm" variant="outline" asChild>
              <a href="/">Overview</a>
            </Button>
            {/* Somewhere to send the reference (S89). */}
            <Button size="sm" variant="ghost" asChild>
              <a href={supportMailto({ subject: `${BRAND.name} — an error`, lines: [error.digest ? `Reference: ${error.digest}` : "", "What I was doing:"] })}>Email us</a>
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}
