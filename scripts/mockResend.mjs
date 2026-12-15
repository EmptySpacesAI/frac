// Loaded into the throwaway server scripts/verifyAuth.sh starts, and nowhere
// else (node --import via NODE_OPTIONS). Stands in for Resend's send-email
// endpoint: each email lib/auth/email.ts sends is appended to the file in
// VERIFY_AUTH_OUTBOX as one JSON line {to, subject, text}, which is how the
// test reads the links it was sent. Everything else on the sign-in path —
// Better Auth, lib/auth/server.ts's hooks, the database — is the real thing.
import { appendFileSync } from "node:fs";

const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${process.env.RESEND_API_KEY}`) {
      return new Response(JSON.stringify({ name: "validation_error", message: "API key is invalid" }), { status: 401 });
    }
    const { to, subject, text } = JSON.parse(String(init?.body));
    appendFileSync(process.env.VERIFY_AUTH_OUTBOX, JSON.stringify({ to: to[0], subject, text }) + "\n");
    return new Response(JSON.stringify({ id: "test" }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
};
