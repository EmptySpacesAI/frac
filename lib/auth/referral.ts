// A consented referral is a page name, never a browser ID or a raw query.
export const REFERRAL_COOKIE = "__Host-frac-source";
const pages = new Set([
  "/frac", "/frac/how-it-works", "/frac/ai", "/frac/ai/connect",
  "/frac/banks", "/frac/reports", "/frac/open-source", "/frac/pricing",
  "/frac/security", "/frac/faq", "/frac/support", "/frac/privacy", "/frac/terms",
]);

export function referralPage(params: URLSearchParams, referrer: string | null) {
  const page = params.get("utm_content");
  if (params.get("mode") !== "sign-up" || params.get("measure") !== "1" ||
      params.get("utm_source") !== "emptyspaces.ai" || params.get("utm_medium") !== "referral" ||
      params.get("utm_campaign") !== "frac" || !page || !pages.has(page)) return null;
  if (!referrer?.startsWith("https://emptyspaces.ai/")) return null;
  return page;
}

// Called after the new user transaction, never for a login or a link request.
// No analytics SDK, session details or customer identifiers in the event.
export function recordSignup(ctx: { getCookie(name: string): string | null | undefined } | null) {
  try {
    const page = ctx?.getCookie(REFERRAL_COOKIE);
    if (page && pages.has(page)) {
      console.info(JSON.stringify({ event: "frac_signup_completed", source: "emptyspaces.ai", page }));
    }
  } catch {
    // Optional reporting must never interrupt authentication.
  }
}
