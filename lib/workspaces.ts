import { randomBytes } from "node:crypto";
import { DAY_MS, formatDate } from "@/lib/period";
import { closingEntryIds } from "@/lib/balances";
import { Prisma } from "@prisma/client";
import { assertRlsInForce, systemDb, scopeTo, type TxClient, type WorkspaceDb } from "@/lib/db";
import { CASH_ON_HAND_CODE, MERCURY_CHECKING_CODE, NORMAL_BALANCE, TREASURY_CODE, isFeedCashCode, isReservedCode } from "@/lib/accounts";
import { ensureWorkspaceSettings } from "@/lib/settings";
import { BRAND } from "@/lib/brand";
import { Refused } from "@/lib/result";
import {
  ENTITY_TYPES,
  INDUSTRIES,
  SMALL_BUSINESS_ACCOUNTS,
  isEntityType,
  isIndustry,
  type ChartAccount,
  type CompanyProfile,
} from "@/lib/companyProfile";
import { DEFAULT_TAX_CATEGORY } from "@/lib/taxForms";
import type { Role } from "@/lib/roles";

// The chart of accounts a company with no business type has: a Delaware C-corp
// running a SaaS business, cash basis, which is what every company was before
// 2026-12-19. A company that says what it is gets chartFor() below instead:
// this chart less the banks it hasn't connected and the cap-table equity, plus
// what its business type and industry add (lib/companyProfile.ts).
//
// The sync code looks several of these up by code (1010, 1020, 1030, 1070,
// 1090, 1095, 1200, 2000, 2010, 2020, 4100, 4900, 4990, 5900, 6900), the transfer matcher books differences
// to 4950 and 5900, and lib/categorize/decide.ts books to 2600 and 5210 — so
// they are load-bearing, not suggestions (lib/accounts.ts → RESERVED_CODES;
// Ramp's 1095 and 2010 and Mercury's 1070 and 2020 are held only once their
// feed has booked, lib/syncRamp.ts and lib/syncMercury.ts).
//
// Company-specific accounts (a named customer's revenue, a second card) do not
// belong here — add them per workspace from the Chart of accounts page.
//
// `since` is the CHART_VERSION that added an account. Existing companies get a
// new default once (the seed), and never again after they delete it (S60).
// Bump CHART_VERSION with each addition.
export const CHART_VERSION = 5;

