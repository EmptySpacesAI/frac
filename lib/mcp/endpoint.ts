import { originFromHeaders } from "@/lib/auth/constants";

// Where an assistant connects. APP_BASE_URL in production; the request's own
// host locally, where it is unset. A header that won't parse (a proxy chain's
// "https,http") falls back to the bare path rather than failing the page.
export function mcpEndpoint(h: Headers): string {
  try {
    return `${originFromHeaders(h)}/api/mcp`;
  } catch {
    return "/api/mcp";
  }
}
