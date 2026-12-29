// Runs once when the Next server starts (Next's instrumentation hook), in the
// Node runtime only. The place for "is this box configured the way
// docs/deploying.md says" — checks that should fail or shout before the first
// request, not on it.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const production = process.env.NODE_ENV === "production";
  // Amplify gives the app its database, with TLS checked in lib/db.ts, and no URL.
  const amplify = Boolean(process.env.AMPLIFY_BACKEND_BRANCH_ARN);
  // host.docker.internal is how a container on a laptop reaches the local
  // Postgres — a smoke test of the image, never a production database.
  const isLocal = (url: string | undefined) => /@(localhost|127\.0\.0\.1|host\.docker\.internal)[:/]/.test(url ?? "");

  // M36: the TLS flags are Prisma's dialect and easy to lose. Without
  // sslaccept=strict Prisma accepts any certificate, and without
  // sslmode=require it falls back to plain text when TLS isn't offered
  // (R-L103). Enforced for any non-local database in production; a local
  // `pnpm build && pnpm start` keeps working.
  // Without the runtime URL nothing but /login renders, and /login is the
  // health check: the task turned healthy and served a site where every
  // sign-in failed. Thrown, like the rest below, so it never does.
  if (production && !amplify && !process.env.APP_DATABASE_URL?.trim()) {
    throw new Error("APP_DATABASE_URL is not set. See docs/database.md → \"Two roles\".");
  }

  if (production && !amplify) {
    for (const name of ["DATABASE_URL", "APP_DATABASE_URL"] as const) {
      const url = process.env[name];
      if (!url || isLocal(url)) continue;
      if (!/[?&]sslmode=require(&|$)/.test(url) || !/[?&]sslaccept=strict(&|$)/.test(url) || !/[?&]sslcert=/.test(url)) {
        throw new Error(
          `${name} must carry ?sslmode=require&sslcert=/etc/ssl/certs/rds-root.pem&sslaccept=strict — ` +
            `without sslaccept=strict Prisma accepts any certificate. See docs/database.md → "DATABASE_URL and TLS".`
        );
      }
    }
  }

  // S80: without these the site still loads and every sign-in fails. Thrown,
  // so the task never turns healthy, the circuit breaker rolls back, and the
  // deploy reports that (deploy.yml checks which revision is serving).
  //
  // APP_BASE_URL is asked for wherever the database is: without it the links
  // the app writes (an invoice email, a reset link) take their host from the
  // request's Host header, which is whatever a proxy in front let through. A
  // self-hosted copy with Postgres on the same machine is production too. On
  // a local database plain http://localhost is allowed, for a smoke test of
  // the build.
  if (production) {
    const base = (process.env.APP_BASE_URL ?? "").replace(/\/+$/, "");
    const smokeTest = isLocal(process.env.APP_DATABASE_URL) && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base);
    if (!/^https:\/\/[^/]+$/.test(base) && !smokeTest) {
      throw new Error(
        "APP_BASE_URL must be the public https origin, e.g. https://my.usefrac.app" +
          (isLocal(process.env.APP_DATABASE_URL) ? " (or http://localhost:<port> to try a build against a local database)" : "") +
          ". See docs/sign-in.md."
      );
    }
  }
  if (production && !isLocal(process.env.APP_DATABASE_URL)) {
    if (!process.env.BETTER_AUTH_SECRET?.trim()) {
      throw new Error("BETTER_AUTH_SECRET is not set. See docs/sign-in.md.");
    }
    const key = process.env.BOOKS_DATA_KEY?.trim();
    if (key && Buffer.from(key, "base64").length !== 32) {
      throw new Error("BOOKS_DATA_KEY must be 32 bytes, base64 (openssl rand -base64 32). See docs/database.md → \"Secrets at rest\".");
    }
  }

  // H13: loud, not fatal, so the app keeps serving while the key is added; a
  // bank token can't be saved meanwhile (lib/settings.ts refuses plaintext in
  // production).
  if (production && !process.env.BOOKS_DATA_KEY) {
    console.warn(
      "\n" +
        "  ⚠  BOOKS_DATA_KEY is not set. Bank tokens can't be saved, and any stored encrypted can't\n" +
        "     be read. Restore it in the app's environment (or generate one — openssl rand -base64 32\n" +
        "     — and re-save each bank token on Integrations), then restart the app.\n" +
        '     See docs/database.md → "Secrets at rest".\n'
    );
  }

  // Creating an account with an email, and setting a password, go by emailed
  // link (lib/auth/email.ts). Without the key /login offers neither. Loud, not
  // fatal: Google and existing passwords keep working meanwhile.
  if (production && !process.env.RESEND_API_KEY) {
    console.warn(
      "\n" +
        "  ⚠  RESEND_API_KEY is not set. Nobody can create an account with an email or reset a password.\n" +
        "     Add Resend's send-only key to the app's environment, then restart the app.\n" +
        '     See docs/deploying.md.\n'
    );
  }

  // M42: Prisma's default pool is num_cpus*2+1 — as few as 3 on a Fargate task — and a
  // dashboard load alone runs several concurrent transactions.
  if (production && !amplify && !isLocal(process.env.APP_DATABASE_URL) && !/[?&]connection_limit=/.test(process.env.APP_DATABASE_URL ?? "")) {
    console.warn(
      "  ⚠  APP_DATABASE_URL has no connection_limit; add &connection_limit=10&pool_timeout=45. See docs/database.md → \"Two roles\".\n"
    );
  }
}
