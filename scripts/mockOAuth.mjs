// Loaded into the throwaway server scripts/verifyAuth.sh starts, and nowhere
// else (node --import via NODE_OPTIONS). Stands in for Google's token endpoint
// and GitHub's token and profile endpoints; everything else on the sign-in path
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
  if (url.startsWith("https://github.com/login/oauth/access_token")) {
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : String(init?.body ?? ""));
    return json({ access_token: body.get("code"), token_type: "bearer", scope: "read:user,user:email" });
  }
  if (url.startsWith("https://api.github.com/user")) {
    const h = new Headers(init?.headers);
    const id = identity((h.get("authorization") ?? "").replace(/^Bearer /, ""));
    if (url.endsWith("/emails")) return json([{ email: id.email, primary: true, verified: id.verified }]);
    return json({ id: Number(id.sub), login: id.name.toLowerCase().replace(/\s/g, ""), name: id.name, email: null, avatar_url: "https://avatars.example/x" });
  }
  return realFetch(input, init);
};
