import { systemDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Wakes the database while someone is on the sign-in page. Production's Aurora
// pauses after five quiet minutes and takes ~15 s to resume; the sign-in
// callback is the first thing that needs it, so starting the resume as /login
// renders overlaps it with the time spent on Google's or GitHub's consent
// screen (D7-1). Public and cheap: one SELECT 1 at most once a minute per
// task — and only for the sign-in page itself. Another site's page posting
// here every minute kept a database that should sleep awake and billed
// (R-L83); a browser's own Sec-Fetch-Site says where a request came from, and
// anything else is answered the same, doing nothing. A script can send that
// header, as it can send a token to /api/mcp that is then looked up: keeping
// the database awake that way costs money, not data, and isn't stopped here.
let lastWarm = 0;

export async function POST(req: Request) {
  const now = Date.now();
  if (req.headers.get("sec-fetch-site") === "same-origin" && now - lastWarm > 60_000) {
    lastWarm = now;
    // Not awaited past the response: the point is to start the resume.
    void systemDb.$queryRaw`SELECT 1`.catch(() => {
      lastWarm = 0;
    });
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
