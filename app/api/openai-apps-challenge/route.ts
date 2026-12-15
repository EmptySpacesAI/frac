export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Proves to OpenAI that we run this host, for the ChatGPT plugin submission
// (docs/chatgpt-plugin.md): their portal shows a token to serve, as plain
// text and nothing else, at /.well-known/openai-apps-challenge — a rewrite in
// next.config.ts, like the OAuth metadata. The token is
// OPENAI_APPS_CHALLENGE_TOKEN (Parameter Store in production); while it is
// unset the path is a 404 like any other.
export function GET() {
  const token = process.env.OPENAI_APPS_CHALLENGE_TOKEN?.trim();
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
  if (!token) return new Response("Not found", { status: 404, headers });
  return new Response(token, { status: 200, headers });
}
