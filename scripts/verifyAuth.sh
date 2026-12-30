#!/usr/bin/env bash
# Verifies sign-in end to end: the real Better Auth handlers, the hooks in
# lib/auth/server.ts, the middleware and the database. Only Google's servers
# are stand-ins (scripts/mockOAuth.mjs), and Resend's, which
# writes each email to a file instead (scripts/mockResend.mjs).
#
#   pnpm run verify:auth
#
# Needs the local Postgres from docs/development.md → "Local dev". Creates a throwaway
# database beside yours, migrates it, starts `next dev` on it with the stand-ins
# loaded, signs in as a series of made-up people, then stops the server and
# drops the database. Local databases only; it refuses anything else. Wants
# psql, python3, curl, lsof, openssl and unzip on the host. CI runs it last in
# scripts/ciDbCheck.sh.
#
# Run it after touching lib/auth/, proxy.ts, or the User, Session,
# AuthAccount or Invitation models. `next dev` has no rate limiting; that was
# checked against the production image when sign-in landed (Better Auth's
# default: 3 sign-in attempts per 10s per client IP).
set -uo pipefail
cd "$(dirname "$0")/.."
# The two URLs from .env, read rather than sourced: a generated secret or a URL
# with `&` or `$` in it is not shell (A7-19). The environment wins, as in Prisma.
env_of() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^["'\'']//' -e 's/["'\'']$//'; }
DATABASE_URL=${DATABASE_URL:-$(env_of DATABASE_URL)}
APP_DATABASE_URL=${APP_DATABASE_URL:-$(env_of APP_DATABASE_URL)}

PORT=${VERIFY_AUTH_PORT:-3461}
B="http://localhost:$PORT"
TEST_DB=books_authtest

