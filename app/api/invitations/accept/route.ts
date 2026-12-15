import { NextResponse } from "next/server";
import { readFormData } from "@/lib/requestBody";
import { requireSession } from "@/lib/auth/session";
import { appOrigin } from "@/lib/auth/constants";
import { resolveUserId, WORKSPACE_COOKIE, workspaceCookieOptions } from "@/lib/auth/workspace";
import { acceptInvitation } from "@/lib/workspaces";
import { workspaceDb } from "@/lib/db";
import { noteWeb } from "@/lib/activity";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The Join button. A plain form POST (from /welcome and the in-app banner)
// rather than a server action, so it works without client JS and can be
// exercised by verify:auth. Origin-checked like logout: another site's form
// can't accept an invitation on someone's behalf.
export async function POST(req: Request) {
  const origin = appOrigin(req.url);
  const from = req.headers.get("origin");
  if (from && from !== origin) return new NextResponse("Forbidden", { status: 403 });

  const session = await requireSession();
  const userId = await resolveUserId(session);
  // A workspace id and a word: read up to 4 KB, as everything posted (R-M1).
  const form = await readFormData(req, 4096).catch(() => null);
  if (!form) return new NextResponse("Bad request", { status: 400 });
  const workspaceId = form.get("workspaceId");
  if (typeof workspaceId !== "string" || !workspaceId) return new NextResponse("Bad request", { status: 400 });

  const result = await acceptInvitation({ id: userId, email: session.email }, workspaceId);
  // Who can see the books is the company's business (R-M43).
  if (result === "joined") await noteWeb({ db: workspaceDb(workspaceId), userId, session }, "Joined the company", "by invitation");
  const res = NextResponse.redirect(new URL(result === "joined" ? "/" : "/welcome?invitation=gone", origin), { status: 303 });
  if (result === "joined") res.cookies.set(WORKSPACE_COOKIE, workspaceId, workspaceCookieOptions());
  return res;
}
