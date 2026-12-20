// Who may do what in a company's books. Pure, and safe in a client component:
// the checks that count are lib/auth/workspace.ts's (the app), lib/apiTokens.ts's
// and lib/mcp/shared.ts's (tokens), and each reads the rule from here.

/**
 * OWNER manages the company, its team and its banks; ACCOUNTANT keeps the
 * books and closes them, which is theirs to decide when the return is filed,
 * but manages neither the team nor the banks; MEMBER keeps the books; VIEWER
 * reads them, an advisor or a board member, and changes nothing, in the app
 * or through an assistant (S88).
 */
export const ROLES = ["OWNER", "ACCOUNTANT", "MEMBER", "VIEWER"] as const;
export type Role = (typeof ROLES)[number];

/** Closing and reopening the books: the one thing between a member's reach and an owner's. */
export function mayCloseBooks(role: Role): boolean {
  return role === "OWNER" || role === "ACCOUNTANT";
}

export const ROLE_LABEL: Record<Role, string> = {
  OWNER: "Owner",
  ACCOUNTANT: "Accountant",
  MEMBER: "Member",
  VIEWER: "View only",
};

/** The role as words in a sentence: "Now an accountant." */
export const ROLE_WORDS: Record<Role, string> = {
  OWNER: "an owner",
  ACCOUNTANT: "an accountant",
  MEMBER: "a member",
  VIEWER: "view-only",
};
