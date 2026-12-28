// Who works in a company's books, and how they get there: invitations by
// email, what each role may do, and the Clients page of someone who keeps the
// books of several companies.
//
//   pnpm run verify:team
//
// Needs a local Postgres with migrations applied (docs/development.md → "Local
// dev"). Resend is stood in for here: no mail is ever sent. Makes workspaces
// of its own and deletes them.
//
// Run it after touching lib/invite.ts, lib/auth/email.ts, lib/roles.ts,
// lib/clients.ts, the team functions in lib/workspaces.ts or the guards in
// lib/auth/workspace.ts.
import { assertLocalDatabase } from "./localOnly";
import { systemDb, workspaceDb } from "@/lib/db";
import { acceptInvitation, addMember, COMPANIES_PER_CREATOR_PER_DAY, createWorkspace, deleteUserAccount, deleteWorkspace, pendingInvitations, removeMember, setMemberRole } from "@/lib/workspaces";
import { clientCompanies } from "@/lib/clients";
import { Refused } from "@/lib/result";
import { DAY_MS } from "@/lib/period";
import { addTransaction } from "@/lib/manual";
import { setBooksLock } from "@/lib/lock";
import { inviteByEmail } from "@/lib/invite";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}

const PREFIX = "zz-team-";
const at = (who: string) => `${PREFIX}${who}@example.invalid`;
const ORIGIN = "https://books.test";

async function cleanup() {
  for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: PREFIX } }, select: { id: true } })) {
    await deleteWorkspace(w.id);
  }
  await systemDb.user.deleteMany({ where: { email: { startsWith: PREFIX } } });
}

const person = (who: string, name = "") =>
  systemDb.user.create({ data: { email: at(who), name, emailVerified: true }, select: { id: true, email: true } });

/** Everything Resend was asked to send, the refused ones too. */
let asked = 0;

type Mail = { to: string[]; subject: string; text: string; html: string };

/** Runs `fn` with Resend answering `status`, and returns what it was asked to send. */
async function withResend(status: number, fn: () => Promise<void>): Promise<Mail[]> {
  const sent: Mail[] = [];
  const [realFetch, realKey, realError] = [globalThis.fetch, process.env.RESEND_API_KEY, console.error];
  process.env.RESEND_API_KEY = "re_verify_team";
  console.error = () => {};
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) !== "https://api.resend.com/emails") throw new Error(`unexpected request to ${String(url)}`);
    asked++;
    sent.push(JSON.parse(String(init?.body)) as Mail);
    return new Response("{}", { status });
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
    if (realKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = realKey;
  }
  return sent;
}

