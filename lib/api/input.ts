// What the REST API (lib/api/http.ts) and the MCP tools (lib/mcp/shared.ts)
// both refuse of what they are sent, so that the two say no to the same things
// in the same words. Neither is a bookkeeping rule: those stay in lib/.

/**
 * The most lines one journal entry, or parts one split, may be sent with.
 * No real entry comes near it; without a ceiling one call could book a
 * transaction the journal page then has to draw.
 */
export const MAX_ENTRY_LINES = 500;

/** Text Postgres can't keep: a NUL, or half of a surrogate pair. It would fail as a server error. */
const UNSTORABLE = /\0|\p{Surrogate}/u;

export const UNSTORABLE_MESSAGE = "That holds a character that can't be kept.";

/** Where in `v` there is text that can't be stored, as the path to it, or null when all of it can. */
export function unstorableAt(v: unknown, at: string[] = []): string[] | null {
  if (typeof v === "string") return UNSTORABLE.test(v) ? at : null;
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      const bad = unstorableAt(x, [...at, k]);
      if (bad) return bad;
    }
  }
  return null;
}