export const DEFAULT_ACCOUNTS: ChartAccount[] = [
  { code: "1010", name: "Brex Checking", type: "ASSET", description: "Brex business checking account" },
  { code: "1020", name: "Meow Checking", type: "ASSET", description: "Meow business checking account" },
  // Wise holds one balance per currency. 1030 is the USD balance; other
  // currencies are auto-created from the 1030-1069 band on first sync.
  { code: "1030", name: "Wise USD", type: "ASSET", description: "Wise Business USD balance", currency: "USD" },
  { code: "1070", name: "Mercury Checking", type: "ASSET", description: "Mercury checking and savings, one account for all of them. A move between two of them is matched as a transfer.", since: 3 },
  { code: "1200", name: "Treasury & Money Market", type: "ASSET", description: "Cash parked in T-bills, a treasury or money-market account (Meow Treasury, Brex Treasury, Mercury Treasury). A cash equivalent: it counts as cash, so a sweep there doesn't read as burn. Categorise a sweep to it once and the rule takes the rest.", since: 1 },
  { code: CASH_ON_HAND_CODE, name: "Cash on Hand", type: "ASSET", description: "Notes and coins: the till and petty cash. Add a cash sale or a petty cash purchase by hand with this as the account the money moved through; file a cash withdrawal from the bank here.", since: 5 },
  { code: "1090", name: "Wise Transfers Clearing", type: "ASSET", description: "Both legs of a Wise balance-to-balance move book here and net to zero. A non-zero balance means a leg is unsynced or unmatched; on a cross-currency conversion the residual is the realized FX gain/loss. See docs/wise.md." },
  { code: "1095", name: "Ramp Payments Clearing", type: "ASSET", description: `Ramp card payments, as Ramp reports them. Once the bank that paid is connected, its side is matched against each one and this nets to zero. A negative balance is what has been paid from a bank ${BRAND.name} doesn't see yet. Not cash.`, since: 2 },

  { code: "2000", name: "Brex Card", type: "LIABILITY", description: "Brex corporate card — amount owed" },
  { code: "2010", name: "Ramp Card", type: "LIABILITY", description: "Ramp corporate card — amount owed", since: 2 },
  { code: "2020", name: "Mercury IO Card", type: "LIABILITY", description: "Mercury IO corporate card — amount owed. Its charges book from the card; its payments from Mercury checking.", since: 4 },
  { code: "2600", name: "Due to Founders", type: "LIABILITY", description: "Money a founder put in, or paid on the company's behalf, until the company pays it back. A shareholder loan — not revenue." },

  { code: "3000", name: "Common Stock", type: "EQUITY", description: "Par value of the founders' and employees' shares." },
  { code: "3100", name: "Additional Paid-In Capital", type: "EQUITY", description: "Priced-round proceeds above par, and where SAFEs land when they convert." },
  // Equity, not debt: a SAFE is never repaid, it converts. That is how startup
  // CPAs book it, and it keeps a funded company from looking insolvent on
  // working capital.
  { code: "3200", name: "SAFE Notes", type: "EQUITY", description: "Money raised on SAFEs, at the amount received. Moves to Common Stock + APIC when a priced round converts it. Not revenue, not burn." },
  { code: "3900", name: "Retained Earnings", type: "EQUITY" },
  { code: "3950", name: "Opening Balance Equity", type: "EQUITY", description: `What a bank held before ${BRAND.name}'s history of it begins, booked once from the bank's own balance. Your CPA moves it to where it belongs (usually 3100 or 3900).`, since: 1 },

  { code: "4000", name: "Subscription Revenue", type: "INCOME", description: "Stripe payouts and customer invoices. The MRR line." },
  { code: "4100", name: "Card Rewards & Cashback", type: "INCOME", description: "Brex / Meow / Ramp cashback and reward redemptions. Not sales revenue." },
  { code: "4900", name: "Other Income", type: "INCOME", description: "Interest, credits, anything that isn't sales." },
  { code: "4950", name: "Realized FX Gain / (Loss)", type: "INCOME", description: "Realized gain or loss on currency conversions. Booked automatically when two halves of a cross-currency transfer are matched; reclassified by hand from 1090 Wise Transfers Clearing otherwise." },
  { code: "4990", name: "Uncategorized Income", type: "INCOME", description: "Money in that nobody has categorised yet. Not revenue until you say so." },

  { code: "5000", name: "Software & SaaS", type: "EXPENSE", description: "GitHub, Notion, Slack, AI subscriptions — the tools the team works in." },
  { code: "5100", name: "Cloud Infrastructure", type: "EXPENSE", description: "AWS, Vercel, model APIs — what it costs to run the product." },
  { code: "5200", name: "Payroll", type: "EXPENSE", description: "Employees, via Gusto / Rippling / Deel." },
  { code: "5210", name: "Founder Compensation", type: "EXPENSE", description: "What the founders pay themselves, salary or otherwise. Investors ask for this line on its own." },
  { code: "5250", name: "Insurance", type: "EXPENSE", description: "D&O, E&O, general liability, cyber — Vouch, Embroker, Hiscox and the like.", since: 1 },
  { code: "5300", name: "Contractors", type: "EXPENSE", description: "Freelancers and contractor platforms (Deel, Upwork). A US contractor paid enough in a year gets a 1099-NEC: Reports → 1099s has the list." },
  { code: "5400", name: "Office & Supplies", type: "EXPENSE" },
  { code: "5500", name: "Travel", type: "EXPENSE" },
  { code: "5600", name: "Meals & Entertainment", type: "EXPENSE" },
  { code: "5700", name: "Marketing & Advertising", type: "EXPENSE", description: "Ads, conferences, sponsorships, design." },
  { code: "5750", name: "Sales & Outbound", type: "EXPENSE", description: "Sales tooling: prospecting, outbound automation, CRM, sales enablement. Commissions also go here." },
  { code: "5800", name: "Professional Fees", type: "EXPENSE", description: "Legal, accounting, consulting" },
  { code: "5850", name: "Taxes & Government Fees", type: "EXPENSE", description: "Delaware franchise tax, registered agent, state filings, IRS. Not sales tax." },
  { code: "5900", name: "Bank & Card Fees", type: "EXPENSE" },
  { code: "6900", name: "Uncategorized Expense", type: "EXPENSE", description: "Default bucket for unmapped txns" },
];

// A bank's own accounts. A company with a business type gets them when it
// connects that bank (lib/syncWorkspace.ts → FEED_ACCOUNT_CODES), not before:
// a restaurant's chart doesn't open with five banks it has never heard of.
const FEED_ONLY_CODES = new Set(["1010", "1020", "1030", "1070", "1090", "1095", "2000", "2010", "2020"]);
// The cap table and the founders' pay: each business type brings its own.
const OWNER_CODES = new Set(["3000", "3100", "3200", "5210"]);

/** The stored profile, or null for a company that hasn't said what it is. */
export function profileOf(s: { entityType: string | null; industry: string | null } | null | undefined): CompanyProfile | null {
  if (!s || !isEntityType(s.entityType)) return null;
  return { entityType: s.entityType, industry: isIndustry(s.industry) ? s.industry : "OTHER" };
}

/**
 * The chart a company starts with. Later layers replace earlier ones by code:
 * the accounts every company has, what any small business adds, its
 * industry's, then its business type's (a nonprofit is its own industry).
 */
export function chartFor(profile: CompanyProfile | null): ChartAccount[] {
  const withTaxLine = (a: ChartAccount): ChartAccount =>
    a.taxLine || !DEFAULT_TAX_CATEGORY[a.code] ? a : { ...a, taxLine: DEFAULT_TAX_CATEGORY[a.code] };
  if (!profile) return DEFAULT_ACCOUNTS.map(withTaxLine);
  const byCode = new Map<string, ChartAccount>();
  const layers = [
    DEFAULT_ACCOUNTS.filter((a) => !FEED_ONLY_CODES.has(a.code) && !OWNER_CODES.has(a.code)),
    SMALL_BUSINESS_ACCOUNTS,
    profile.entityType === "NONPROFIT" ? [] : INDUSTRIES[profile.industry].accounts,
    ENTITY_TYPES[profile.entityType].accounts,
  ];
  for (const layer of layers) {
    // A replaced account keeps the version that first added its code, so the
    // top-up below treats it as the same account.
    for (const a of layer) byCode.set(a.code, { since: byCode.get(a.code)?.since, ...a });
  }
  return [...byCode.values()].map(withTaxLine).sort((a, b) => a.code.localeCompare(b.code));
}