for url in "$DATABASE_URL" "$APP_DATABASE_URL"; do
  case "$url" in
    *@localhost:*|*@localhost/*|*@127.0.0.1:*|*@127.0.0.1/*) ;;
    *) echo "verify:auth only runs against a local database." >&2; exit 2 ;;
  esac
done
# An SSH tunnel to production is localhost too; ask the server (S79): not
# Aurora, and marked disposable (docs/development.md → "Local dev"), as no production is.
if [ "$(psql "$DATABASE_URL" -Atc "SELECT to_regproc('aurora_version') IS NULL AND coalesce(current_setting('frac.disposable', true), '') = 'on'")" != "t" ]; then
  echo "verify:auth only runs against a local database marked disposable (docs/development.md → \"Local dev\"); this one isn't, is Aurora, or didn't answer." >&2
  exit 2
fi
# The same server and roles as .env, pointed at the throwaway database.
retarget() { python3 -c 'import sys,urllib.parse as u; p=u.urlsplit(sys.argv[1]); print(u.urlunsplit(p._replace(path="/"+sys.argv[2], query="")))' "$1" "$TEST_DB"; }
role() { python3 -c 'import sys,urllib.parse as u; print(u.urlsplit(sys.argv[1]).username)' "$1"; }
OWNER_URL=$(retarget "$DATABASE_URL")
APP_URL=$(retarget "$APP_DATABASE_URL")
OWNER=$(role "$DATABASE_URL")
APP_ROLE=$(role "$APP_DATABASE_URL")
Q() { psql "$OWNER_URL" -Atc "$1"; }

TMP=$(mktemp -d)
# Its own build directory (next.config.ts → NEXT_DIST_DIR), so a developer's
# `pnpm dev` in this checkout keeps its .next. Inside .next, so git and Docker
# ignore it, and kept between runs, so the next one starts warm.
DIST=.next/verify-auth
# next dev adds that directory's types to tsconfig.json's include and points
# next-env.d.ts at them: both are put back as they were.
cp tsconfig.json "$TMP/tsconfig.json"
[ -f next-env.d.ts ] && cp next-env.d.ts "$TMP/next-env.d.ts"
# Stops a process and everything it started, children first.
stop_family() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do stop_family "$child"; done
  kill "$1" 2>/dev/null
}
SERVER=""
cleanup() {
  # next dev forks its server: the whole family this run started, and nothing
  # else. Whatever else listens on the port is someone else's process.
  [ -n "$SERVER" ] && stop_family "$SERVER"
  psql "$DATABASE_URL" -qc "DROP DATABASE IF EXISTS $TEST_DB WITH (FORCE)" >/dev/null 2>&1
  cmp -s "$TMP/tsconfig.json" tsconfig.json || cp "$TMP/tsconfig.json" tsconfig.json
  if [ -f "$TMP/next-env.d.ts" ]; then cmp -s "$TMP/next-env.d.ts" next-env.d.ts || cp "$TMP/next-env.d.ts" next-env.d.ts
  else rm -f next-env.d.ts; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "Setting up ${TEST_DB}…"
psql "$DATABASE_URL" -q -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS $TEST_DB WITH (FORCE)" -c "CREATE DATABASE $TEST_DB" || exit 1
psql "$OWNER_URL" -q -v ON_ERROR_STOP=1 \
  -c "GRANT USAGE ON SCHEMA public TO $APP_ROLE" \
  -c "ALTER DEFAULT PRIVILEGES FOR ROLE $OWNER IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO $APP_ROLE" || exit 1
DATABASE_URL=$OWNER_URL APP_DATABASE_URL=$APP_URL pnpm -s exec prisma migrate deploy >/dev/null || exit 1
# A workspace with one member who signed in before (as the SAML-era users had).
psql "$OWNER_URL" -q -v ON_ERROR_STOP=1 <<'SQL' || exit 1
INSERT INTO "Workspace" (id, name, slug, "updatedAt") VALUES ('ws_acme', 'Acme Test', 'acme', now());
INSERT INTO "User" (id, email, name, "emailVerified", "lastLoginAt", "updatedAt")
  VALUES ('u_existing', 'existing@acme.test', 'Ex Isting', true, now() - interval '30 days', now());
INSERT INTO "Membership" (id, "userId", "workspaceId", role) VALUES ('m_existing', 'u_existing', 'ws_acme', 'OWNER');
SQL
TZ=UTC DATABASE_URL=$OWNER_URL APP_DATABASE_URL=$APP_URL pnpm -s exec tsx prisma/seed.ts >/dev/null || exit 1

# Something already on the port would answer the checks below in this
# server's place, and isn't this run's to stop.
if [ -n "$(lsof -ti "tcp:$PORT" -sTCP:LISTEN 2>/dev/null)" ]; then
  echo "Port $PORT is in use. Stop what listens there, or set VERIFY_AUTH_PORT to a free one." >&2
  exit 1
fi
echo "Starting next dev on :${PORT}…"
OUTBOX="$TMP/outbox.jsonl"; : > "$OUTBOX"
DATABASE_URL=$OWNER_URL APP_DATABASE_URL=$APP_URL APP_BASE_URL=$B DEV_AUTH_BYPASS=0 \
  BETTER_AUTH_SECRET="verify-auth-$(openssl rand -hex 24)" \
  GOOGLE_CLIENT_ID=verify-auth.apps.googleusercontent.com GOOGLE_CLIENT_SECRET=verify-auth \
  ANTHROPIC_API_KEY=verify-auth ANTHROPIC_API_BASE=http://127.0.0.1:9 \
  RESEND_API_KEY=re_verify_auth VERIFY_AUTH_OUTBOX="$OUTBOX" \
  NODE_OPTIONS="--import $PWD/scripts/mockServices.mjs" NEXT_DIST_DIR="$DIST" \
  UPLOADS_BUCKET_NAME=zz-none UPLOADS_BUCKET_REGION=us-east-1 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  pnpm exec next dev -p "$PORT" > "$TMP/server.log" 2>&1 &
SERVER=$!
# A cold start (a fresh checkout, CI) compiles the middleware and /login on the
# first request, which takes minutes on a small runner; a server that has
# exited is given up on at once.
deadline=$((SECONDS + ${VERIFY_AUTH_START_WAIT:-300}))
until [ "$(curl -s -o /dev/null --max-time 60 -w '%{http_code}' "$B/login")" = 200 ]; do
  if [ "$SECONDS" -ge "$deadline" ] || ! kill -0 "$SERVER" 2>/dev/null; then
    echo "server did not start:"; tail -30 "$TMP/server.log"; exit 1
  fi
  sleep 1
done

pass=0; fail=0
check() {
  if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "  ok   $1"
  else fail=$((fail+1)); echo "  FAIL $1 — got [$2] want [$3]"; fi
}
# The identity a stand-in provider reports: ident <sub> <email> <verified> <name>
ident() { printf '{"sub":"%s","email":"%s","verified":%s,"name":"%s"}' "$1" "$2" "$3" "$4" | base64 | tr '+/' '-_' | tr -d '=\n'; }
# signin <provider> <cookie jar> <identity> [callbackURL] — the whole browser round
# trip, from a client IP of its own. Prints where the callback redirected to.
signin() {
  local provider=$1 jar="$TMP/$2" code=$3 cb=${4:-/} resp url state
  resp=$(curl -s -c "$jar" -b "$jar" -H "x-forwarded-for: 10.9.$((RANDOM%250)).$((RANDOM%250))" \
    -H "content-type: application/json" -H "origin: $B" -X POST "$B/api/auth/sign-in/social" \
    -d "{\"provider\":\"$provider\",\"callbackURL\":\"$cb\",\"errorCallbackURL\":\"/login\"}")
  url=$(printf '%s' "$resp" | python3 -c 'import sys,json; print(json.load(sys.stdin).get("url",""))' 2>/dev/null)
  [ -z "$url" ] && { echo "no redirect: $resp"; return; }
  state=$(python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query).get("state",[""])[0])' "$url")
  curl -s -o /dev/null -w '%{redirect_url}' -c "$jar" -b "$jar" "$B/api/auth/callback/$provider?code=$code&state=$state"
}
page() { curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b "$TMP/$1" "$B${2:-/}"; }
# Where an app page sends you. The app's shell streams a loading screen before
# it knows who you are (sweep S17), so requireWorkspace's redirect arrives as a
# 200 carrying Next's redirect (meta refresh + NEXT_REDIRECT) rather than a 307;
# the middleware's own redirects are still 307s. Prints "-> <path>" either way.
goes() {
  local h="$TMP/goes.h" body status loc
  body=$(curl -s -D "$h" "$@")
  status=$(head -1 "$h" | awk '{print $2}')
  if [ "$status" = "307" ] || [ "$status" = "303" ] || [ "$status" = "302" ]; then
    loc=$(grep -i '^location:' "$h" | tr -d '\r' | awk '{print $2}')
    echo "-> ${loc#$B}"
  else
    # The stream may break the path across two script chunks: joined first.
    echo "-> $(printf '%s' "$body" | sed 's/"\])<\/script><script>self\.__next_f\.push(\[1,"//g' | grep -o 'NEXT_REDIRECT;replace;[^;]*' | head -1 | sed 's/NEXT_REDIRECT;replace;//')"
  fi
}
# accept <cookie jar> <workspaceId> — the Join button: a form POST from the app's own origin.
accept() { curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b "$TMP/$1" -c "$TMP/$1" -H "origin: $B" -X POST -d "workspaceId=$2" "$B/api/invitations/accept"; }
workspace_cmd() { APP_DATABASE_URL=$APP_URL pnpm -s workspace "$@" 2>&1; }
# api <cookie jar> <path> <json> — a POST to /api/auth<path> from the app's own
# page, from a client IP of its own. Prints "<status> <Better Auth's error code, or ok>".
api() {
  local out
  out=$(curl -s -w '\n%{http_code}' -c "$TMP/$1" -b "$TMP/$1" -H "x-forwarded-for: 10.7.$((RANDOM%250)).$((RANDOM%250))" \
    -H 'content-type: application/json' -H "origin: $B" -X POST "$B/api/auth$2" -d "$3")
  printf '%s %s' "$(printf '%s' "$out" | tail -1)" "$(printf '%s' "$out" | sed '$d' | python3 -c 'import sys,json
try: d=json.load(sys.stdin)
except Exception: d={}
print((d.get("code") if isinstance(d,dict) else None) or "ok")')"
}
# mail <address> <n> <subject|text|link> — from the nth email sent to it. Sends
# don't hold up the response (lib/auth/email.ts), so it waits a moment for one.
mail() {
  local got=""
  for _ in $(seq 1 30); do
    got=$(python3 - "$OUTBOX" "$@" <<'PY'
import sys,json,re
box,to,n,field=sys.argv[1],sys.argv[2],int(sys.argv[3]),sys.argv[4]
mails=[m for m in map(json.loads,open(box)) if m["to"]==to]
if len(mails)>=n:
  m=mails[n-1]
  print(re.search(r"https?://\S+",m["text"]).group(0) if field=="link" else m[field])
PY
)
    [ -n "$got" ] && break
    sleep 0.2
  done
  printf '%s' "$got"
}
mails() { python3 -c 'import sys,json; print(sum(1 for m in map(json.loads,open(sys.argv[1])) if m["to"]==sys.argv[2]))' "$OUTBOX" "$1"; }

echo "1. Someone who signed in before switching providers: first Google sign-in links to their user"
check "callback lands on /" "$(signin google existing "$(ident g-1 existing@acme.test true 'Ex Isting')")" "$B/"
check "their workspace renders" "$(curl -s -b "$TMP/existing" "$B/" | grep -o 'Acme Test' | head -1)" "Acme Test"
check "Google identity linked to the existing user" "$(Q "SELECT \"userId\" FROM \"AuthAccount\" WHERE \"providerId\"='google' AND \"accountId\"='g-1'")" "u_existing"
check "no second user" "$(Q "SELECT count(*) FROM \"User\" WHERE email='existing@acme.test'")" "1"
check "provider tokens not stored in plain text" "$(Q "SELECT \"accessToken\" LIKE 'ya29.%' FROM \"AuthAccount\" WHERE \"accountId\"='g-1'")" "f"
check "lastLoginAt updated" "$(Q "SELECT \"lastLoginAt\" > now() - interval '1 minute' FROM \"User\" WHERE id='u_existing'")" "t"
signin google existing2 "$(ident g-1 existing@acme.test true 'Ex Isting')" >/dev/null
check "signing in again reuses the link" "$(Q "SELECT count(*) FROM \"AuthAccount\" WHERE \"userId\"='u_existing'")" "1"

echo "2. Someone new: account created, no workspace until they accept an invitation"
check "callback lands on /" "$(signin google newbie "$(ident g-2 newbie@else.test true 'New Bie')")" "$B/"
check "sent to /welcome" "$(goes -b "$TMP/newbie" "$B/")" "-> /welcome"
check "/welcome renders" "$(page newbie /welcome)" "200 "
check "…with a way to delete the account, company or not (R-M3)" "$(curl -s -b "$TMP/newbie" "$B/welcome" | grep -o 'Delete account' | head -1)" "Delete account"
check "user created, verified" "$(Q "SELECT \"emailVerified\"::text || '|' || name FROM \"User\" WHERE email='newbie@else.test'")" "true|New Bie"
check "add-member: invited, not joined (M32)" "$(workspace_cmd add-member acme newbie@else.test | cut -d' ' -f1-6)" "newbie@else.test is invited as MEMBER of"
check "still no membership" "$(Q "SELECT count(*) FROM \"Membership\" m JOIN \"User\" u ON u.id=m.\"userId\" WHERE u.email='newbie@else.test'")" "0"
check "/welcome shows the invitation" "$(curl -s -b "$TMP/newbie" "$B/welcome" | grep -o 'Acme Test' | head -1)" "Acme Test"
check "someone else's session can't accept it" "$(accept existing ws_acme)" "303 $B/welcome?invitation=gone"
check "Join accepts it" "$(accept newbie ws_acme)" "303 $B/"
check "…and the company's Activity says so (R-M43)" "$(Q "SELECT who || ' · ' || action FROM \"ActivityEvent\" WHERE \"workspaceId\"='ws_acme' AND action='Joined the company'")" "New Bie · Joined the company"
check "now gets in" "$(page newbie /)" "200 "
check "accepting twice is harmless" "$(accept newbie ws_acme)" "303 $B/welcome?invitation=gone"

echo "3. Invited before ever signing in: they join when they accept"
check "add-member: invited" "$(workspace_cmd add-member acme Invited@Else.test | cut -d' ' -f1-6)" "Invited@Else.test is invited as MEMBER of"
check "no placeholder user" "$(Q "SELECT count(*) FROM \"User\" WHERE email='invited@else.test'")" "0"
check "callback lands on /" "$(signin google invited "$(ident g-3003 invited@else.test true 'Invi Ted')")" "$B/"
check "sent to /welcome, not straight in" "$(goes -b "$TMP/invited" "$B/")" "-> /welcome"
check "Join" "$(accept invited ws_acme)" "303 $B/"
check "membership with the invited role" "$(Q "SELECT m.role FROM \"Membership\" m JOIN \"User\" u ON u.id=m.\"userId\" WHERE u.email='invited@else.test'")" "MEMBER"
check "invitation used up" "$(Q "SELECT count(*) FROM \"Invitation\"")" "0"
check "a member's role can be changed" "$(workspace_cmd add-member acme invited@else.test --owner)" "invited@else.test is now OWNER of acme."
check "…and back" "$(workspace_cmd add-member acme invited@else.test)" "invited@else.test is now MEMBER of acme."
check "view-only (S88)" "$(workspace_cmd add-member acme invited@else.test --viewer)" "invited@else.test is now VIEWER of acme."
check "…can read the books" "$(page invited /reports/pnl)" "200 "
check "…but not attach a file" "$(curl -s -b "$TMP/invited" -H "origin: $B" -X POST -F transactionId=x -F "file=@/dev/null;filename=a.pdf" "$B/api/documents" | grep -c 'not change them')" "1"
check "…nor keep a receipt" "$(curl -s -b "$TMP/invited" -H "origin: $B" -X POST -F workspaceId=ws_acme -F "file=@/dev/null;filename=a.pdf" "$B/api/receipts" | grep -c 'not change them')" "1"
# The AI routes (lib/ai/). The key is made up and the address leads nowhere, so
# an answer is "couldn't reach": what is checked is who gets that far.
ask() { curl -s -w ' %{http_code}' -H 'content-type: application/json' -X POST -d '{"ws":"'"${3:-ws_acme}"'","messages":[{"role":"user","text":"Cash?"}]}' -b "$TMP/$1" -H "origin: ${4:-$B}" "$B/api/$2"; }
check "the chat is off until an owner turns it on" "$(ask invited chat | grep -c 'An owner can turn it on.* 403$')" "1"
check "…and isn't in the sidebar" "$(curl -s -b "$TMP/invited" "$B/" | grep -c 'href="/ask"')" "0"
Q "INSERT INTO \"WorkspaceSettings\" (\"workspaceId\", \"aiEnabled\", \"updatedAt\") VALUES ('ws_acme', true, now()) ON CONFLICT (\"workspaceId\") DO UPDATE SET \"aiEnabled\" = true" >/dev/null
check "on, a viewer may ask" "$(ask invited chat | tr '\n' ' ' | grep -c "reach Claude.* 200$")" "1"
check "…but not ask for suggestions, which are for who can accept them" "$(ask invited suggestions | grep -c 'not change them.* 409$')" "1"
check "no question without a session" "$(ask nobody chat | tail -c 3) $(ask nobody suggestions | tail -c 3)" "401 401"
check "…nor from another site" "$(ask invited chat ws_acme https://evil.example | tail -c 3) $(ask invited suggestions ws_acme https://evil.example | tail -c 3)" "403 403"
check "…nor about a company that isn't the one on the page" "$(ask invited chat ws_other | tail -c 3)" "409"
workspace_cmd add-member acme invited@else.test >/dev/null
check "the last owner can't be demoted (M30)" "$(workspace_cmd add-member acme existing@acme.test)" "existing@acme.test is the only owner of acme; make someone else an owner first."
check "…and still owns it" "$(Q "SELECT role FROM \"Membership\" WHERE id='m_existing'")" "OWNER"

echo "4. Unverified emails"
check "new unverified email refused" "$(signin google squat "$(ident g-4004 squat@else.test false 'Squat Ter')" | cut -d'&' -f1)" "$B/login?error=email_not_verified"
check "no user made for it" "$(Q "SELECT count(*) FROM \"User\" WHERE email='squat@else.test'")" "0"
check "unverified email of an existing user not linked" "$(signin google mallory "$(ident g-5005 existing@acme.test false 'Mallory')" | cut -d'&' -f1)" "$B/login?error=account_not_linked"
check "no second identity on that user" "$(Q "SELECT count(*) FROM \"AuthAccount\" WHERE \"userId\"='u_existing'")" "1"
check "GitHub sign-in is gone" "$(curl -s -o /dev/null -w '%{http_code}' -H 'x-forwarded-for: 10.8.0.9' -H 'content-type: application/json' -H "origin: $B" -X POST "$B/api/auth/sign-in/social" -d '{"provider":"github","callbackURL":"/"}')" "404"
check "the same address at the same provider under a new account isn't linked (S62)" "$(signin google reassigned "$(ident g-NEW existing@acme.test true 'New Holder')" | cut -d'&' -f1)" "$B/login?error=account_reassigned"
check "…and gets nothing of the old holder's" "$(Q "SELECT count(*) FROM \"AuthAccount\" WHERE \"accountId\"='g-NEW'")" "0"

echo "5. Offboarding"
check "remove-member" "$(workspace_cmd remove-member acme newbie@else.test)" "newbie@else.test is no longer a member of acme."
check "open session loses the workspace at once" "$(goes -b "$TMP/newbie" "$B/")" "-> /welcome"
Q "INSERT INTO \"Invitation\" (id, email, \"workspaceId\", role) VALUES ('inv_late', 'newbie@else.test', 'ws_acme', 'MEMBER')" >/dev/null
check "an invitation written later waits on /welcome" "$(page newbie /welcome)" "200 "
check "…until they join" "$(accept newbie ws_acme)" "303 $B/"
check "…and is a membership now" "$(page newbie /)" "200 "
check "disable" "$(workspace_cmd disable newbie@else.test)" "newbie@else.test is disabled and signed out everywhere."
check "their sessions are gone" "$(Q "SELECT count(*) FROM \"Session\" s JOIN \"User\" u ON u.id=s.\"userId\" WHERE u.email='newbie@else.test'")" "0"
check "signed out" "$(goes -b "$TMP/newbie" "$B/")" "-> /login"
check "can't sign in while disabled" "$(signin google newbie2 "$(ident g-2 newbie@else.test true 'New Bie')")" "$B/login?error=unable_to_create_session"
check "enable" "$(workspace_cmd enable newbie@else.test)" "newbie@else.test can sign in again."
check "can sign in again" "$(signin google newbie3 "$(ident g-2 newbie@else.test true 'New Bie')")" "$B/"
check "withdrawing an invitation" "$(workspace_cmd add-member acme later@else.test >/dev/null; workspace_cmd remove-member acme later@else.test)" "later@else.test's invitation to acme is withdrawn."
# decline <cookie jar> <workspaceId> [origin] — the Decline button beside Join (S61).
decline() { curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b "$TMP/$1" -H "origin: ${3:-$B}" -X POST -d "workspaceId=$2" "$B/api/invitations/decline"; }
signin google nope "$(ident g-9 nope@else.test true 'No Thanks')" >/dev/null
workspace_cmd add-member acme nope@else.test >/dev/null
check "an invitation from the CLI names no sender" "$(curl -s -b "$TMP/nope" "$B/welcome" | grep -o 'invited to' | head -1)" "invited to"
check "another site can't decline for you" "$(decline nope ws_acme https://evil.example)" "403 "
check "Decline" "$(decline nope ws_acme)" "303 $B/welcome?invitation=declined"
check "…the invitation is gone" "$(Q "SELECT count(*) FROM \"Invitation\" WHERE email='nope@else.test'")" "0"
workspace_cmd add-member acme nope@else.test >/dev/null
Q "UPDATE \"Invitation\" SET \"createdAt\" = now() - interval '31 days' WHERE email='nope@else.test'" >/dev/null
# By the company's name: next dev's payload carries component source, Join form and all.
check "a lapsed invitation isn't offered" "$(curl -s -b "$TMP/nope" "$B/welcome" | grep -c 'Acme Test')" "0"
check "…and can't be accepted" "$(accept nope ws_acme)" "303 $B/welcome?invitation=gone"
check "…but stays for the owner to see" "$(Q "SELECT count(*) FROM \"Invitation\" WHERE email='nope@else.test'")" "1"
workspace_cmd add-member acme nope@else.test >/dev/null
check "inviting again renews it" "$(Q "SELECT \"createdAt\" > now() - interval '1 minute' FROM \"Invitation\" WHERE email='nope@else.test'")" "t"
check "…and it can be accepted" "$(accept nope ws_acme)" "303 $B/"

echo "5b. The year-end package (S26)"
curl -s -b "$TMP/existing" -o "$TMP/ye.zip" "$B/api/export/year-end?year=2025&ws=ws_acme"
check "one ZIP with the statements in it" "$(unzip -t "$TMP/ye.zip" >/dev/null 2>&1 && unzip -l "$TMP/ye.zip" | grep -c '\.csv$')" "9"
check "another tab's company is refused" "$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/existing" "$B/api/export/year-end?year=2025&ws=ws_other")" "409"
curl -s -b "$TMP/existing" -o "$TMP/all.zip" "$B/api/export/year-end?year=all&ws=ws_acme"
check "the statements come as a PDF" "$(curl -s -b "$TMP/existing" "$B/api/export/statements?statement=package&ws=ws_acme" | head -c 5)" "%PDF-"
# The 1099 file has whole taxpayer numbers: an owner's alone. The owner here has no details filled in yet.
nec() { curl -s -w ' %{http_code}' -b "$TMP/existing" "$B/api/export/1099-nec?year=2025&ws=$1"; }
existing_is() { Q "UPDATE \"Membership\" SET role='$1' WHERE id='m_existing'" >/dev/null; }
check "an owner gets as far as what is missing" "$(nec ws_acme)" "Fill in your company's details first: legal name, taxpayer number, address. 400"
existing_is MEMBER; check "a member can't download the 1099 file" "$(nec ws_acme | tail -c 3)" "403"
existing_is VIEWER; check "…nor a viewer" "$(nec ws_acme | tail -c 3)" "403"
existing_is OWNER; check "…nor an owner, from another company's page" "$(nec ws_other | tail -c 3)" "409"
check "everything since the books began, too (S64)" "$(unzip -t "$TMP/all.zip" >/dev/null 2>&1 && unzip -l "$TMP/all.zip" | grep -c '\.csv$')" "8"

echo "5c. Creating an account with an email: the address first"
check "asking for a link" "$(api x /sign-up/start '{"email":" PW@Else.test ","next":"/reports/pnl"}')" "200 ok"
check "…makes no user yet" "$(Q "SELECT count(*) FROM \"User\" WHERE email='pw@else.test'")" "0"
check "…emails a link" "$(mail pw@else.test 1 subject)" "Create your Frac account"
create_url=$(mail pw@else.test 1 link); ctoken=$(python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)["token"][0])' "$create_url")
check "…to /login/create, keeping where they were going" "$(python3 -c 'import sys,urllib.parse as u; p=u.urlsplit(sys.argv[1]); print(p.path, u.parse_qs(p.query)["next"][0])' "$create_url")" "/login/create /reports/pnl"
check "the page names the address" "$(curl -s "$create_url" | grep -o 'pw@else.test' | head -1)" "pw@else.test"
check "…and opening it twice spends nothing (a mail scanner)" "$(curl -s "$create_url" | grep -o 'Choose your name' | head -1)" "Choose your name"
check "no name refused, link unspent" "$(api x /sign-up/finish "{\"token\":\"$ctoken\",\"name\":\"  \",\"password\":\"correct-horse-1\"}")" "400 NAME_REQUIRED"
check "a short password refused" "$(api x /sign-up/finish "{\"token\":\"$ctoken\",\"name\":\"Pass Word\",\"password\":\"short\"}")" "400 PASSWORD_TOO_SHORT"
check "a forged link refused" "$(api x /sign-up/finish '{"token":"forged","name":"Pass Word","password":"correct-horse-1"}')" "400 INVALID_TOKEN"
kept=$(Q "SELECT identifier FROM \"Verification\" WHERE value='pw@else.test' AND identifier LIKE 'hashed:sign-up:%'")
check "the link's row, read from the table, is no link (R-L7)" "${kept:+row} $(api x /sign-up/finish "{\"token\":\"${kept#hashed:sign-up:}\",\"name\":\"Pass Word\",\"password\":\"correct-horse-1\"}")" "row 400 INVALID_TOKEN"
check "name and password: in" "$(api pw /sign-up/finish "{\"token\":\"$ctoken\",\"name\":\"  Pass \\u202e  Word \",\"password\":\"correct-horse-1\"}")" "200 ok"
check "…a confirmed user, the name tidied" "$(Q "SELECT \"emailVerified\"::text || '|' || name || '|' || coalesce(image,'none') FROM \"User\" WHERE email='pw@else.test'")" "true|Pass Word|none"
check "…the password hashed" "$(Q "SELECT \"providerId\" || '|' || (password LIKE '%correct-horse%')::text FROM \"AuthAccount\" a JOIN \"User\" u ON u.id=a.\"userId\" WHERE u.email='pw@else.test'")" "credential|false"
check "…and signed in, to /welcome" "$(goes -b "$TMP/pw" "$B/")" "-> /welcome"
check "the link works once" "$(api x /sign-up/finish "{\"token\":\"$ctoken\",\"name\":\"Again\",\"password\":\"correct-horse-1\"}")" "400 INVALID_TOKEN"
check "…and its page says so" "$(curl -s "$create_url" | grep -o 'expired or was already used' | head -1)" "expired or was already used"
check "the password signs in" "$(api pw2 /sign-in/email '{"email":"pw@else.test","password":"correct-horse-1"}')" "200 ok"
check "a wrong one doesn't" "$(api x /sign-in/email '{"email":"pw@else.test","password":"wrong-horse-1"}')" "401 INVALID_EMAIL_OR_PASSWORD"
check "Better Auth's own sign-up is off" "$(api x /sign-up/email '{"name":"N","email":"direct@else.test","password":"correct-horse-1"}')" "400 EMAIL_PASSWORD_SIGN_UP_DISABLED"
check "not an address" "$(api x /sign-up/start '{"email":"nope"}')" "400 INVALID_EMAIL"
check "an off-site next is dropped" "$(api x /sign-up/start '{"email":"elsewhere@else.test","next":"https://evil.example/x"}' >/dev/null; mail elsewhere@else.test 1 link | grep -c evil)" "0"
for i in 1 2 3 4 5 6; do dot=$([ $((i % 2)) -eq 0 ] && echo . || true); api x /sign-up/start "{\"email\":\"fl${dot}ood+$i@gmail.com\"}" >/dev/null; done
check "five links an hour to one Gmail inbox, however its address is dotted or tagged (R-M4)" "$(sleep 1; python3 -c 'import sys,json,re; print(sum(1 for m in map(json.loads,open(sys.argv[1])) if re.fullmatch(r"fl\.?ood\+\d@gmail\.com", m["to"])))' "$OUTBOX")" "5"

echo "5d. Asking for one with an address that has an account"
check "answered the same" "$(api x /sign-up/start '{"email":"pw@else.test","next":"/oauth/authorize?client_id=theirs"}')" "200 ok"
check "…the owner is told" "$(mail pw@else.test 2 subject)" "You already have a Frac account"
check "…pointing at Forgot password, not a set-password link, nor the asker's next (R-M5)" "$(mail pw@else.test 2 link | sed "s#^$B##")" "/login?mode=forgot"
check "…and their password is untouched" "$(api pw3 /sign-in/email '{"email":"pw@else.test","password":"correct-horse-1"}')" "200 ok"
check "a Google user's address" "$(api x /sign-up/start '{"email":"existing@acme.test"}') $(mail existing@acme.test 1 text | grep -o 'Sign in with [A-Za-z]*' | head -1)" "200 ok Sign in with Google"
check "…does the same work as a new one (a link row, never usable)" "$(Q "SELECT count(*) FROM \"Verification\" WHERE identifier LIKE 'hashed:sign-up:%' AND value='existing@acme.test'")" "1"
check "…gets no password from it" "$(Q "SELECT count(*) FROM \"AuthAccount\" WHERE \"userId\"='u_existing' AND \"providerId\"='credential'")" "0"
check "someone asking for an address that isn't theirs makes nothing" "$(api mallory /sign-up/start '{"email":"victim@else.test"}') $(Q "SELECT count(*) FROM \"User\" WHERE email='victim@else.test'")" "200 ok 0"
check "…so its owner's Google sign-in just works" "$(signin google victim "$(ident g-vic victim@else.test true 'Vic Tim')")" "$B/"
check "a provider's name is tidied like a typed one (R-L8)" "$(signin google bidi "$(ident g-bidi bidi@else.test true 'Bi\u202edi  \u200bName')" >/dev/null; Q "SELECT name FROM \"User\" WHERE email='bidi@else.test'")" "Bidi Name"
csrf=$(curl -s -o /dev/null -w '%{http_code}' -H 'sec-fetch-site: cross-site' -H 'sec-fetch-mode: navigate' -H 'content-type: application/json' \
  -X POST "$B/api/auth/sign-up/start" -d '{"email":"csrf@else.test"}')
check "another site's page can't post a sign-up (R-L12)" "$csrf $(Q "SELECT count(*) FROM \"Verification\" WHERE value='csrf@else.test'")" "403 0"

echo "5e. Wrong passwords, and forgot password"
for _ in $(seq 1 10); do api x /sign-in/email '{"email":"pw@else.test","password":"wrong-horse-9"}' >/dev/null; done
check "10 wrong passwords: the address is held, whatever IP asks" "$(api x /sign-in/email '{"email":"PW@else.test","password":"correct-horse-1"}')" "429 TOO_MANY_ATTEMPTS"
check "…other addresses aren't" "$(api x /sign-in/email '{"email":"victim@else.test","password":"wrong-horse-9"}')" "401 INVALID_EMAIL_OR_PASSWORD"
# Waited on by pid: a bare `wait` also waits for the dev server, forever.
burst=()
for i in $(seq 1 20); do api "burst$i" /sign-in/email '{"email":"burst@else.test","password":"wrong-horse-9"}' > "$TMP/burst.$i" & burst+=($!); done
wait "${burst[@]}"
# One status per file, and api prints no newline: counted by file, not by line.
check "20 guesses sent at once: only 10 are tried (R-H2)" "$(grep -l '^401' "$TMP"/burst.* | wc -l | tr -d ' ') $(grep -l '^429' "$TMP"/burst.* | wc -l | tr -d ' ')" "10 10"
long=$(python3 -c 'print("a"*300 + "@else.test")')
check "an address longer than any address is refused before it's counted (R-C1)" "$(api x /sign-in/email "{\"email\":\"$long\",\"password\":\"x\"}")" "400 INVALID_EMAIL"
check "…at sign-up too" "$(api x /sign-up/start "{\"email\":\"$long\"}") $(Q "SELECT count(*) FROM \"Verification\" WHERE length(value) > 254")" "400 INVALID_EMAIL 0"
python3 -c 'import json; print(json.dumps({"email":"big@else.test","password":"x"*100000}))' > "$TMP/big.json"
check "…and a body over 64 KB isn't read at all" "$(api x /sign-in/email "@$TMP/big.json")" "413 BODY_TOO_LARGE"
check "changing a password in place is off" "$(api pw /change-password '{"currentPassword":"correct-horse-1","newPassword":"other-horse-7"}' | cut -d' ' -f1)" "404"
check "nor can a session fetch or refresh its provider tokens (R-L10)" "$(api victim /get-access-token '{"providerId":"google"}' | cut -d' ' -f1) $(api victim /refresh-token '{"providerId":"google"}' | cut -d' ' -f1) $(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/victim" "$B/api/auth/account-info")" "404 404 404"
Q "INSERT INTO \"ApiToken\" (id, \"userId\", \"workspaceId\", name, \"tokenHash\", \"lastFour\") SELECT 'tok_pw', id, 'ws_acme', 'test', 'hash-pw', 'abcd' FROM \"User\" WHERE email='pw@else.test'" >/dev/null
check "asked for" "$(api x /request-password-reset '{"email":"pw@else.test","redirectTo":"/login/reset?next=%2Freports"}')" "200 ok"
check "…a link is emailed" "$(mail pw@else.test 3 subject)" "Reset your Frac password"
reset_url=$(curl -s -o /dev/null -w '%{redirect_url}' "$(mail pw@else.test 3 link)")
token=$(python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)["token"][0])' "$reset_url")
check "the link lands on /login/reset with its token, and no next whoever asked (R-M5)" "$(python3 -c 'import sys,urllib.parse as u; p=u.urlsplit(sys.argv[1]); print(p.path, u.parse_qs(p.query).get("next",["none"])[0])' "$reset_url")" "/login/reset none"
check "…which offers a new password" "$(curl -s "$reset_url" | grep -o 'New password' | head -1)" "New password"
check "asked for again: a second link" "$(api x /request-password-reset '{"email":"pw@else.test","redirectTo":"/login/reset"}') $(mail pw@else.test 4 subject)" "200 ok Reset your Frac password"
token2=$(python3 -c 'import sys,urllib.parse as u; print(u.parse_qs(u.urlsplit(sys.argv[1]).query)["token"][0])' "$(curl -s -o /dev/null -w '%{redirect_url}' "$(mail pw@else.test 4 link)")")
check "the links aren't kept as they were sent (R-L7)" "$(Q "SELECT count(*) FROM \"Verification\" WHERE identifier LIKE '%$token%' OR identifier LIKE '%$token2%'")" "0"
kept=$(Q "SELECT identifier FROM \"Verification\" v JOIN \"User\" u ON u.id=v.value WHERE u.email='pw@else.test' AND identifier LIKE 'hashed:reset-password:%' LIMIT 1")
check "…nor is what is kept a link (Better Auth retries a miss as sent)" "${kept:+row} $(api x /reset-password "{\"newPassword\":\"stolen-horse-5\",\"token\":\"${kept#hashed:reset-password:}\"}")" "row 400 INVALID_TOKEN"
check "an unknown address is answered the same" "$(api x /request-password-reset '{"email":"nobody@else.test","redirectTo":"/login/reset"}')" "200 ok"
check "…and nothing is sent" "$(sleep 1; mails nobody@else.test)" "0"
check "a short new password refused" "$(api x /reset-password "{\"newPassword\":\"short\",\"token\":\"$token\"}")" "400 PASSWORD_TOO_SHORT"
check "…and signs nobody out" "$(Q "SELECT count(*) > 0 FROM \"Session\" s JOIN \"User\" u ON u.id=s.\"userId\" WHERE u.email='pw@else.test'")" "t"
check "setting it" "$(api x /reset-password "{\"newPassword\":\"brand-new-horse-2\",\"token\":\"$token\"}")" "200 ok"
check "…spends the other link in the inbox (R-M2)" "$(api x /reset-password "{\"newPassword\":\"another-horse-3\",\"token\":\"$token2\"}")" "400 INVALID_TOKEN"
check "…signs them out everywhere" "$(Q "SELECT count(*) FROM \"Session\" s JOIN \"User\" u ON u.id=s.\"userId\" WHERE u.email='pw@else.test'")" "0"
check "…and revokes their API and OAuth tokens" "$(Q "SELECT count(*) FROM \"ApiToken\" WHERE id='tok_pw'")" "0"
check "…the old password is gone" "$(api x /sign-in/email '{"email":"pw@else.test","password":"correct-horse-1"}')" "401 INVALID_EMAIL_OR_PASSWORD"
check "…the new one works (the reset lifted the hold)" "$(api pw /sign-in/email '{"email":"pw@else.test","password":"brand-new-horse-2"}')" "200 ok"
check "the link works once" "$(api x /reset-password "{\"newPassword\":\"another-horse-3\",\"token\":\"$token\"}")" "400 INVALID_TOKEN"
check "a spent link's page says so" "$(curl -s "$B/login/reset?error=INVALID_TOKEN" | grep -o 'expired or was already used' | head -1)" "expired or was already used"
check "a Google user gets no set-password link (S62)" "$(api x /request-password-reset '{"email":"newbie@else.test","redirectTo":"/login/reset"}') $(mail newbie@else.test 1 subject) $(mail newbie@else.test 1 link | sed "s#^$B##")" "200 ok Signing in to Frac /login"
check "…told how they sign in" "$(mail newbie@else.test 1 text | grep -o 'it signs in with [A-Za-z]*' | head -1)" "it signs in with Google"
check "…and gains no password" "$(Q "SELECT count(*) FROM \"AuthAccount\" a JOIN \"User\" u ON u.id=a.\"userId\" WHERE u.email='newbie@else.test' AND \"providerId\"='credential'")" "0"
# Better Auth keeps a link for them all the same; one known here can't be used.
known=$(openssl rand -hex 12)
Q "INSERT INTO \"Verification\" (id, identifier, value, \"expiresAt\", \"updatedAt\") SELECT 'v_known', 'hashed:reset-password:' || translate(rtrim(encode(sha256(convert_to('reset-password:$known', 'UTF8')), 'base64'), '='), '+/', '-_'), id, now() + interval '1 hour', now() FROM \"User\" WHERE email='newbie@else.test'" >/dev/null
check "…nor could they get one from a link (only a password is reset)" "$(api x /reset-password "{\"newPassword\":\"given-horse-6\",\"token\":\"$known\"}") $(Q "SELECT count(*) FROM \"AuthAccount\" a JOIN \"User\" u ON u.id=a.\"userId\" WHERE u.email='newbie@else.test' AND \"providerId\"='credential'")" "400 INVALID_TOKEN 0"

echo "5f. A password account, disabled"
workspace_cmd disable pw@else.test >/dev/null
check "can't sign in, and isn't told the password was right (R-L2)" "$(api pw4 /sign-in/email '{"email":"pw@else.test","password":"brand-new-horse-2"}')" "401 INVALID_EMAIL_OR_PASSWORD"
workspace_cmd enable pw@else.test >/dev/null
check "…until enabled" "$(api pw4 /sign-in/email '{"email":"pw@else.test","password":"brand-new-horse-2"}')" "200 ok"
workspace_cmd disable pw@else.test >/dev/null
# Since the reset cleared the hold, two slots are taken: the old password
# tried after it, and the disabled sign-in above. Seven wrong make nine, so the
# right password is the tenth, and only if it keeps its slot is the next held.
for _ in $(seq 1 7); do api x /sign-in/email '{"email":"pw@else.test","password":"wrong-horse-9"}' >/dev/null; done
check "…and its right password holds a slot like a wrong one: the hold can't say which guess was right" "$(api x /sign-in/email '{"email":"pw@else.test","password":"brand-new-horse-2"}') $(api x /sign-in/email '{"email":"pw@else.test","password":"wrong-horse-9"}')" "401 INVALID_EMAIL_OR_PASSWORD 429 TOO_MANY_ATTEMPTS"
workspace_cmd enable pw@else.test >/dev/null
check "/login offers the email form" "$(curl -s "$B/login" | grep -o 'Forgot password?\|Create an account' | sort -u | tr '\n' ',')" "Create an account,Forgot password?,"

echo "6. Sign out"
# The signed-in browser carries a workspace cookie; sign-out must clear it too (L6).
before=$(Q "SELECT count(*) FROM \"Session\" WHERE \"userId\"='u_existing'")
check "another site's form can't sign you out" "$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/existing" -H 'origin: https://evil.example' -X POST "$B/api/auth/logout")" "403"
check "…session untouched" "$(Q "SELECT count(*) FROM \"Session\" WHERE \"userId\"='u_existing'")" "$before"
check "redirects to /login" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b "$TMP/existing" -c "$TMP/existing" -H "origin: $B" -X POST "$B/api/auth/logout")" "303 $B/login"
check "session row deleted" "$(Q "SELECT count(*) FROM \"Session\" WHERE \"userId\"='u_existing'")" "$((before-1))"
check "signed out" "$(goes -b "$TMP/existing" "$B/")" "-> /login"
# `invited` accepted an invitation in step 3, which set the workspace cookie.
check "the browser held a workspace cookie" "$(grep -c 'rbk_workspace' "$TMP/invited")" "1"
curl -s -o /dev/null -b "$TMP/invited" -c "$TMP/invited" -H "origin: $B" -X POST "$B/api/auth/logout"
check "sign-out clears it (L6)" "$(grep -c 'rbk_workspace' "$TMP/invited")" "0"
check "without a session, still redirects" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -X POST "$B/api/auth/logout")" "303 $B/login"

echo "7. Cookies that aren't a session"
check "forged session cookie" "$(goes -H 'cookie: rbk.session_token=forged.value' "$B/")" "-> /login"
check "old SAML-era cookie" "$(goes -H 'cookie: rbk_session=eyJhbGciOiJIUzI1NiJ9.e30.x' "$B/")" "-> /login"
check "none: login, keeping the destination" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$B/reports/pnl?period=month")" "307 $B/login?next=%2Freports%2Fpnl%3Fperiod%3Dmonth"
check "an API call without a session is a 401, not the login page (S16)" "$(curl -s -o /dev/null -w '%{http_code}' "$B/api/search?q=x")" "401"
check "an upload without a session is a 401 it can show" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -F transactionId=x "$B/api/documents")" "401"
check "a POST isn't remembered as somewhere to come back to" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -X POST "$B/reports/pnl")" "307 $B/login"

echo "7b. Upload links (S73): the signed token is the authority, nothing else"
check "an upload link opens without signing in" "$(curl -s -o /dev/null -w '%{http_code}' "$B/upload/not.real")" "200"
check "…and says a forged one isn't ours" "$(curl -s "$B/upload/not.real" | grep -c "isn&#x27;t one of ours\|isn't one of ours")" "1"
check "…and so is a receipt photo" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -F workspaceId=ws_acme "$B/api/receipts")" "401"
check "a waiting receipt's file needs a session" "$(goes "$B/api/receipts/x")" "-> /login"
check "posting to a forged one attaches nothing" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -H "origin: $B" -X POST -F "file=@/dev/null;filename=a.pdf" "$B/api/documents/upload/not.real")" "303 $B/upload/not.real?error=link"

# Leave to store a file is signed here and sent nowhere, so the bucket the server is told of needn't exist.
leave() { curl -s -w ' %{http_code}' -H "origin: $B" -H 'content-type: application/json' -X POST "$B/api/documents/upload" "$@" | sed -E 's/.*"key":"[0-9a-f]{40}\/[0-9a-f-]{36}".* /a key /; s/^\{.*\} //'; }
check "leave to store a file needs a session" "$(leave -d '{}')" "401"
check "…or a link that is ours" "$(leave -d '{"link":"not.real"}')" "403"
check "…and isn't given to another site" "$(curl -s -o /dev/null -w '%{http_code}' -H 'origin: https://evil.example' -X POST -d '{}' "$B/api/documents/upload")" "403"

echo "8. Where sign-in may send you"
check "deep link survives sign-in" "$(signin google deep "$(ident g-1 existing@acme.test true 'Ex Isting')" /reports/pnl)" "$B/reports/pnl"
check "off-site callbackURL refused" "$(curl -s -o /dev/null -w '%{http_code}' -H 'x-forwarded-for: 10.8.0.1' -H 'content-type: application/json' -H "origin: $B" -X POST "$B/api/auth/sign-in/social" -d '{"provider":"google","callbackURL":"https://evil.example/x"}')" "403"
check "cross-site sign-in POST refused" "$(curl -s -o /dev/null -w '%{http_code}' -H 'x-forwarded-for: 10.8.0.2' -H 'content-type: application/json' -H 'origin: https://evil.example' -H 'cookie: x=1' -X POST "$B/api/auth/sign-in/social" -d '{"provider":"google","callbackURL":"/"}')" "403"
check "callback with an unknown state refused" "$(curl -s -o /dev/null -w '%{redirect_url}' "$B/api/auth/callback/google?code=$(ident g-1 existing@acme.test true x)&state=bogus" | cut -d= -f1)" "$B/login?error"
check "/login offers Google, and GitHub no longer" "$(curl -s "$B/login" | grep -o 'Continue with [A-Za-z]*' | sort -u | tr '\n' ',')" "Continue with Google,"
check "/login explains an error code" "$(curl -s "$B/login?error=unable_to_create_session" | grep -o 'Your account is disabled' | head -1)" "Your account is disabled"
check "/login survives a hostile error code" "$(curl -s -o /dev/null -w '%{http_code}' "$B/login?error=__proto__") $(curl -s "$B/login?error=__proto__" | grep -o 'Sign-in failed (__proto__)' | head -1)" "200 Sign-in failed (__proto__)"

echo "9. The demo company: read by anyone, changed by no one"
demo() { curl -s -o /dev/null -w '%{http_code}' -H 'cookie: rbk_demo=1' "$@"; }
check "no demo company yet: /demo goes to sign-in" "$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$B/demo")" "303 $B/login"
check "…and the cookie alone opens nothing" "$(goes -H 'cookie: rbk_demo=1' "$B/")" "-> /login"
TZ=UTC DEMO_COMPANY=1 DATABASE_URL=$OWNER_URL APP_DATABASE_URL=$APP_URL pnpm -s exec tsx prisma/seed.ts >/dev/null || exit 1
check "/demo sets the cookie and opens the app" "$(curl -s -o /dev/null -c "$TMP/demo" -w '%{http_code} %{redirect_url}' "$B/demo") $(grep -c 'rbk_demo' "$TMP/demo")" "303 $B/ 1"
check "…with no session behind it" "$(grep -c 'session_token' "$TMP/demo")" "0"
# /login is the health check: that must not be what asks the database. Every browser sends Sec-Fetch-Site.
check "/login doesn't look for the demo for a health check" "$(curl -s "$B/login" | grep -o 'Look around a demo company' | head -1)" ""
check "…and offers it to a browser" "$(curl -s -H 'sec-fetch-site: none' "$B/login" | grep -o 'Look around a demo company' | head -1)" "Look around a demo company"
home=$(curl -s -b "$TMP/demo" "$B/")
check "the visitor sees the demo company, and is told it is one" "$(printf '%s' "$home" | grep -c 'Harbor Street Coffee') $(printf '%s' "$home" | grep -c 'This is a demo company')" "1 1"
check "…and none of the real companies" "$(printf '%s' "$home" | grep -c 'Acme Test')" "0"
# All time, not year to date: in a year's first days that has no sale in it yet, and the P&L leaves an idle account out.
check "the reports are theirs to read" "$(curl -s -b "$TMP/demo" "$B/reports/pnl?period=all" | grep -c 'Beverage Sales')" "1"
check "search reads" "$(demo "$B/api/search?q=sysco&ws=$(Q "SELECT id FROM \"Workspace\" WHERE \"isDemo\"")")" "200"
check "an export is refused: one runs per company at a time" "$(demo "$B/api/export/pnl")" "403"
check "a PDF is refused" "$(demo "$B/api/export/statements?statement=package")" "403"
check "the 1099 file is refused" "$(demo "$B/api/export/1099-nec?year=2025&ws=ws_acme")" "403"
check "the year-end package is refused" "$(demo "$B/api/export/year-end?year=all")" "403"
# The upload routes ask for a session before anything else: a visitor has none.
check "a statement upload is refused" "$(demo -H "origin: $B" -X POST -F accountId=x -F "file=@/dev/null;filename=a.csv" "$B/api/statements")" "401"
check "a receipt upload is refused" "$(demo -H "origin: $B" -X POST -F transactionId=x -F "file=@/dev/null;filename=a.pdf" "$B/api/documents")" "401"
check "…nor a photo kept" "$(demo -H "origin: $B" -X POST -F workspaceId=x -F "file=@/dev/null;filename=a.jpg" "$B/api/receipts")" "401"
check "the AI answers no demo visitor" "$(demo -H "origin: $B" -X POST -d '{}' "$B/api/chat") $(demo -H "origin: $B" -X POST -d '{}' "$B/api/suggestions")" "401 401"
check "…and its page says so" "$(curl -s -b "$TMP/demo" "$B/ask" | grep -o "be asked questions" | head -1)" "be asked questions"
check "a QuickBooks import is refused" "$(demo -H "origin: $B" -X POST -F "journal=@/dev/null;filename=j.xlsx" "$B/api/quickbooks")" "401"
check "a sales import is refused" "$(demo -H "origin: $B" -X POST -F tool=square -F "file=@/dev/null;filename=s.csv" "$B/api/imports")" "401"
check "a new company needs an account: out of the demo" "$(goes -H 'cookie: rbk_demo=1' "$B/companies/new")" "-> /demo?exit"
check "…and so does everything else that asks who you are" "$(goes -H 'cookie: rbk_demo=1' "$B/welcome")" "-> /login"
check "leaving clears the cookie" "$(curl -s -o /dev/null -b "$TMP/demo" -c "$TMP/demo" -w '%{http_code} %{redirect_url}' "$B/demo?exit") $(grep -c 'rbk_demo' "$TMP/demo")" "303 $B/login 0"
# `deep` signed in as existing@acme.test in step 8 and owns Acme Test.
cp "$TMP/deep" "$TMP/both"; printf 'localhost\tFALSE\t/\tFALSE\t0\trbk_demo\t1\n' >> "$TMP/both"
both=$(curl -s -b "$TMP/both" "$B/")
check "someone signed in keeps their own company, cookie or not" "$(printf '%s' "$both" | grep -q 'Acme Test' && echo 1) $(printf '%s' "$both" | grep -c 'This is a demo company')" "1 0"

echo "10. Receipts by phone photo"
printf '\377\330\377\340 a made-up photo' > "$TMP/photo.jpg"
printf '\000\000\000\030ftypheic\000\000\000\000' > "$TMP/photo.heic"
snap() { curl -s -w ' %{http_code}' -b "$TMP/deep" -H "origin: ${3:-$B}" -X POST -F "workspaceId=$2" -F "file=@$TMP/$1" "$B/api/receipts"; }
rid=$(snap photo.jpg ws_acme | sed -n 's/.*"id":"\([^"]*\)".* 200$/\1/p')
check "a photo is kept" "$(Q "SELECT \"workspaceId\" || ' ' || \"contentType\" FROM \"Receipt\" WHERE id='$rid'")" "ws_acme image/jpeg"
check "…its file is served as what it is, to a member" "$(curl -s -o "$TMP/back.jpg" -w '%{http_code} %{content_type}' -b "$TMP/deep" "$B/api/receipts/$rid") $(cmp "$TMP/photo.jpg" "$TMP/back.jpg" && echo same)" "200 image/jpeg same"
check "…which this app may frame, and no one else" "$(curl -s -o /dev/null -D - -b "$TMP/deep" "$B/api/receipts/$rid" | tr -d '\r' | grep -ioE "^x-frame-options: .*|frame-ancestors '[a-z]*'" | tr '[:upper:]' '[:lower:]' | sort | paste -sd' ' -)" "frame-ancestors 'self' x-frame-options: sameorigin"
check "…while a page still can't be framed at all" "$(curl -s -o /dev/null -D - "$B/login" | tr -d '\r' | grep -ioE "^x-frame-options: .*|frame-ancestors '[a-z]*'" | tr '[:upper:]' '[:lower:]' | sort | paste -sd' ' -)" "frame-ancestors 'none' x-frame-options: deny"
check "…it opens, to be matched" "$(curl -s -b "$TMP/deep" "$B/receipts/$rid" | grep -o '<h2[^>]*>What it says</h2>' | wc -l | tr -d ' ')" "1"
check "…and isn't there for a demo visitor" "$(demo "$B/api/receipts/$rid")" "404"
check "nor one of the demo's for a member" "$(Q "INSERT INTO \"Receipt\" (id, \"workspaceId\", filename, \"contentType\", \"sizeBytes\", sha256, bytes) SELECT 'r_demo', id, 'theirs.jpg', 'image/jpeg', 4, 'x', 'slip' FROM \"Workspace\" WHERE \"isDemo\"" >/dev/null; curl -s -o /dev/null -w '%{http_code}' -b "$TMP/deep" "$B/api/receipts/r_demo") $(curl -s -b "$TMP/deep" "$B/receipts/r_demo" | grep -c 'theirs.jpg')" "404 0"
check "an iPhone's HEIC is refused, saying what to do" "$(snap photo.heic ws_acme | grep -c 'Save it as a JPEG.* 400$')" "1"
check "a page showing another company keeps nothing in this one" "$(snap photo.jpg ws_other | tail -c 3) $(Q "SELECT count(*) FROM \"Receipt\" WHERE \"workspaceId\"='ws_acme'")" "409 1"
check "nor does another site's form" "$(snap photo.jpg ws_acme https://elsewhere.example | tail -c 3)" "403"

echo "11. The REST API: a token, and nothing else"
api1() { curl -s -w ' %{http_code}' "$@"; }                     # <body> <status>
tok() { Q "INSERT INTO \"ApiToken\" (id, \"userId\", \"workspaceId\", name, access, \"tokenHash\", \"lastFour\", \"expiresAt\") VALUES ('$1', 'u_existing', 'ws_acme', 'Shop $1', '$2', encode(sha256('rbk_$1'::bytea), 'hex'), 'abcd', $3)" >/dev/null; }
Q "INSERT INTO \"Account\" (id, \"workspaceId\", code, name, type, \"normalBalance\", \"updatedAt\") VALUES ('acc_api1', 'ws_acme', '2690', 'Owed to the owner', 'LIABILITY', 'CREDIT', now()), ('acc_api2', 'ws_acme', '5990', 'Domains', 'EXPENSE', 'DEBIT', now())" >/dev/null
tok t_read READ NULL; tok t_write WRITE NULL; tok t_old WRITE "now() - interval '1 minute'"
code() { python3 -c 'import sys,json; b,s=sys.stdin.read().rsplit(" ",1); d=json.loads(b); print(s, d.get("error",{}).get("code") or d.get("name") or d.get("repeated"))'; }
check "no token: 401, in the API's own words" "$(api1 "$B/api/v1/company" | code)" "401 unauthorized"
check "…nor does being signed in open it" "$(api1 -b "$TMP/deep" "$B/api/v1/company" | code)" "401 unauthorized"
check "…nor being in the demo, to read or to write" "$(api1 -H 'cookie: rbk_demo=1' "$B/api/v1/transactions" | code) $(api1 -H 'cookie: rbk_demo=1' -X POST -d '{}' "$B/api/v1/transactions" | code)" "401 unauthorized 401 unauthorized"
check "the token's company, whatever cookie comes with it" "$(api1 -H 'cookie: rbk_demo=1' -H 'authorization: Bearer rbk_t_read' "$B/api/v1/company" | code)" "200 Acme Test"
check "an expired token" "$(api1 -H 'authorization: Bearer rbk_t_old' "$B/api/v1/company" | code)" "401 unauthorized"
check "the demo company's transaction isn't there for it" "$(api1 -H 'authorization: Bearer rbk_t_write' "$B/api/v1/transactions/$(Q "SELECT t.id FROM \"Transaction\" t JOIN \"Workspace\" w ON w.id = t.\"workspaceId\" WHERE w.\"isDemo\" LIMIT 1")" | code)" "404 not_found"
sale='{"direction":"out","date":"2026-01-05","description":"Domain","amountCents":1250,"bankAccountCode":"2690","categoryAccountCode":"5990","clientReference":"dom-1"}'
post1() { api1 -H "authorization: Bearer $1" -H 'content-type: application/json' -d "$2" "$B/api/v1/transactions" | code; }
check "a read-only token doesn't write" "$(post1 rbk_t_read "$sale")" "403 read_only"
check "one that writes does, from no page and no origin" "$(post1 rbk_t_write "$sale")" "201 False"
check "…once" "$(post1 rbk_t_write "$sale") $(Q "SELECT count(*) FROM \"JournalEntry\" WHERE \"clientReference\" = 'dom-1'")" "200 True 1"
check "…and Activity says the API did it, by which token" "$(Q "SELECT string_agg(via || ' ' || client, ',') FROM \"ActivityEvent\" WHERE \"workspaceId\" = 'ws_acme' AND detail LIKE '%dom-1%'")" "api Shop t_write"
check "a wrong amount: 422" "$(post1 rbk_t_write '{"amountCents":1.5}')" "422 invalid_request"
# The words, from the server's own bundle: zod's are a side effect a bundler can drop.
check "…that says what is wrong with it" "$(api1 -H 'authorization: Bearer rbk_t_write' -d '{"direction":"sideways"}' "$B/api/v1/transactions" | grep -o 'expected one of' | head -1)" "expected one of"
check "not JSON: 400" "$(post1 rbk_t_write '{')" "400 invalid_json"
check "a method nobody takes: 405" "$(api1 -H 'authorization: Bearer rbk_t_write' -X DELETE "$B/api/v1/transactions" | code)" "405 method_not_allowed"
Q "DELETE FROM \"ApiToken\" WHERE id = 't_write'" >/dev/null
check "a revoked token stops at once" "$(post1 rbk_t_write "$sale")" "401 unauthorized"
check "the document needs no token" "$(curl -s "$B/api/v1/openapi.json" | python3 -c 'import sys,json; print(json.load(sys.stdin)["openapi"])')" "3.1.0"
check "…and any site can show it" "$(curl -s -o /dev/null -D - "$B/api/v1/openapi.json" | tr -d '\r' | grep '^access-control-allow-origin:')" "access-control-allow-origin: *"
echo "12. What each role may do, asked of the actions themselves"
# act <cookie jar> <page> <action> <json args> — a server action posted the way
# its page posts it. Prints ok, or its refusal. The page is opened first: that
# is what compiles its actions.
act() {
  curl -s -b "$TMP/$1" -H "origin: $B" -H 'accept: text/x-component' -H 'content-type: text/plain;charset=UTF-8' \
    -H "next-action: $(action_id "$1" "$2" "$3")" -X POST "$B$2" -d "$4" | answer
}
action_id() {
  curl -s -o /dev/null -b "$TMP/$1" "$B$2"
  python3 - "$DIST/dev/server/server-reference-manifest.json" "$3" <<'PY'
import sys,json
for id,a in json.load(open(sys.argv[1]))["node"].items():
  if a.get("exportedName")==sys.argv[2]: print(id); break
PY
}
answer() {
  python3 -c '
import sys,re,json
m=re.search(r"^1:(\{.*\})$",sys.stdin.read(),re.M)
r=json.loads(m.group(1)) if m else {}
print("ok" if r.get("ok") else r.get("error","no answer"))'
}
workspace_cmd add-member acme books@cpa.test --accountant >/dev/null
workspace_cmd add-member acme clerk@acme.test >/dev/null
signin google cpa "$(ident g-cpa books@cpa.test true 'Cpa')" >/dev/null; accept cpa ws_acme >/dev/null
signin google clerk "$(ident g-clerk clerk@acme.test true 'Clerk')" >/dev/null; accept clerk ws_acme >/dev/null
check "an accountant joins as one" "$(Q "SELECT m.role FROM \"Membership\" m JOIN \"User\" u ON u.id=m.\"userId\" WHERE u.email='books@cpa.test'")" "ACCOUNTANT"
check "they close the books" "$(act cpa /reports/year-end closeBooks '["ws_acme",{"through":"2020-12-31"}]')" "ok"
check "…and reopen them" "$(act cpa /reports/year-end reopenBooks '["ws_acme"]') $(Q "SELECT \"booksLockedThrough\" IS NULL FROM \"WorkspaceSettings\" WHERE \"workspaceId\"='ws_acme'")" "ok t"
check "a member doesn't" "$(act clerk /reports/year-end closeBooks '["ws_acme",{"through":"2020-12-31"}]')" "Only an owner or an accountant can close or reopen the books."
import_as() { curl -s -b "$TMP/$1" -H "origin: $B" -X POST -F write=0 -F ws=ws_acme "$B/api/quickbooks" | python3 -c 'import sys,json; print(json.load(sys.stdin)["error"])'; }
check "an accountant may import a company's books, so is asked for the file" "$(import_as cpa)" "Pick the file to import."
check "…a member may not" "$(import_as clerk)" "Only an owner or an accountant can import a company's books."
check "the 1099 file, with whole taxpayer numbers, is not an accountant's" "$(curl -s -o /dev/null -w '%{http_code}' -b "$TMP/cpa" "$B/api/export/1099-nec?year=2025&ws=ws_acme")" "403"
check "nor is turning AI on" "$(act cpa / setAiEnabled '["ws_acme",true]')" "Only an owner can turn AI on or off."
check "an accountant doesn't invite" "$(act cpa /team inviteTeammate '["ws_acme",{"email":"friend@cpa.test","role":"OWNER"}]')" "Only an owner can do that."
check "…nor make themselves the owner" "$(act cpa /team changeRole "[\"ws_acme\",\"$(Q "SELECT id FROM \"User\" WHERE email='books@cpa.test'")\",\"OWNER\"]")" "Only an owner can do that."
check "…nor rename the company" "$(act cpa / renameCompany '["ws_acme","Mine now"]')" "Only an owner can do that."
check "…nor delete it" "$(act cpa / deleteCompany '["ws_acme","Acme Test"]')" "Only an owner can delete the company."
check "…nor touch a bank connection" "$(act cpa /integrations disconnectMercury '["ws_acme"]')" "Only an owner can connect or disconnect a bank."
# Notes (lib/notes.ts): the rules again, by the actions that apply them.
Q "INSERT INTO \"Transaction\" (id, \"workspaceId\", source, date, description, \"amountCents\") VALUES ('t_noted', 'ws_acme', 'MANUAL', now(), 'Example Hardware', -100)" >/dev/null
check "a member writes a note on a transaction" "$(act clerk /transactions addNote '[{"transactionId":"t_noted","text":"What was this for?"}]') $(Q "SELECT who FROM \"TransactionNote\" WHERE \"transactionId\"='t_noted'")" "ok Clerk"
note=$(Q "SELECT id FROM \"TransactionNote\" WHERE \"transactionId\"='t_noted'")
check "…an accountant, who didn't write it, can't delete it" "$(act cpa /transactions deleteNote "[\"$note\"]")" "Only the person who wrote a note, or an owner, can delete it."
check "someone who keeps the books may store a file" "$(leave -b "$TMP/clerk" -d '{}')" "a key 200"
Q "UPDATE \"Membership\" SET role='VIEWER' WHERE \"workspaceId\"='ws_acme' AND \"userId\"=(SELECT id FROM \"User\" WHERE email='clerk@acme.test')" >/dev/null
check "…a viewer may not store a file" "$(leave -b "$TMP/clerk" -d '{}')" "403"
check "…a viewer reads it on the page" "$(curl -s -b "$TMP/clerk" "$B/transactions" | grep -c 'What was this for?')" "1"
check "…and neither writes one nor deletes one, their own included" "$(act clerk /transactions addNote '[{"transactionId":"t_noted","text":"x"}]') $(act clerk /transactions deleteNote "[\"$note\"]") $(Q "SELECT count(*) FROM \"TransactionNote\"")" "You can view these books but not change them. An owner can change your access on Team. You can view these books but not change them. An owner can change your access on Team. 1"
check "someone in one company has no Clients page" "$(goes -b "$TMP/cpa" "$B/clients")" "-> /"
Q "INSERT INTO \"Workspace\" (id, slug, name, \"updatedAt\") VALUES ('ws_second', 'second-client', 'Second Client', now()), ('ws_stranger', 'a-stranger', 'A Stranger Co', now())" >/dev/null
Q "INSERT INTO \"Membership\" (id, \"userId\", \"workspaceId\", role) SELECT 'm_second', id, 'ws_second', 'ACCOUNTANT' FROM \"User\" WHERE email='books@cpa.test'" >/dev/null
mine=$(curl -s -b "$TMP/cpa" "$B/clients")
check "someone in two sees both, and no one else's" "$(printf '%s' "$mine" | grep -c 'Open Acme Test') $(printf '%s' "$mine" | grep -c 'Open Second Client') $(printf '%s' "$mine" | grep -c 'A Stranger Co')" "1 1 0"
# The switcher's action takes a form, posted as React encodes one.
switch_to() { curl -s -b "$TMP/$1" -c "$TMP/$1" -H "origin: $B" -H 'accept: text/x-component' -H "next-action: $(action_id "$1" /clients switchWorkspace)" -X POST "$B/clients" -F "_1_workspaceId=$2" -F '_1_next=/' -F '0=["$K1"]'; }
check "opening a company they aren't in is refused, not shown as another" "$(switch_to cpa ws_stranger | answer)" "You no longer have access to that company. Reload the page to see the ones you do."
switch_to cpa ws_second >/dev/null
check "…and one they are in opens" "$(grep -o 'ws_second' "$TMP/cpa")" "ws_second"

echo; echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
