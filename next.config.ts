import { existsSync, readFileSync } from "node:fs";
import type { NextConfig } from "next";

// The date math assumes the server's zone is UTC: ledger dates are stored at
// UTC midnight, lib/period.ts draws month boundaries with the local getters
// and formats them as UTC (M4). The Dockerfile sets TZ for the container; this does
// the same for `next dev`, `build` and `start` on a laptop — a Mac at UTC+5
// otherwise labels September "Aug 2026" on the overview.
process.env.TZ = "UTC";

// Response headers for every route (L8). Fonts are self-hosted by next/font
// (app/layout.tsx), so nothing is loaded from another origin and the policy
// is 'self' throughout. 'unsafe-inline' is what Next's RSC bootstrap scripts
// and Radix's inline styles need without a nonce pipeline; other origins are
// still refused, which is the part that matters for a books app.
//
// 'unsafe-eval' is for `next dev` only: React rebuilds stack frames with
// eval() there, so without it nothing hydrates in development — the pages
// render and every button is dead. A production build doesn't, and its
// policy has none.
const DEV_EVAL = process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'";

// The bucket a file goes to first, where there is one (lib/uploadStore.ts):
// named at build time, and that bucket alone.
const UPLOADS = process.env.UPLOADS_BUCKET_NAME
  ? ` https://${process.env.UPLOADS_BUCKET_NAME}.s3.${process.env.UPLOADS_BUCKET_REGION || process.env.AWS_REGION}.amazonaws.com`
  : "";

const CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${DEV_EVAL}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self'${UPLOADS}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

// Which commit this is, for /api/version. The Docker image is told in GIT_SHA;
// an Amplify build gets the files alone, so the deploy leaves it in one of them.
const BUILD_SHA = existsSync("BUILD_SHA") ? readFileSync("BUILD_SHA", "utf8").trim() : "";

const nextConfig: NextConfig = {
  ...(BUILD_SHA && { env: { GIT_SHA: BUILD_SHA } }),
  // The Dockerfile copies .next/standalone: a server.js with only the traced
  // dependencies, instead of the whole node_modules (M43).
  output: "standalone",
  // A second `next dev` in the same checkout — scripts/verifyAuth.sh's —
  // builds into a directory of its own: two dev servers writing one .next
  // overwrite each other's chunks and manifests, and the developer's breaks.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  // `next dev` otherwise writes an AGENTS.md into the checkout: its docs
  // pointer, and a block of upgrade reminders.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The OAuth metadata an MCP client looks for (lib/oauth.ts). `:path*` also
  // matches nothing, so the bare well-known path is served too; middleware
  // never sees these (its matcher skips paths with a dot). The last is the
  // ChatGPT plugin portal's domain check (app/api/openai-apps-challenge).
  async rewrites() {
    return [
      { source: "/.well-known/oauth-protected-resource/:path*", destination: "/api/oauth/protected-resource" },
      { source: "/.well-known/oauth-authorization-server/:path*", destination: "/api/oauth/authorization-server" },
      { source: "/.well-known/openai-apps-challenge", destination: "/api/openai-apps-challenge" },
    ];
  },
  // Settings was a page until 2026-10-09; its parts now have their own
  // (Integrations, Team, MCP, Rules) and what is left is the General dialog.
  // Old links land on the part most of them were for.
  async redirects() {
    return [
      { source: "/settings", destination: "/integrations", permanent: false },
      { source: "/settings/rules", destination: "/rules", permanent: false },
    ];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Content-Security-Policy", value: CSP },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          // TLS ends at the load balancer, which adds neither (S76). Browsers
          // ignore HSTS over http://localhost. Sign-in is a full-page redirect,
          // never a popup, so same-origin COOP costs nothing.
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
      // Except the consent page: an assistant may open it in a popup and
      // watch for the popup to close or come back, which same-origin cuts
      // off. Later rules win for the same header (R-L21).
      {
        source: "/oauth/authorize",
        headers: [{ key: "Cross-Origin-Opener-Policy", value: "unsafe-none" }],
      },
      // And a stored file, which this app's own pages frame to show a PDF
      // (components/FilePreview.tsx). Only ever a PDF or an image, and no
      // other site can frame it.
      {
        source: "/api/:kind(documents|receipts)/:id",
        headers: [
          { key: "Content-Security-Policy", value: CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'") },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
        ],
      },
    ];
  },
};

export default nextConfig;
