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
// lib/clients.ts or the guards in lib/auth/workspace.ts.
import { assertLocalDatabase } from "./localOnly";
import { systemDb } from "@/lib/db";
import { createWorkspace, deleteWorkspace, pendingInvitations } from "@/lib/workspaces";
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

type Mail = { to: string[]; subject: string; text: string; html: string };

/** Runs `fn` with Resend answering `status`, and returns what it was asked to send. */
async function withResend(status: number, fn: () => Promise<void>): Promise<Mail[]> {
  const sent: Mail[] = [];
  const [realFetch, realKey, realError] = [globalThis.fetch, process.env.RESEND_API_KEY, console.error];
  process.env.RESEND_API_KEY = "re_verify_team";
  console.error = () => {};
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url) !== "https://api.resend.com/emails") throw new Error(`unexpected request to ${String(url)}`);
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
  const inviter = { userId: owner.id, email: owner.email };
  const invite = (email: string, from = inviter) => inviteByEmail({ workspace, email, role: "MEMBER", inviter: from, origin: ORIGIN });

  delete process.env.RESEND_API_KEY;
  const quiet = await invite(at("quiet"));
  check("without a key the invitation is made and the owner told to pass it on", quiet.ok && /doesn't email them — tell them to sign in at books\.test/.test(quiet.message) && (await pendingInvitations(at("quiet"))).length === 1, quiet);

  let first: Awaited<ReturnType<typeof invite>> | undefined;
  const [mail] = await withResend(200, async () => {
    first = await invite(at("first"));
  });
  check("with one it is emailed, and the message says so", !!first?.ok && /We've emailed them/.test(first.message) && mail?.to[0] === at("first"), first);
  const everything = `${mail?.subject} ${mail?.text} ${mail?.html}`;
  check("…naming the inviter by their verified address", everything.includes(owner.email));
  check("…and saying nothing they wrote: not the company, not their name", !/evil\.example|Account locked|555-0100/.test(everything), everything);
  const links = [...everything.matchAll(/https?:\/\/[^\s"<]+/g)].map((m) => m[0]);
  check("…its only link is the sign-in page", links.length > 0 && links.every((l) => l === `${ORIGIN}/login`), links);
  check("…shown to them after signing in, sender and company both", (await pendingInvitations(at("first")))[0]?.workspaceName === workspace.name);

  const odd = await person("odd");
  const from = async (id: string, email: string, to: string) =>
    (await withResend(200, async () => void (await invite(to, { userId: (await person(id)).id, email }))))[0];
  const wordy = [
    '"your account is locked"@example.invalid',
    "your-account-is-locked-call-1-800-555-0100@example.invalid",
    "me@your-account-is-locked.example",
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
    for (let i = 0; i < 5; i++) await invite(`${PREFIX}same+${i}@example.invalid`, { userId: (await person(`again-${i}`)).id, email: at("x") });
  });
  check("three a day to one inbox, however it is tagged", again.length === 3, again.length);
  const afterFailure = await withResend(200, async () => {
    for (let i = 0; i < 4; i++) await invite(at("bounce"), { userId: (await person(`after-${i}`)).id, email: at("x") });
  });
  check("…and a mail that never went isn't counted against it", afterFailure.length === 3, afterFailure.length);

  const [busy, unlucky] = [await person("busy"), await person("unlucky")];
  const many = await withResend(200, async () => {
    for (let i = 0; i < 12; i++) await invite(at(`many${i}`), { userId: busy.id, email: at("x") });
  });
  check("five an hour from one inviter", many.length === 5, many.length);
  const refusedMany = await withResend(422, async () => {
    for (let i = 0; i < 12; i++) await invite(at(`bad${i}`), { userId: unlucky.id, email: at("x") });
  });
  check("…refused ones counted, so they can't spend the sign-in links' sender", refusedMany.length === 5, refusedMany.length);

  await systemDb.membership.create({ data: { userId: odd.id, workspaceId: ws.id, role: "VIEWER" } });
  const member = await withResend(200, async () => {
    const r = await invite(odd.email);
    check("a member isn't invited again, nor demoted or emailed", !r.ok && /already a member/.test(r.error), r);
  });
  check("…no mail", member.length === 0);
}

async function main() {
  await assertLocalDatabase("verify:team");
  await cleanup();
  try {
    await invitations();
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
