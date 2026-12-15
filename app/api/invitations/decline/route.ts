import { NextResponse } from "next/server";
import { readFormData } from "@/lib/requestBody";
import { requireSession } from "@/lib/auth/session";
import { appOrigin } from "@/lib/auth/constants";
import { declineInvitation } from "@/lib/workspaces";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The Decline button beside Join (S61): a plain, Origin-checked form POST, like
// accept. An invitation someone didn't ask for should not sit on their
// /welcome page and in-app banner for a month.
export async function POST(req: Request) {
  const origin = appOrigin(req.url);
  const from = req.headers.get("origin");
  if (from && from !== origin) return new NextResponse("Forbidden", { status: 403 });

  const session = await requireSession();
  // A workspace id and a word: read up to 4 KB, as everything posted (R-M1).
  const form = await readFormData(req, 4096).catch(() => null);
  if (!form) return new NextResponse("Bad request", { status: 400 });
  const workspaceId = form.get("workspaceId");
  if (typeof workspaceId !== "string" || !workspaceId) return new NextResponse("Bad request", { status: 400 });

  await declineInvitation(session.email, workspaceId);
  // Back to where the button was: the banner in the app, or /welcome.
  const back = form.get("from") === "app" ? "/" : "/welcome?invitation=declined";
  return NextResponse.redirect(new URL(back, origin), { status: 303 });
}
