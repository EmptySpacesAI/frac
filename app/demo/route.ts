import { NextResponse } from "next/server";
import { appOrigin, DEMO_COOKIE } from "@/lib/auth/constants";
import { demoCompany } from "@/lib/auth/workspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// /demo opens the demo company for a visitor with no account; /demo?exit
// leaves it. All it does is set or clear a cookie that says "show me the
// demo" (lib/auth/workspace.ts → requireWorkspace decides what that opens: the
// one company flagged in the database, read-only, and only for someone who
// isn't signed in). Where no demo company exists (a self-hosted copy that never
// seeded one), it goes to sign-in.
export async function GET(req: Request) {
  const origin = appOrigin(req.url);
  const secure = origin.startsWith("https://");
  const cookie = { httpOnly: true, sameSite: "lax" as const, path: "/", secure };
  const url = new URL(req.url);
  if (url.searchParams.has("exit")) {
    const res = NextResponse.redirect(new URL("/login", origin), { status: 303 });
    res.cookies.set(DEMO_COOKIE, "", { ...cookie, maxAge: 0 });
    return res;
  }
  if (!(await demoCompany())) return NextResponse.redirect(new URL("/login", origin), { status: 303 });
  const res = NextResponse.redirect(new URL("/", origin), { status: 303 });
  res.cookies.set(DEMO_COOKIE, "1", { ...cookie, maxAge: 24 * 60 * 60 });
  return res;
}