// Rows for createMany. No workspaceId: the column defaults to the scoped one.
function defaultAccountRows(accounts: ChartAccount[]) {
  return accounts.map((a) => ({
    code: a.code,
    name: a.name,
    type: a.type,
    normalBalance: NORMAL_BALANCE[a.type],
    description: a.description,
    currency: a.currency ?? "USD",
    taxLine: a.taxLine ?? null,
    isCash:
      a.type === "ASSET" &&
      (isFeedCashCode(a.code) || a.code === TREASURY_CODE || a.code === MERCURY_CHECKING_CODE || a.code === CASH_ON_HAND_CODE),
  }));
}

/**
 * The seed's top-up, on every deploy: the reserved accounts the code books to
 * (which can't be deleted or re-coded, so this only repairs), plus any default
 * added since the company last got one (`since` > its chartVersion). Never
 * touches an existing account (skipDuplicates is ON CONFLICT DO NOTHING on the
 * per-workspace code), and never brings back a default the founder deleted or
 * re-coded (S60) — the categoriser files to Uncategorized when a code is gone.
 */
export async function ensureDefaultAccounts(db: WorkspaceDb): Promise<void> {
  await ensureWorkspaceSettings(db);
  const settings = await db.workspaceSettings.findFirstOrThrow({ select: { chartVersion: true, entityType: true, industry: true } });
  const due = chartFor(profileOf(settings)).filter((a) => isReservedCode(a.code) || (a.since ?? 0) > settings.chartVersion);
  await db.account.createMany({ data: defaultAccountRows(due), skipDuplicates: true });
  if (settings.chartVersion < CHART_VERSION) {
    await db.workspaceSettings.updateMany({ data: { chartVersion: CHART_VERSION } });
  }
}

/**
 * The same top-up for a few default codes only — a feed added after a
 * workspace was made (Ramp) makes sure of its own accounts at sync time, not
 * only when the seed next runs on deploy.
 */
