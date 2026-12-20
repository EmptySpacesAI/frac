import { handleApiRequest } from "@/lib/api/http";
import { revalidateBooks } from "@/lib/cache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The public REST API: see docs/api.md. It has no session cookie. middleware.ts
// lets it through, and lib/api/http.ts checks every request's bearer token
// before anything else happens. Every method comes here, so one it doesn't
// take is refused in the API's own words.
const handle = (req: Request) => handleApiRequest(req, { onWrite: revalidateBooks });

export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