async function invitations() {
  console.log("\n— inviting by email —");
  const owner = await person("owner", "Call 555-0100 now");
  const ws = await createWorkspace({ name: "Account locked: see evil.example", slug: `${PREFIX}a`, ownerEmail: owner.email, ownerUserId: owner.id });
  const workspace = { id: ws.id, name: "Account locked: see evil.example" };
  const inviter = { userId: owner.id, email: "olive.owner@example.invalid" };
  const invite = (email: string, from = inviter) => inviteByEmail({ workspace, email, role: "MEMBER", inviter: from, origin: ORIGIN });
  // An invitation is an owner's to send, so each sender here is one.
  const coOwner = async (who: string) => {
    const p = await person(who);
    await systemDb.membership.create({ data: { userId: p.id, workspaceId: ws.id, role: "OWNER" } });
    return p;
  };

  delete process.env.RESEND_API_KEY;
  const quiet = await invite(at("quiet"));
  check("without a key the invitation is made and the owner told to pass it on", quiet.ok && /doesn't email them — tell them to sign in at books\.test/.test(quiet.message) && (await pendingInvitations(at("quiet"))).length === 1, quiet);

  let first: Awaited<ReturnType<typeof invite>> | undefined;
  const [mail] = await withResend(200, async () => {
    first = await invite(at("first"));
  });
  check("with one it is emailed, and the message says so", !!first?.ok && /We've emailed them/.test(first.message) && mail?.to[0] === at("first"), first);
  const everything = `${mail?.subject} ${mail?.text} ${mail?.html}`;
  check("…naming the inviter by their verified address", everything.includes(inviter.email));
  check("…and saying nothing they wrote: not the company, not their name", !/evil\.example|Account locked|555-0100/.test(everything), everything);
  const links = [...everything.matchAll(/https?:\/\/[^\s"<]+/g)].map((m) => m[0]);
  check("…its only link is the sign-in page", links.length > 0 && links.every((l) => l === `${ORIGIN}/login`), links);
  check("…shown to them after signing in, sender and company both", (await pendingInvitations(at("first")))[0]?.workspaceName === workspace.name);

  const odd = await person("odd");
  const from = async (id: string, email: string, to: string) =>
    (await withResend(200, async () => void (await invite(to, { userId: (await coOwner(id)).id, email }))))[0];
  const wordy = [
    '"your account is locked"@example.invalid',
    "your-account-is-locked-call-1-800-555-0100@example.invalid",
    "me@your-account-is-locked.example",
    "account.is.locked@example.invalid",
    "locked.18005550100@example.invalid",
    "me@account-locked.example",
    "me@account.is.locked.example",
    "555-0100@example.invalid",
    "locked@555.0100.example",
  ];
  for (const [i, email] of wordy.entries()) {
    const m = await from(`wordy-${i}`, email, at(`second${i}`));
    check(`an address that spells a sentence isn't quoted (${i + 1})`, !!m && !/locked/.test(m.text + m.html) && /^Someone invited you/.test(m.text), m?.text);
  }
  const tagged = await from("tagged", "me+account-locked@example.invalid", `${PREFIX}victim+call-555-0100@example.invalid`);
  check("nor is either address's +tag", !!tagged && /^me@example\.invalid invited you/.test(tagged.text) && !/locked|555/.test(tagged.text + tagged.html + tagged.subject), tagged?.text);

  let refused: Awaited<ReturnType<typeof invite>> | undefined;
  await withResend(422, async () => {
    refused = await invite(at("bounce"));
  });
  check("refused by Resend: invited all the same, and the owner told to pass it on", !!refused?.ok && /email didn't go out — tell them/.test(refused.message) && (await pendingInvitations(at("bounce"))).length === 1, refused);

  // Each from a different inviter: only the inbox's limit is in play.
  const again = await withResend(200, async () => {
    for (let i = 0; i < 5; i++) await invite(`${PREFIX}same+${i}@example.invalid`, { userId: (await coOwner(`again-${i}`)).id, email: at("x") });
  });
  check("three a day to one inbox, however it is tagged", again.length === 3, again.length);
  const afterFailure = await withResend(200, async () => {
    for (let i = 0; i < 4; i++) await invite(at("bounce"), { userId: (await coOwner(`after-${i}`)).id, email: at("x") });
  });
  check("…and a mail that never went isn't counted against it", afterFailure.length === 3, afterFailure.length);

  const [busy, unlucky] = [await coOwner("busy"), await coOwner("unlucky")];
  const many = await withResend(200, async () => {
    for (let i = 0; i < 14; i++) await invite(at(`many${i}`), { userId: busy.id, email: at("x") });
  });
  check("ten a day from one inviter", many.length === 10, many.length);
  const refusedMany = await withResend(422, async () => {
    for (let i = 0; i < 14; i++) await invite(at(`bad${i}`), { userId: unlucky.id, email: at("x") });
  });
  check("…refused ones counted, so they can't spend the sign-in links' sender", refusedMany.length === 10, refusedMany.length);

  const crowd = await withResend(200, async () => {
    for (let i = 0; i < 70; i++) await invite(at(`crowd${i}`), { userId: (await coOwner(`crowd-${i}`)).id, email: at("x") });
  });
  check("sixty a day from everyone together, so the sign-in links keep theirs", crowd.length > 0 && asked === 60, asked);

  await systemDb.membership.create({ data: { userId: odd.id, workspaceId: ws.id, role: "VIEWER" } });
  const member = await withResend(200, async () => {
    const r = await invite(odd.email);
    check("a member isn't invited again, nor demoted or emailed", !r.ok && /already a member/.test(r.error), r);
  });
  check("…no mail", member.length === 0);
}

async function clients() {
  console.log("\n— one accountant, many clients —");
  const cpa = await person("cpa");
  const boss = await person("boss");
  const company = (slug: string, name: string) => createWorkspace({ name, slug: `${PREFIX}${slug}`, ownerEmail: boss.email, ownerUserId: boss.id });
  const [quiet, busy, broken, theirs] = [await company("quiet", "Aspen Dental"), await company("busy", "Birch Bakery"), await company("broken", "Zephyr Cycles"), await company("theirs", "Not A Client")];
  for (const w of [quiet, busy, broken]) await systemDb.membership.create({ data: { userId: cpa.id, workspaceId: w.id, role: w === busy ? "MEMBER" : "ACCOUNTANT" } });

  // Two waiting in Birch Bakery, three in the company they have no part in.
  const waiting = async (id: string, n: number) => {
    const db = workspaceDb(id);
    const account = async (code: string) => (await db.account.findFirstOrThrow({ where: { code } })).id;
    const [categoryAccountId, fundsAccountId] = [await account("6900"), await account("1010")];
    for (let i = 0; i < n; i++) {
      const r = await addTransaction(db, { direction: "OUT", date: new Date("2026-03-02"), description: `Something ${i}`, amountCents: 1000 + i, categoryAccountId, fundsAccountId });
      if (!r.ok) throw new Error(JSON.stringify(r));
    }
  };
  await waiting(busy.id, 2);
  await waiting(theirs.id, 3);
  const [hour, day] = [new Date(Date.now() - 3_600_000), new Date(Date.now() - 86_400_000)];
  // Only whether a credential is there is read, never what it says.
  await workspaceDb(quiet.id).workspaceSettings.updateMany({ data: { brexUserToken: "x", brexLastSyncAt: hour, mercuryApiToken: "x", mercuryLastSyncAt: day } });
  await workspaceDb(broken.id).workspaceSettings.updateMany({ data: { brexUserToken: "x", brexLastSyncAt: hour, brexLastError: "The bank refused the saved credentials" } });
  await setBooksLock(workspaceDb(quiet.id), new Date("2025-12-31"));

  const list = await clientCompanies(cpa.id);
  check("lists the companies they belong to, those waiting on them first, and no other", list.map((c) => c.name).join() === "Birch Bakery,Zephyr Cycles,Aspen Dental", list.map((c) => c.name));
  const of = (name: string) => list.find((c) => c.name === name)!;
  check("each with its own count to review", list.map((c) => c.toReview).join() === "2,0,0", list.map((c) => c.toReview));
  check("…its own close date", of("Aspen Dental").closedThrough?.toISOString().slice(0, 10) === "2025-12-31" && of("Birch Bakery").closedThrough === null, of("Aspen Dental"));
  check("…the bank furthest behind", of("Aspen Dental").banks === 2 && of("Aspen Dental").syncedAt?.getTime() === day.getTime());
  check("…the bank that has a problem", of("Zephyr Cycles").failing.join() === "brex" && of("Aspen Dental").failing.length === 0);
  check("…and what they are there", of("Birch Bakery").role === "MEMBER" && of("Aspen Dental").role === "ACCOUNTANT");
  check("no bank says none, not synced", of("Birch Bakery").banks === 0 && of("Birch Bakery").syncedAt === null);
  await systemDb.membership.deleteMany({ where: { userId: cpa.id, workspaceId: busy.id } });
  check("a company they are removed from is gone from it", !(await clientCompanies(cpa.id)).some((c) => c.name === "Birch Bakery"));
  check("someone in none has an empty list", (await clientCompanies((await person("nobody")).id)).length === 0);
}

/** Who stops being an owner can't come back through an invitation of their own. */
async function formerOwners() {
  console.log("\n— an owner who isn't one any more —");
  const [stays, goes] = [await person("stays"), await person("goes")];
  const ws = await createWorkspace({ slug: `${PREFIX}former`, name: "Former", ownerEmail: stays.email });
  await acceptInvitation(stays, ws.id);
  const pending = async () => (await systemDb.invitation.findMany({ where: { workspaceId: ws.id }, orderBy: { email: "asc" }, select: { email: true } })).map((i) => i.email.slice(PREFIX.length).split("@")[0]).join();
  const joinAs = (role: "OWNER" | "MEMBER") => systemDb.membership.upsert({ where: { userId_workspaceId: { userId: goes.id, workspaceId: ws.id } }, update: { role }, create: { userId: goes.id, workspaceId: ws.id, role } });
  const second = await person("goes-second");
  const invite = async () => {
    await joinAs("OWNER");
    await addMember(ws.id, second.email, "OWNER", goes.id);
    await addMember(ws.id, at("kept"), "MEMBER", stays.id);
  };

  await invite();
  check("still an owner, theirs stand", (await setMemberRole(ws.id, goes.id, "OWNER")) === "unchanged" && (await pending()) === "goes-second,kept", await pending());
  await setMemberRole(ws.id, goes.id, "ACCOUNTANT");
  check("demoted, the invitations they sent are withdrawn and nobody else's", (await pending()) === "kept", await pending());
  check("…so their other address can't join", (await acceptInvitation(second, ws.id)) === "not invited");
  await invite();
  await addMember(ws.id, goes.email, "VIEWER");
  check("demoted from the command line, the same", (await pending()) === "kept", await pending());
  await invite();
  check("removed, or gone by themselves, the same", (await removeMember(ws.id, goes.email)) === "removed" && (await pending()) === "kept", await pending());
  check("no longer an owner, an invitation in their name is refused", (await addMember(ws.id, at("late"), "MEMBER", goes.id)) === "not an owner" && (await pending()) === "kept", await pending());
  await invite();
  const deleted = await deleteUserAccount(goes.id);
  check("their account deleted, the same: nothing they sent is left standing unsigned", deleted.ok && (await pending()) === "kept", await pending());
  check("…so their other address can't join then either", (await acceptInvitation(second, ws.id)) === "not invited");
}

/** Making and deleting companies all day is not a way round the limit on how many one person has. */
async function companiesInADay() {
  console.log("\n— companies made in a day —");
  const maker = await person("maker");
  const make = (n: number) => createWorkspace({ name: "Day Test", slug: `${PREFIX}day-${n}`, ownerEmail: maker.email, ownerUserId: maker.id });
  const first = await make(0);
  check("making one is written down", (await systemDb.companyCreation.count({ where: { userId: maker.id } })) === 1);
  await deleteWorkspace(first.id);
  check("…and deleting it leaves that standing", (await systemDb.companyCreation.count({ where: { userId: maker.id } })) === 1);
  // The rest of the day's worth, as made and deleted an hour ago.
  const hourAgo = Date.now() - 3_600_000;
  await systemDb.companyCreation.createMany({
    data: Array.from({ length: COMPANIES_PER_CREATOR_PER_DAY - 1 }, (_, i) => ({ userId: maker.id, createdAt: new Date(hourAgo + i) })),
  });
  const refused = await make(1).then(() => null, (e: unknown) => e);
  check("one more than the day allows is refused in a sentence, with no company left", refused instanceof Refused && /24 hours/.test(refused.message) && (await systemDb.workspace.count({ where: { createdByUserId: maker.id } })) === 0, String(refused));
  check("…and the refusal isn't counted", (await systemDb.companyCreation.count({ where: { userId: maker.id } })) === COMPANIES_PER_CREATOR_PER_DAY);
  await systemDb.companyCreation.updateMany({ where: { userId: maker.id, createdAt: new Date(hourAgo) }, data: { createdAt: new Date(Date.now() - DAY_MS - 60_000) } });
  check("once one of them is more than a day old there is room again", (await make(2).then(() => true, () => false)) === true);
  check("…and what is older than a day is forgotten", (await systemDb.companyCreation.count({ where: { userId: maker.id } })) === COMPANIES_PER_CREATOR_PER_DAY);
  const invited = await createWorkspace({ name: "Day Test CLI", slug: `${PREFIX}day-cli`, ownerEmail: maker.email });
  check("a company made for someone from the command line isn't theirs to count", invited.owner === "invited" && (await systemDb.companyCreation.count({ where: { userId: maker.id } })) === COMPANIES_PER_CREATOR_PER_DAY);
}

async function main() {
  await assertLocalDatabase("verify:team");
  await cleanup();
  try {
    await invitations();
    await formerOwners();
    await clients();
    await companiesInADay();
  } finally {
    await cleanup();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => systemDb.$disconnect());
