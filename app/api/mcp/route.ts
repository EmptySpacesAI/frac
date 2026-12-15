import { handleMcpRequest } from "@/lib/mcp/http";
import { revalidateBooks } from "@/lib/cache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The MCP endpoint: how a customer's AI assistant reads and keeps their
// books. See docs/mcp.md. It has no session cookie — middleware.ts
// lets it through, and lib/mcp/http.ts authenticates every request by its
// bearer token (lib/apiTokens.ts) before anything else happens.
//
// A tool that changed the books revalidates the pages, like a server action
// does, so a person with the app open sees what their assistant just did.
const handle = (req: Request) => handleMcpRequest(req, { onWrite: revalidateBooks });

export { handle as GET, handle as POST, handle as DELETE, handle as OPTIONS };