export async function ensureDefaultAccountCodes(db: WorkspaceDb, codes: string[]): Promise<void> {
  const data = defaultAccountRows(chartFor(null)).filter((a) => codes.includes(a.code));
  await db.account.createMany({ data, skipDuplicates: true });
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** "Acme, Inc." → "acme-inc". Empty when nothing survives — the caller falls back. */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // the accents NFKD split off
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

/**
 * A slug for a company named `name` that no workspace has yet: the slugified
 * name, then name-2, name-3… Users never see slugs; they exist for scripts and
 * logs, so a suffix is fine.
 */
async function availableSlug(tx: TxClient, name: string, random = false): Promise<string> {
  const base = slugify(name) || "company";
  // A second try after two companies of one name raced for the same slug.
  if (random) return `${base.slice(0, 33)}-${randomBytes(3).toString("hex")}`;
  // A long name's candidates are cut short to fit the -n (A1-17), so look
  // past the cut: no suffix this lookup needs is longer than 8.
  const taken = new Set(
    (
      await tx.workspace.findMany({
        where: { slug: { startsWith: base.slice(0, 32) } },
        select: { slug: true },
      })
    ).map((w) => w.slug)
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base.slice(0, 40 - `-${n}`.length)}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * What granting access did: an Invitation was written (or its role updated),
 * an existing member's role was changed, or nothing, because they're a member
 * already (when asked to leave members alone), because it would have left
 * the workspace with no owner, or because the person inviting stopped being
 * an owner while they were at it.
 */
type Grant = "invited" | "role-updated" | "already a member" | "last owner" | "not an owner";

/**
 * Gives `email` a role in the workspace. Someone who is already a member has
 * their role changed — except the last owner, who cannot be demoted (M30) —
 * unless `members` is "leave": the Team page's invite form, where a member's
 * address typed again is a mistake, not a role change (their row has the
 * role picker). Anyone else gets an Invitation, whether or not they have
 * signed in before: they join when they accept it, on /welcome or from the
 * banner in the app (M32). Nobody is put into a company's books without a
 * click of their own.
 *
 * Inviting again renews the invitation (it lapses after INVITATION_DAYS) and
 * records who sent it, which is what the invitee is shown (S61).
 */
async function grantAccess(
  tx: TxClient,
  workspaceId: string,
  rawEmail: string,
  role: Role,
  invitedByUserId: string | null = null,
  members: "set role" | "leave" = "set role"
): Promise<Grant> {
  const email = rawEmail.trim().toLowerCase();
  const user = await tx.user.findUnique({ where: { email }, select: { id: true } });
  if (user) {
    const membership = await tx.membership.findUnique({
      where: { userId_workspaceId: { userId: user.id, workspaceId } },
      select: { id: true, role: true },
    });
    if (membership) {
      if (members === "leave") return "already a member";
      if (membership.role === "OWNER" && role !== "OWNER") {
        if (isLastActiveOwner(await lockOwners(tx, workspaceId), user.id)) return "last owner";
      }
      if (membership.role !== role) {
        await tx.membership.update({ where: { id: membership.id }, data: { role } });
        if (membership.role === "OWNER") await withdrawInvitationsFrom(tx, workspaceId, user.id);
      }
      return "role-updated";
    }
  }
  // The action checked that the inviter is an owner before this transaction
  // began. Removed or demoted in between, their invitations were withdrawn
  // (withdrawInvitationsFrom) and this one would land after, standing. The
  // owner rows are read under the lock those paths take, so it is one order
  // or the other: written first and withdrawn with the rest, or refused.
  if (invitedByUserId && !(await lockOwners(tx, workspaceId)).some((o) => o.userId === invitedByUserId)) {
    return "not an owner";
  }
  await tx.invitation.upsert({
    where: { workspaceId_email: { workspaceId, email } },
    update: { role, invitedByUserId, createdAt: new Date() },
    create: { workspaceId, email, role, invitedByUserId },
  });
  return "invited";
}

/**
 * Withdraws what someone invited people to, once they are no longer an owner:
 * only an owner may invite, and one sent to an address of their own would be a
 * way back in. Whoever is an owner now sends again the ones still wanted.
 */
async function withdrawInvitationsFrom(tx: TxClient, workspaceId: string, userId: string): Promise<void> {
  await tx.invitation.deleteMany({ where: { workspaceId, invitedByUserId: userId } });
}

/**
 * How long an invitation can be accepted for. An address that changes hands
 * (a departed employee's mailbox, a lapsed domain) should not find a standing
 * offer of someone's books; the owner can always send it again (S61).
 */
export const INVITATION_DAYS = 30;

/** Invitations created at or before this have lapsed. */
export function invitationCutoff(now = new Date()): Date {
  return new Date(now.getTime() - INVITATION_DAYS * 86_400_000);
}

// The workspace's owner memberships, locked for the rest of the transaction,
// so two concurrent removals or demotions cannot both see "two owners" and
// both go through (M30).
async function lockOwners(tx: TxClient, workspaceId: string): Promise<Array<{ userId: string; isDisabled: boolean }>> {
  return tx.$queryRaw<Array<{ userId: string; isDisabled: boolean }>>`
    SELECT m."userId", u."isDisabled" FROM "Membership" m
    JOIN "User" u ON u."id" = m."userId"
    WHERE m."workspaceId" = ${workspaceId} AND m."role" = 'OWNER'
    FOR UPDATE OF m
  `;
}

/**
 * Whether `userId` is an owner and no other owner can still sign in. A
 * disabled owner manages nothing, so a company left with only those is as
 * unreachable as one with none (R-L4).
 */
function isLastActiveOwner(owners: Array<{ userId: string; isDisabled: boolean }>, userId: string): boolean {
  return owners.some((o) => o.userId === userId) && !owners.some((o) => o.userId !== userId && !o.isDisabled);
}

/**
 * Why a company name can't be used, or null — the rule the welcome form, the
 * Settings rename and the CLI all keep (D5-13).
 */
export function companyNameError(name: string): string | null {
  if (!name.trim()) return "Give the company a name.";
  if (name.trim().length > 80) return "That name is too long — 80 characters at most.";
  return null;
}

/**
 * A workspace, its owner, its default chart and its settings row — all or
 * nothing, so a failure can't leave a half-made workspace squatting on the
 * slug. The slug is derived from the name unless given.
 *
 * `ownerUserId` is the person creating it for themselves (/welcome, /companies
 * /new): they are a member at once and recorded as the creator. Without it
 * (the CLI) the owner is invited by email and joins when they accept.
 */
export async function createWorkspace(input: {
  name: string;
  slug?: string;
  ownerEmail: string;
  ownerUserId?: string;
  /** What the company is; without it, the chart every company had before business types. */
  profile?: CompanyProfile;
}): Promise<{ id: string; slug: string; owner: "member" | "invited" }> {
  const name = input.name.trim();
  const badName = companyNameError(name);
  if (badName) throw new Error(badName);
  if (input.slug !== undefined && !SLUG_PATTERN.test(input.slug)) {
    throw new Error(`Slug "${input.slug}" must be lowercase letters, digits and dashes.`);
  }
  // The one place ledger rows are written through the system client's own
  // transaction (scoped with scopeTo below). Same guard as every scoped
  // query, so the exception is not also an exception to the check (L10).
  await assertRlsInForce();
  // Two people creating "Acme" at the same moment both see "acme" free; the
  // second insert hits the unique slug. Its transaction is gone, so the whole
  // creation is tried again with a random suffix (A1-17).
  for (let attempt = 0; ; attempt++) {
    try {
      return await createWorkspaceOnce(input, name, attempt > 0);
    } catch (e) {
      const slugClash =
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002" &&
        // Where the constraint is named depends on the driver (lib/db.ts), so the whole of it is looked through.
        JSON.stringify(e.meta ?? {}).includes("slug");
      if (!slugClash || input.slug !== undefined || attempt >= 2) throw e;
    }
  }
}

async function createWorkspaceOnce(
  input: { slug?: string; ownerEmail: string; ownerUserId?: string; profile?: CompanyProfile },
  name: string,
  randomSlug: boolean
): Promise<{ id: string; slug: string; owner: "member" | "invited" }> {
  return systemDb.$transaction(async (tx) => {
    if (input.ownerUserId) {
      // Counted under a lock on the creator, so two tabs creating at once
      // can't both see room for one more (R-L9).
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${input.ownerUserId} FOR UPDATE`;
      if ((await tx.workspace.count({ where: { createdByUserId: input.ownerUserId } })) >= COMPANIES_PER_CREATOR) {
        throw new CompanyLimitReached();
      }
      // Then how many they have made today, deleted ones included: each new
      // company starts with its own daily allowances, so making and deleting
      // them without end would be a way round every one.
      const since = new Date(Date.now() - DAY_MS);
      await tx.companyCreation.deleteMany({ where: { userId: input.ownerUserId, createdAt: { lt: since } } });
      if ((await tx.companyCreation.count({ where: { userId: input.ownerUserId } })) >= COMPANIES_PER_CREATOR_PER_DAY) {
        throw new Refused(
          `You've made ${COMPANIES_PER_CREATOR_PER_DAY} companies in the last 24 hours, the most one person can. Try again tomorrow, or write to us.`
        );
      }
      await tx.companyCreation.create({ data: { userId: input.ownerUserId } });
    }
    // Someone creating a company for themselves gets a random suffix whether
    // or not the name is taken: "acme-2" in an export's filename told them
    // another Acme uses Frac (R-L9). The CLI's companies keep plain slugs.
    const slug = input.slug ?? (await availableSlug(tx, name, randomSlug || !!input.ownerUserId));
    const workspace = await tx.workspace.create({
      data: { name, slug, createdByUserId: input.ownerUserId ?? null },
    });
    let owner: "member" | "invited";
    if (input.ownerUserId) {
      await tx.membership.create({ data: { userId: input.ownerUserId, workspaceId: workspace.id, role: "OWNER" } });
      owner = "member";
    } else {
      await grantAccess(tx, workspace.id, input.ownerEmail, "OWNER");
      owner = "invited";
    }
    await scopeTo(tx, workspace.id);
    await tx.account.createMany({ data: defaultAccountRows(chartFor(input.profile ?? null)).map((a) => ({ ...a, workspaceId: workspace.id })), skipDuplicates: true });
    await tx.workspaceSettings.create({
      data: {
        workspaceId: workspace.id,
        chartVersion: CHART_VERSION,
        entityType: input.profile?.entityType ?? null,
        industry: input.profile?.industry ?? null,
      },
    });
    return { id: workspace.id, slug: workspace.slug, owner };
  });
}

