# Sign-in

[Better Auth](https://www.better-auth.com), configured in `lib/auth/server.ts`, runs
inside the app: no auth vendor, nothing billed per user. People sign in with
**Google** or an **email and a password**; the Google button appears on `/login` only
when both of its `.env` keys are set, and the email form is always there. GitHub was a
third way in until 2026-12-21; an account that only ever used it sets a password through
*Forgot password?* (below). Its tables sit beside the ledger in `rebase_books` — `User`,
`Session` (one row per signed-in browser; the `rbk.session_token` cookie —
`__Secure-rbk.session_token` under https — holds its token), `AuthAccount` (a user's
Google identity, any GitHub one from before 2026-12-21, and their password, as provider `credential`, scrypt-hashed:
Better Auth's `account`, renamed because `Account` is the ledger) and `Verification`
(OAuth state, and create-account and set-password links — those by a hash of their token, so a dump holds none that works). They are global tables, reached through `systemDb`.

The rules, checked by `pnpm run verify:auth` (all but the rate limit and the 7-day
expiry, which need a production build and a week):

- **Anyone can create an account, with a verified email.** An email Google
  doesn't vouch for is refused outright (`databaseHooks.user.create.before`) rather
  than left to squat on the address. A new account belongs to no workspace and lands
  on `/welcome`, which is where they name their company — self-serve, no operator.
- **An email account is made only once its address answers.** *Create an account* on
  `/login` takes only an email, and mails a link (`lib/auth/signUp.ts`, through Resend;
  `lib/auth/email.ts`). The link opens `/login/create`, where they choose their name
  and a password (10 characters or more), and that makes the user — confirmed — and
  signs them in. That name is final, as a provider's is (no `/update-user`), and it
  is what founder matching reads for an owner ([Categorisation](bookkeeping.md#categorisation)). Until then there is no user, so nobody can sign up with an address
  that isn't theirs and wait for its owner: an unconfirmed account with a stranger's
  password, or one squatting on the address, can't exist. (Better Auth's own sign-up,
  which makes the user first, is switched off.) Opening the link spends nothing, so a
  mail scanner following links can't use it up; links last an hour and work once.
- **The form never says whether an address has an account.** Asking for a
  create-account link for a taken address answers the same, does the same work, and
  makes nothing; its owner is emailed instead ("You already have a Frac account", saying
  how it signs in). *Forgot password?* answers the same for any address.
- **Only a password can be reset.** *Forgot password?* mails a link only to an account
  that has a password; one that signs in with Google is told so, with no link. The one
  exception is an account whose only way in was GitHub, which Frac no longer offers:
  it is mailed a link to *set* a password (`maySetPassword` in `lib/auth/email.ts`),
  since it could never sign in again otherwise. For those accounts the inbox stands in
  for the provider, as it does for an email sign-up.
  An inbox isn't the provider account: a Workspace address handed to someone new would
  otherwise let them put a password on the old holder's user — what
  `account_reassigned` refuses for Google itself — and a suspended Workspace user who
  had set one would keep getting in. Setting a new password signs out every session and
  revokes the user's API and OAuth tokens (one minted with a stolen password is what a
  reset is for) — once before Better Auth saves it and again after, each pass one
  transaction, since the save itself is Better Auth's and outside ours. The user's other
  set-password links are spent with it. Changing it in place (`/change-password`) is
  switched off.
- **10 wrong passwords per address per 15 minutes**, then "too many tries" for that
  address whatever IP asks, on top of the per-IP limit below; a reset clears it.
- **No way to email, no email forms.** Without `RESEND_API_KEY` in production,
  `/login` offers only signing in with a password (`canSendEmail()`), not *Create an
  account* or *Forgot password?*, and the server warns at start.
- **One person, several ways in.** A Google sign-in with the same verified email as
  an existing password user attaches to that user. Better Auth links only when the provider
  says the email is verified *and* the existing user's is — which, by the rule above,
  every user's is. But the *same* provider vouching for that address under a
  different account id (a Google Workspace user deleted and re-created, finance@
  handed to someone new) is a new person behind an old address: refused, back to
  `/login?error=account_reassigned` (`databaseHooks.account.create` in
  `lib/auth/server.ts`), rather than linked into the old holder's companies.
- **Invitations, not memberships.** Adding anyone to a company — whether or not they
  have signed in before — stores an `Invitation`. They join when they press **Join**:
  on `/welcome` after their first sign-in, or from a banner inside the app if they
  already use Frac. Nobody is put into a company's books without a click of their
  own, and the message an owner sees is the same either way, so inviting an address
  doesn't reveal whether it has an account. (A pre-made `User` would be unverified,
  so their sign-in could never be linked to it.) The invitee sees who sent it, can
  **Decline** it, and it lapses after 30 days (`INVITATION_DAYS`) — inviting again
  renews it. With `RESEND_API_KEY` set the Team page emails them (`lib/invite.ts`); if it
  isn't, or the email is refused or held by a limit, the owner is told to pass it on. The
  mail goes from our domain to whatever address an owner typed, so it carries nothing they
  wrote: no company name and no inviter's name, only the inviter's verified address (without its +tag, and only a plain one) and a
  plain link to `/login`, which grants nothing. Limits: 3 a day to one inbox, 10 a day per
  inviter, 60 a day in all, counted apart from the sign-in links so inviting can't spend
  those. `pnpm run verify:team` holds it.
- **Offboarding is removing access, not closing a mailbox.** A provider's "verified"
  means the address was verified once. Google keeps vouching for it after the job is
  gone for a Google account on a non-Google domain. So when someone
  leaves, `pnpm workspace remove-member` (or `disable`, for everywhere) — see
  [Managing workspaces](workspaces.md#managing-workspaces). For an address on a Google Workspace
  domain, Google sign-in does still follow Workspace suspension. A password doesn't: an email account is
  someone's until they're removed or disabled, mailbox or no mailbox.
- **Disabled users** (`User.isDisabled`) can't start a session; disabling deletes the
  open ones, and `requireWorkspace()` / `requireSession()` re-read the flag on every
  request anyway.
- **Sessions last 7 days from sign-in**, then it's sign in again. They are rows:
  signing out deletes one, and it's over at once. (Not extended as they're used —
  sessions are read from Server Components, which can't refresh a cookie, so
  `disableSessionRefresh` keeps the row's expiry and the cookie's in step.) The
  middleware only checks that a session cookie is present; `requireSession()` /
  `requireWorkspace()` validate it in every page and server action.
- **3 sign-in attempts per 10 seconds per client IP** (Better Auth's default; production
  only). The IP comes from `X-Forwarded-For`, to which the ALB appends the
  connecting address; `advanced.ipAddress.trustedProxies` (the private ranges the
  ALB's nodes live in) has Better Auth read it from the right, so a client's own
  `X-Forwarded-For` doesn't move it into a shared bucket. A CDN put in front would
  need its ranges added there too. Asking for a create-account or set-password link:
  3 a minute per IP, and at most 5 emails an hour to one inbox, however many IPs ask —
  an inbox, so Gmail's dots and any `+tag` count as the same address — and 100 an hour
  in all (`mayEmail` in `lib/auth/email.ts`, in memory). Whoever keeps those full blocks
  the links for as long as they keep at it — the price of not letting an inbox be
  flooded, or the sending domain's reputation spent.
- Provider tokens are stored encrypted (`encryptOAuthTokens`). Nothing uses them.

## Setting up Google

| | Where | Callback URL |
|---|---|---|
| Google | Google Cloud console → *Google Auth Platform*: set up the consent screen (External; scopes `openid`, `email`, `profile`), then *Clients* → Create client → Web application | `<APP_BASE_URL>/api/auth/callback/google` — add `http://localhost:4500/api/auth/callback/google` for local |

While Google's consent screen is in *Testing*, only the test users listed on it can
sign in. Publish it (*Audience* → *Publish app*) to open sign-in to everyone; with only
those three scopes Google does not require a review.

The app's environment then carries, beside `BETTER_AUTH_SECRET` and `APP_BASE_URL`
([Deploying](deploying.md)):

| Key | |
|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | from the Google client |
| `RESEND_API_KEY` | Resend's send-only key for a sending domain verified in Resend (its DKIM, SPF, MX and CNAME records in that domain's DNS). Mails the create-account and set-password links, and team invitations; without it `/login` offers neither and the server warns at start. `EMAIL_FROM` overrides the sender, by default `Frac <signin@notify.usefrac.app>`, which only Frac's own key may send as |
| `OPENAI_APPS_CHALLENGE_TOKEN` | only while a ChatGPT plugin submission verifies the host ([ChatGPT plugin](chatgpt-plugin.md)); unset otherwise |
