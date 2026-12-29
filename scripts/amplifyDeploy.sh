#!/usr/bin/env bash
# Deploys the commit checked out here to Frac's Amplify app:
#   bash scripts/amplifyDeploy.sh preview|production
# Amplify applies the migrations, builds the app from the files it is sent and
# moves traffic only if both worked (docs/amplify.md). Needs credentials for
# the account, and AWS CLI 2.44 or later ($AWS_CLI names another binary).
set -euo pipefail
cd "$(dirname "$0")/.."
ENVIRONMENT="${1:-}"
[[ "$ENVIRONMENT" == preview || "$ENVIRONMENT" == production ]] || { echo "usage: bash scripts/amplifyDeploy.sh preview|production" >&2; exit 2; }

# What is committed and nothing else goes up: a laptop's checkout holds dumps
# and .env files. The two files made here are ignored by git, and Amplify
# leaves out what .gitignore names, so they go in beside a copy without it.
ROOT=$PWD
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
git archive HEAD | tar -x -C "$STAGE"
# Written from the copy, not from here: a migration not committed yet must not run.
(cd "$STAGE" && "$ROOT/node_modules/.bin/tsx" scripts/amplifyMigrations.ts)
git rev-parse HEAD > "$STAGE/BUILD_SHA"
rm "$STAGE/.gitignore"

cd "$STAGE"
CI=true AWS_AMPLIFY_TELEMETRY=0 AWS_PAGER="" "${AWS_CLI:-aws}" amplifygen3 deploy --env "$ENVIRONMENT" --yes "${@:2}"
