// Who may do what in a company's books. Pure, and safe in a client component:
// the checks that count are lib/auth/workspace.ts's (the app), lib/apiTokens.ts's
// and lib/mcp/shared.ts's (tokens), and each reads the rule from here.

/**
 * OWNER manages the company, its team and its banks, turns AI on, and alone
 * downloads the 1099 file with its whole taxpayer numbers; ACCOUNTANT keeps the
 * books: all a member does, and closing them and bringing in another tool's,
 * but none of what is an owner's; MEMBER keeps the books; VIEWER
 * reads them, an advisor or a board member, and changes nothing, in the app
 * or through an assistant (S88).
 */
export const ROLES = ["OWNER", "ACCOUNTANT", "MEMBER", "VIEWER"] as const;
export type Role = (typeof ROLES)[number];

const answersForTheBooks = (role: Role) => role === "OWNER" || role === "ACCOUNTANT";

/** Changing anything in the books: everyone but a viewer. Pages hide their write controls by it. */
export const mayEdit = (role: Role) => role !== "VIEWER";

/** Closing and reopening the books. */
export const mayCloseBooks = answersForTheBooks;

/** Importing a company's accounts and whole history from another tool (app/api/quickbooks). */
export const mayImportBooks = answersForTheBooks;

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
