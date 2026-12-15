import Link from "next/link";
import Brand from "@/components/Brand";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { safeNextPath, withNext } from "@/lib/auth/constants";
import { signUpLinkEmail } from "@/lib/auth/signUp";
import { single } from "@/lib/searchParams";
import CreateForm from "./CreateForm";

type SearchParams = Promise<{ token?: string; next?: string }>;

export const dynamic = "force-dynamic";

export const metadata = { title: "Create your account", robots: { index: false } };

// Where a create-account link lands (lib/auth/signUp.ts). Opening it spends
// nothing — a mail scanner that follows links can't use it up; choosing a name
// and password does. Public, as everything under /login is: the token is the
// authority.
export default async function CreatePage({ searchParams }: { searchParams: SearchParams }) {
  const { token, next } = single(await searchParams);
  const email = typeof token === "string" && /^[a-f0-9]{48}$/.test(token) ? await signUpLinkEmail(token) : null;
  const back = safeNextPath(next);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-muted/50 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-4">
            <Brand />
          </div>
          <CardTitle className="text-lg">
            <h1>Create your account</h1>
          </CardTitle>
          <CardDescription>
            {email ? (
              <>
                For <strong className="text-foreground">{email}</strong>. Choose your name and the password you&apos;ll
                sign in with.
              </>
            ) : (
              "This link has expired or was already used."
            )}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {email && token ? (
            <CreateForm token={token} email={email} next={back} />
          ) : (
            <Link href={withNext("/login?mode=sign-up", back)} className="text-sm underline underline-offset-2">
              Email me a new link
            </Link>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
