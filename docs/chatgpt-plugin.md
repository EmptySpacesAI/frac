# ChatGPT plugin

ChatGPT reaches the books the same way — the endpoint, with OAuth — but a *plugin* is
how a stranger finds Frac there: a listing in the directory ChatGPT and Codex share,
made of this server plus a package OpenAI reviews
([developers.openai.com/plugins](https://developers.openai.com/plugins)). Three parts
are Frac's.

**What the server says to ChatGPT** — set on every tool by `lib/mcp/shared.ts` →
`registrar`; other clients ignore `_meta`:

- `annotations.title` (Claude's directory reads the title there, not the tool's own
  `title`) and all four hints as explicit booleans. OpenAI's review reads `readOnlyHint`,
  `destructiveHint` and `openWorldHint` as the tool's contract and holds a tool whose
  hints don't match what it does. `destructive` means *could overwrite, cancel or remove
  something already there*, which is why `reverse_journal_entry` carries it though it
  deletes nothing.
- `_meta.securitySchemes`: `oauth2` with scope `read` or `write`, per tool. OpenAI's
  reference puts this on the tool itself and reads the `_meta` key as its mirror; the
  SDK has no field for the former, so the mirror is what is sent. The server still
  checks every call itself.
- `_meta["openai/toolInvocation/invoking" | "invoked"]`: the status line beside the
  call — each tool's `status` pair, a required field of its definition, 64 characters
  at most (`verify:mcp` checks the length).
- `get_profile` (`lib/mcp/readTools.ts`), marked `_meta["openai/profile"]`: how ChatGPT
  labels a connection and recognises it again after a reconnect. Its `id` is the SHA-256
  of `userId:workspaceId` — stable, opaque, never a name or an email — and its
  derivation must not change; `name`, `email` and `nickname` (the company and the
  access) are display only. It is the one tool with an `outputSchema`: ChatGPT
  validates the answer as `structuredContent`.
- `/.well-known/openai-apps-challenge` (`app/api/openai-apps-challenge/route.ts`): the
  portal's proof that we run this host — the token it shows, served as plain text from
  `OPENAI_APPS_CHALLENGE_TOKEN` in the app's environment; a 404 while unset.

**The package** (`plugin/`), in the portable [Agent Plugins](https://agent-plugins.org)
format OpenAI reads:

| | |
|---|---|
| `plugin.json` | Identity; the directory listing (`extensions.com.openai.interface`: name, description, category *Finance*, the four URLs on usefrac.app, starter prompts, brand colour); the onboarding skill; the review material — five positive and three negative test cases, commerce *no*; publication in the US only |
| `mcp.json` | The one server, `https://my.usefrac.app/api/mcp`, OAuth by Dynamic Client Registration. A published plugin's server origin can never change; its path can |
| `skills/*/SKILL.md` | Workflows around the tools, loaded when a request matches a skill's description: `get-started` (onboarding), `categorize-what-is-left`, `month-end-close`, `reports-and-runway`. Written for *the model*, not a named assistant; they teach sequences and decision points, hold no rule the server doesn't enforce, and never steer tool choice away from other plugins (OpenAI rejects that) |

`pnpm run plugin:package` (`scripts/packagePlugin.ts`) checks all of it against the
portal's rules — field lengths, the category list, HTTPS URLs, the brand colour's
contrast, square icons of 48 px or more, exactly 5 + 3 test cases naming tools that
exist, skills whose front matter matches their folder and that name only real tools,
an `mcp.json` with no headers, client id or secret — then copies the icons from
`public/brand/` and writes `plugin/dist/frac-<version>.zip`. It scans nothing else for
secrets. Bump `version` in `plugin.json` for every upload: the portal keeps one package
version per submission. CI runs it on every push, so a tool renamed or removed can't
leave the skills naming nothing; the zip it makes there is thrown away.

**Submitting, and staying published** — at
[platform.openai.com/plugins](https://platform.openai.com/plugins). What it needs that
the ZIP can't carry:

1. The organisation verified (individual or business) under the name the listing shows,
   and *Apps Management Write* for whoever submits.
2. *Upload plugin* with the ZIP. Then under *MCPs* → *Connect*: set the domain token it
   shows as `OPENAI_APPS_CHALLENGE_TOKEN` and restart the app, let it read the challenge
   path, connect with a Frac sign-in (the account used to scan) — an owner's, and on
   Frac's consent page pick **Read & write**: the form starts on *Read only*, and a read-only connection lists only
   the read tools, so the scan and the reviewer would see half the plugin — and *Scan Tools*. The scan imports the tool
   list as a snapshot and flags what it doesn't like; an annotation it questions is
   changed on the server and rescanned, not argued in the form.
3. *Review details*: a reviewer's sign-in. OpenAI's reviewers need a username and
   password that works at once — no second factor, no e-mailed code, no magic link — on
   a demo company with sample data, made with *Create an account*.
   [docs/openai-review/statement-2026-07-to-10.csv](openai-review/statement-2026-07-to-10.csv)
   is such data — a fictional seed-stage SaaS company, $1M SAFE to ~$940k — to import
   onto 1070 Mercury Checking (*Accounts* → *Import statement*), with the founder's
   wires on 5210 and the SAFE on 3200, and a few transactions left uncategorized on
   purpose for the test cases. The test cases read *last month* and *this month*, so
   before a later review import the next month's statement (same vendors) and leave a
   couple of rows uncategorized.
4. A video walkthrough of the test cases at a URL the reviewers can open.
5. After approval, *Publish*. From then on OpenAI rescans the server daily: a changed
   tool goes live when it passes their checks, a new tool is held until it does, a
   removed tool disappears at the next scan — so **keep a published tool's name and
   input schema working until its replacement has passed**. A changed listing, skill or
   test case is a new ZIP and a new review.

To try it before any of that: chatgpt.com/plugins → *Add custom MCP server* → the
endpoint, *OAuth* → *Create as a plugin*; install it, and in a Work chat type `@` and
pick it. That is the same server and the same consent page, minus the directory.