// Codes that mean the same thing on every chart, under a different name: what
// an owner is owed, what they put in and take out, prior years' profit, sales,
// owner pay, business taxes. Changing what a company is renames these even
// with history in them. Any other code a new chart wants that is already
// taken with history is left as it is.
const SAME_ROLE_CODES = new Set(["2600", "3000", "3050", "3900", "4000", "5210", "5850"]);

/** Every name a chart of ours gives each code: an account still wearing one was never renamed by a person. */
function ourNamesByCode(): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  const add = (a: ChartAccount) => names.set(a.code, (names.get(a.code) ?? new Set()).add(a.name));
  [DEFAULT_ACCOUNTS, SMALL_BUSINESS_ACCOUNTS, ...Object.values(INDUSTRIES).map((i) => i.accounts), ...Object.values(ENTITY_TYPES).map((e) => e.accounts)]
    .flat()
    .forEach(add);
  return names;
}

/**
 * Says what a company is, or changes it: saves the profile and brings the
 * chart up to it. Adds the accounts the new chart has and this one lacks, and
 * renames an account of ours to its new name when a person never renamed it
 * and it is either unused (no line, rule, invoice or bill on it) or one of
 * SAME_ROLE_CODES, which keeps the tax line it has. Never removes an
 * account, never touches one a person named, never moves a transaction.
 */
