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
