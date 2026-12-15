export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Which commit this task was built from (the Dockerfile's GIT_SHA). The deploy
// compares it with the commit it just rolled out: after a circuit-breaker
// rollback the old task still answers /login, and only this tells them apart
// (S24). Public, no database.
export function GET() {
  return Response.json({ build: process.env.GIT_SHA || "dev" }, { headers: { "cache-control": "no-store" } });
}
