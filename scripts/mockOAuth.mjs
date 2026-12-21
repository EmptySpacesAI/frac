// Loaded into the throwaway server scripts/verifyAuth.sh starts, and nowhere
// else (node --import via NODE_OPTIONS). Stands in for Google's token
// endpoint; everything else on the sign-in path
// — Better Auth, lib/auth/server.ts's hooks, the database — is the real thing.
// The `code` the test hands to /api/auth/callback/<provider> is base64url JSON
// of the identity the provider should report: {sub, email, verified, name}.
const realFetch = globalThis.fetch;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const identity = (code) => JSON.parse(Buffer.from(code, "base64url").toString());
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://oauth2.googleapis.com/token")) {
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : String(init?.body ?? ""));
    const id = identity(body.get("code"));
    const idToken = `${b64({ alg: "RS256", kid: "test" })}.${b64({
      iss: "https://accounts.google.com", aud: process.env.GOOGLE_CLIENT_ID, sub: id.sub,
      email: id.email, email_verified: id.verified, name: id.name,
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600,
    })}.c2ln`;
    return json({ access_token: "ya29.test-" + id.sub, id_token: idToken, expires_in: 3599, token_type: "Bearer", scope: "openid email profile" });
  }
  return realFetch(input, init);
};