export async function setCompanyProfile(db: WorkspaceDb, profile: CompanyProfile): Promise<{ added: number; renamed: number }> {
  return db.$tx(async (tx) => {
    await tx.workspaceSettings.updateMany({ data: { entityType: profile.entityType, industry: profile.industry } });
    const chart = chartFor(profile);
    const existing = new Map(
      (await tx.account.findMany({ select: { id: true, code: true, name: true, type: true, taxLine: true, loan: { select: { id: true } }, _count: { select: { lines: true, rules: true, budgets: true, loansInterest: true, assets: true, assetsAccumulated: true, assetsDepreciation: true, invoiceLines: true, taxedInvoices: true, billLines: true, stockItems: true, costItems: true } } } })).map((a) => [a.code, a])
    );
    const ours = ourNamesByCode();
    // An owner's transfers book to this type's owner accounts by code. One of
    // the company's own already there (its "3050 Preferred Stock") would take
    // them, so the change waits until that account has another code.
    const { ownerIn, ownerOut } = ENTITY_TYPES[profile.entityType];
    for (const code of new Set([ownerIn, ownerOut])) {
      const have = existing.get(code);
      const want = chart.find((a) => a.code === code);
      if (have && want && (have.type !== want.type || !ours.get(code)?.has(have.name))) {
        throw new Refused(
          `${code} is “${have.name}”, an account of your own, and ${ENTITY_TYPES[profile.entityType].label.toLowerCase()} books ${ENTITY_TYPES[profile.entityType].owner}'s money to ${code} ${want.name}. Give yours another code on the Chart of accounts, then set the business type.`
        );
      }
    }
    let renamed = 0;
    for (const a of chart) {
      const have = existing.get(a.code);
      if (!have || have.name === a.name || have.type !== a.type || !ours.get(a.code)?.has(have.name)) continue;
      const sameRole = SAME_ROLE_CODES.has(a.code);
      // A rule that files to it is use, as a line is: renamed to another
      // account, it would take that counterparty's next charge with it. So is
      // a budget, which would become another account's, a loan or an asset
      // booked to it, whose entries would follow the new name, and a line of an
      // invoice or a bill, whose payment would be filed under it.
      const used = Object.values(have._count).some((n) => n > 0) || have.loan !== null;
      if (used && !sameRole) continue;
      await tx.account.update({
        where: { id: have.id },
        data: {
          name: a.name,
          description: a.description ?? null,
          // Every chart gives a same-role account the same tax line, so one
          // that differs, or is cleared, is a person's and stays.
          taxLine: sameRole ? have.taxLine : (a.taxLine ?? have.taxLine),
        },
      });
      renamed++;
    }
    const missing = chart.filter((a) => !existing.has(a.code));
    const { count: added } = await tx.account.createMany({ data: defaultAccountRows(missing), skipDuplicates: true });
    return { added, renamed };
  });
}

/**
 * Moves the fiscal year's first month (Settings). No entry changes. Refused
 * while a closing entry booked by hand sits on the old year's edge: the
 * statements leave it out only there (lib/balances.ts → CLOSING_ENTRIES), so
 * on the new year it would count, zeroing that year's profit and loss and
 * doubling it in retained earnings without a word.
 *
 * A budget (lib/budget.ts) is for a year by name, and each name now covers
 * other months. Which of the old months a new year should take its amounts
 * from is the owner's call, so they stay put: `budgets` says whether there are any to look over.
 */
export async function setFiscalYearStart(db: WorkspaceDb, month: number): Promise<{ budgets: boolean }> {
  const budgets = (await db.budgetLine.count({ take: 1 })) > 0;
  await db.$tx(async (tx) => {
    const before = await closingEntryIds(tx);
    await tx.workspaceSettings.updateMany({ data: { fiscalYearStartMonth: month } });
    if (before.size === 0) return;
    const after = await closingEntryIds(tx);
    // One that was reversed comes back with its reversal, and the two cancel.
    const stranded = await tx.journalEntry.findMany({
      where: { id: { in: [...before].filter((id) => !after.has(id)) }, reversesId: null, reversedBy: null },
      select: { date: true },
      orderBy: { date: "asc" },
    });
    if (stranded.length === 0) return;
    const dates = stranded.slice(0, 3);
    const n = stranded.length;
    throw new Refused(
      `The Journal has ${n === 1 ? "a closing entry" : `${n} closing entries`} booked by hand on the current year end (${dates.map((d) => formatDate(d.date)).join(", ")}${n > dates.length ? ", …" : ""}). With another fiscal year ${n === 1 ? "it" : "they"} would count in the reports and close that year twice. Reverse ${n === 1 ? "it" : "them"} in the Journal, then change the fiscal year.`
    );
  });
  return { budgets };
}

export async function renameWorkspace(workspaceId: string, rawName: string): Promise<void> {
  const name = rawName.trim();
  const badName = companyNameError(name);
  if (badName) throw new Error(badName);
  await systemDb.workspace.update({ where: { id: workspaceId }, data: { name } });
}

/**
 * Invites `email` to the workspace, or changes an existing member's role (the
 * CLI) or leaves it be (`members: "leave"`, the Team page).
 * `invitedByUserId` is the owner doing it (null from the CLI).
 */
export async function addMember(
  workspaceId: string,
  email: string,
  role: Role,
  invitedByUserId: string | null = null,
  members: "set role" | "leave" = "set role"
): Promise<Grant> {
  return systemDb.$transaction((tx) => grantAccess(tx, workspaceId, email, role, invitedByUserId, members));
}

/**
 * Changes a member's role — the Team page's role picker (S65). Unlike
 * addMember it never invites anyone: the person must already be a member.
 */
export async function setMemberRole(
  workspaceId: string,
  userId: string,
  role: Role
): Promise<"updated" | "unchanged" | "not a member" | "last owner"> {
  return systemDb.$transaction(async (tx) => {
    const membership = await tx.membership.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
      select: { id: true, role: true },
    });
    if (!membership) return "not a member";
    if (membership.role === role) return "unchanged";
    if (membership.role === "OWNER") {
      if (isLastActiveOwner(await lockOwners(tx, workspaceId), userId)) return "last owner";
    }
    await tx.membership.update({ where: { id: membership.id }, data: { role } });
    if (membership.role === "OWNER") await withdrawInvitationsFrom(tx, workspaceId, userId);
    return "updated";
  });
}

