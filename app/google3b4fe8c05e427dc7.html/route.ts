export const dynamic = "force-dynamic";

// The verification file belongs to the hosted service only. Never verify
// a self-hosted installation or an alternate domain on the same server.
export function GET(request: Request) {
  if (process.env.APP_BASE_URL?.replace(/\/+$/, "") !== "https://my.usefrac.app" ||
      request.headers.get("host")?.toLowerCase() !== "my.usefrac.app") {
    return new Response("Not found", { status: 404 });
  }
  return new Response("google-site-verification: google3b4fe8c05e427dc7.html", {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
