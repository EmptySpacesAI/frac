import Link from "next/link";
import Brand from "@/components/Brand";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { safeNextPath, withNext } from "@/lib/auth/constants";
import { single } from "@/lib/searchParams";
import ResetForm from "./ResetForm";

type SearchParams = Promise<{ token?: string; error?: string; next?: string }>;

export const dynamic = "force-dynamic";

export const metadata = { title: "Set a password", robots: { index: false } };

// Where a set-password link lands. The emailed URL is Better Auth's
// /api/auth/reset-password/<token>, which checks the token and redirects here
// with ?token= (or ?error=INVALID_TOKEN when it's spent or expired). Public, as
// everything under /login is: the token is the authority.
export default async function ResetPage({ searchParams }: { searchParams: SearchParams }) {
  const { token, error, next } = single(await searchParams);
  const usable = typeof token === "string" && /^[A-Za-z0-9]{1,64}$/.test(token) && !error;
  const back = safeNextPath(next);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-muted/50 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-4">
            <Brand />
          </div>
          <CardTitle className="text-lg">
            <h1>Set a password</h1>
          </CardTitle>
          <CardDescription>
            {usable
              ? "Choose the password you'll sign in with. Setting it signs you out everywhere and disconnects your AI assistants."
              : "This link has expired or was already used."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {usable ? (
            <ResetForm token={token} next={back} />
          ) : (
            <Link href={withNext("/login?mode=forgot", back)} className="text-sm underline underline-offset-2">
              Email me a new link
            </Link>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