/** How many companies one person may create (S63). Joining by invitation is not limited. */
export const COMPANIES_PER_CREATOR = 10;

/** How many companies one person may make in any 24 hours, counting ones since deleted. */
export const COMPANIES_PER_CREATOR_PER_DAY = 10;

/** createWorkspace for someone who has already created COMPANIES_PER_CREATOR that still exist. */
export class CompanyLimitReached extends Error {
  constructor() {
    super(`Already ${COMPANIES_PER_CREATOR} companies created.`);
  }
}

/**
 * Deletes a company and everything in it: its books, bank transactions,
 * receipts, rules, bank connections, members, invitations and API tokens.
 * There is no undo — the caller (an owner, after typing the company's name)
 * is told to export first (S64).
 *
 * Journal lines go first, inside the same transaction, because the
 * JournalLine → Account foreign key is Restrict on purpose (prisma/
 * schema.prisma): a single DELETE on the workspace must not be enough to
 * erase a company's books by accident.
 */
export async function deleteWorkspace(workspaceId: string): Promise<void> {
  await assertRlsInForce();
  await systemDb.$transaction(
    async (tx) => {
      await scopeTo(tx, workspaceId);
      await tx.journalLine.deleteMany({ where: { workspaceId } });
      await tx.workspace.delete({ where: { id: workspaceId } });
    },
    { timeout: 60_000 }
  );
}

/**
 * Takes `email` out of the workspace — their membership, or their invitation if
 * they never accepted one. It bites on their next request: requireWorkspace()
 * re-reads memberships every time.
 *
 * This, not closing their mailbox, is how someone leaves. A provider's
 * "verified" means the address was verified once; a Google account on a
 * non-Google domain keeps vouching for it after the job is gone.
 *
 * Refuses to remove the last owner: a company with nobody who can manage it is
 * unreachable, not private. The owner rows are locked for the check, so two
 * owners removing each other at once cannot both succeed (M30).
 */
export async function removeMember(
  workspaceId: string,
  rawEmail: string
): Promise<"removed" | "uninvited" | "not a member" | "last owner"> {
  const email = rawEmail.trim().toLowerCase();
  return systemDb.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { email }, select: { id: true } });
    if (user && isLastActiveOwner(await lockOwners(tx, workspaceId), user.id)) return "last owner";
    // The invitation first: a Join at the same moment either finds it gone,
    // or holds its row until it has made the membership — which the delete
    // below, run after, then finds. Membership first, a Join could land
    // between the two and survive the withdrawal (R-L3).
    const invitations = await tx.invitation.deleteMany({
      where: { workspaceId, email },
    });
    // Their API tokens for this workspace go too. Without a membership they
    // already stop working (lib/apiTokens.ts), but a later re-invite must not
    // bring an old key back to life.
    await tx.apiToken.deleteMany({ where: { workspaceId, user: { email } } });
    // Nor an OAuth code not yet swapped for one: it lives ten minutes.
    await tx.oAuthCode.deleteMany({ where: { workspaceId, user: { email } } });
    const memberships = await tx.membership.deleteMany({
      where: { workspaceId, user: { email } },
    });
    if (user && memberships.count > 0) await withdrawInvitationsFrom(tx, workspaceId, user.id);
    if (memberships.count > 0) return "removed";
    return invitations.count > 0 ? "uninvited" : "not a member";
  });
}

/**
 * Everyone in a workspace, members first, then the invitations — including
 * lapsed ones, marked, so the owner can see why someone never turned up.
 */
export async function listTeam(workspaceId: string): Promise<{
  members: Array<{ userId: string; email: string; name: string; role: Role; since: Date }>;
  invitations: Array<{ email: string; role: Role; since: Date; expired: boolean }>;
}> {
  const [memberships, invitations] = await Promise.all([
    systemDb.membership.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
      select: { role: true, createdAt: true, user: { select: { id: true, email: true, name: true } } },
    }),
    systemDb.invitation.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" } }),
  ]);
  return {
    members: memberships.map((m) => ({
      userId: m.user.id,
      email: m.user.email,
      name: m.user.name,
      role: m.role as Role,
      since: m.createdAt,
    })),
    invitations: invitations.map((i) => ({
      email: i.email,
      role: i.role as Role,
      since: i.createdAt,
      expired: i.createdAt <= invitationCutoff(),
    })),
  };
}

/**
 * The companies where this person is the only active owner. Disabling them
 * leaves each with nobody to manage the team or the banks until they're
 * re-enabled — the CLI says so before it does (A1-27).
 */
export async function soleOwnerOf(rawEmail: string): Promise<string[]> {
  const email = rawEmail.trim().toLowerCase();
  // The other owners who can still sign in, not every active one: counting
  // this person, one already disabled made a company with one other owner
  // look like theirs alone.
  const owned = await systemDb.membership.findMany({
    where: { role: "OWNER", user: { email } },
    select: {
      workspace: {
        select: { name: true, memberships: { where: { role: "OWNER", user: { isDisabled: false, email: { not: email } } }, select: { id: true } } },
      },
    },
  });
  return owned.filter((m) => m.workspace.memberships.length === 0).map((m) => m.workspace.name);
}

