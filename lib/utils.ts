export { cn } from "cn"

/** Up to two letters for an avatar: "Ada Lovelace" → AL, "ada@x.com" → AX. */
export function initials(name: string): string {
  return (
    name
      .split(/[\s@._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      // By code point: s[0] of an emoji is half a surrogate pair (R-L84).
      .map((s) => Array.from(s)[0]?.toUpperCase() ?? "")
      .join("") || "?"
  );
}

/** For a dialog that deletes a transaction: what becomes of the notes on it, or nothing. */
export function notesGo(count: number): string {
  if (count === 0) return "";
  return count === 1 ? " The note someone left on it goes with it." : ` The ${count} notes people left on it go with it.`;
}
