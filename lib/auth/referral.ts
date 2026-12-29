// A consented referral is a page name, never a browser ID or a raw query.
export const REFERRAL_COOKIE = "__Host-frac-source";
// usefrac.app's pages (its src/lib/site.ts).
const pages = new Set([
  "/", "/how-it-works", "/banks", "/reports", "/migrate-from-quickbooks", "/pricing",
  "/quickbooks-pricing", "/quickbooks-cost-calculator", "/compare", "/quickbooks-alternative",
  "/free-quickbooks-alternative", "/quickbooks-desktop-alternative", "/wave-alternative",
  "/xero-alternative", "/gnucash-alternative", "/free-accounting-software", "/ai",
  "/ai/connect", "/quickbooks-mcp", "/accounting-software-for-claude", "/for", "/for/trades",
  "/for/restaurants", "/for/retail", "/for/agencies", "/for/real-estate", "/for/ecommerce",
  "/for/manufacturing", "/resources", "/open-source-accounting-software",
  "/double-entry-bookkeeping-software", "/ai-bookkeeping", "/accountants",
  "/bookkeeping-software-for-small-business", "/faq", "/support", "/open-source", "/security",
  "/privacy", "/terms",
]);

export function referralPage(params: URLSearchParams, referrer: string | null) {
  const page = params.get("utm_content");
  if (params.get("mode") !== "sign-up" || params.get("measure") !== "1" ||
      params.get("utm_source") !== "usefrac.app" || params.get("utm_medium") !== "referral" ||
      params.get("utm_campaign") !== "frac" || !page || !pages.has(page)) return null;
  if (!referrer?.startsWith("https://usefrac.app/")) return null;
  return page;
}

// Called after the new user transaction, never for a login or a link request.
// No analytics SDK, session details or customer identifiers in the event.
export function recordSignup(ctx: { getCookie(name: string): string | null | undefined } | null) {
  try {
    const page = ctx?.getCookie(REFERRAL_COOKIE);
    if (page && pages.has(page)) {
      console.info(JSON.stringify({ event: "frac_signup_completed", source: "usefrac.app", page }));
    }
  } catch {
    // Optional reporting must never interrupt authentication.
  }
}