/**
 * Locks a user out of everything (or lets them back in). Disabling also ends
 * their open sessions and deletes their API tokens and any OAuth code an
 * assistant hasn't swapped yet, and a disabled user can't start a new session
 * (lib/auth/server.ts). Returns false when no user has that email.
 */
export async function setUserDisabled(rawEmail: string, disabled: boolean): Promise<boolean> {
  const email = rawEmail.trim().toLowerCase();
  return systemDb.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({ where: { email }, data: { isDisabled: disabled } });
    if (disabled) {
      await tx.session.deleteMany({ where: { user: { email } } });
      await tx.apiToken.deleteMany({ where: { user: { email } } });
      // A code issued a moment ago would still be swapped for a token if they
      // are let back in within its ten minutes.
      await tx.oAuthCode.deleteMany({ where: { user: { email } } });
    }
    return updated.count > 0;
  });
}

export type PendingInvitation = {
  workspaceId: string;
  workspaceName: string;
  role: Role;
  since: Date;
  /** Who sent it — name and email — or null when it came from the CLI. */
  invitedBy: { name: string; email: string } | null;
};

/**
 * The live invitations waiting for this email, for /welcome and the in-app
 * banner. Each says who sent it: a company name alone is what a squatter or a
 * phisher would choose, and the invitee has nothing else to judge it by (S61).
 */
export async function pendingInvitations(email: string): Promise<PendingInvitation[]> {
  const rows = await systemDb.invitation.findMany({
    where: { email: email.toLowerCase(), createdAt: { gt: invitationCutoff() } },
    orderBy: { createdAt: "asc" },
    select: {
      workspaceId: true,
      role: true,
      createdAt: true,
      workspace: { select: { name: true } },
      invitedBy: { select: { name: true, email: true } },
    },
  });
  return rows.map((i) => ({
    workspaceId: i.workspaceId,
    workspaceName: i.workspace.name,
    role: i.role as Role,
    since: i.createdAt,
    invitedBy: i.invitedBy,
  }));
}

/** Turns an invitation down — the Decline button. Returns false when there was none. */
export async function declineInvitation(email: string, workspaceId: string): Promise<boolean> {
  const { count } = await systemDb.invitation.deleteMany({ where: { workspaceId, email: email.toLowerCase() } });
  return count > 0;
}

/**
 * Turns one invitation into a membership — the Join button. Safe only because
 * every user's email was verified before the user existed: by the provider, or
 * by the create-account link reaching it (R-L14). The invitation row is
 * deleted first and the membership created only if that delete found it, so
 * an owner withdrawing it at the same moment wins — removeMember deletes the
 * invitation before the membership for the same reason (L12, R-L3).
 * A lapsed invitation is not found (S61) and stays, marked, on the Team page.
 */
export async function acceptInvitation(
  user: { id: string; email: string },
  workspaceId: string
): Promise<"joined" | "not invited"> {
  return systemDb.$transaction(async (tx) => {
    let role: string;
    try {
      // `delete` (not deleteMany) so a row that is already gone throws P2025
      // and nothing is created from it.
      const invitation = await tx.invitation.delete({
        where: {
          workspaceId_email: { workspaceId, email: user.email.toLowerCase() },
          createdAt: { gt: invitationCutoff() },
        },
        select: { role: true },
      });
      role = invitation.role;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") return "not invited";
      throw e;
    }
    await tx.membership.upsert({
      where: { userId_workspaceId: { userId: user.id, workspaceId } },
      update: {},
      create: { userId: user.id, workspaceId, role },
    });
    return "joined";
  });
}

/**
 * Deletes a person's account: their sign-in methods, sessions, API tokens,
 * memberships and the user itself (S64). Refused while they are the only owner
 * of a company — it would be left with nobody who can manage it; they hand it
 * on or delete it first. What they recorded in the books stays: it is the
 * company's. The activity log keeps their name.
 */
export async function deleteUserAccount(
  userId: string
): Promise<{ ok: true } | { ok: false; error: string; companies?: string[] }> {
  return systemDb.$transaction(async (tx) => {
    const owned = await tx.membership.findMany({
      where: { userId, role: "OWNER" },
      select: { workspaceId: true, workspace: { select: { name: true } } },
    });
    const sole: string[] = [];
    for (const m of owned) {
      if (isLastActiveOwner(await lockOwners(tx, m.workspaceId), userId)) sole.push(m.workspace.name);
    }
    if (sole.length) {
      return {
        ok: false as const,
        error: `You're the only owner of ${sole.join(", ")}. Make someone else an owner, or delete ${sole.length === 1 ? "the company" : "those companies"}, first.`,
        companies: sole,
      };
    }
    // What they invited people to is withdrawn, in every company, as when an
    // owner is removed or steps down (withdrawInvitationsFrom): one sent to
    // another address of their own would be a way back in, and the row
    // outlives them otherwise (Invitation.invitedBy is SET NULL), naming
    // nobody as its sender.
    await tx.invitation.deleteMany({ where: { invitedByUserId: userId } });
    // Sessions, sign-in methods, tokens, codes and memberships cascade with
    // the user.
    await tx.user.delete({ where: { id: userId } });
    return { ok: true as const };
  });
}
