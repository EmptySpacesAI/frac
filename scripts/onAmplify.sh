#!/usr/bin/env bash
# Runs a command against Frac's database on Amplify, as the deployed app
# connects to it (docs/amplify.md):
#   bash scripts/onAmplify.sh production pnpm workspace list
# Needs credentials for the account, and AWS CLI 2.44 or later ($AWS_CLI names
# another binary). BOOKS_DATA_KEY, for a command that reads a bank token, is
# the caller's to set.
set -euo pipefail
ENVIRONMENT="${1:-}"
[[ "$ENVIRONMENT" == preview || "$ENVIRONMENT" == production ]] && [[ $# -gt 1 ]] || { echo "usage: bash scripts/onAmplify.sh preview|production <command>" >&2; exit 2; }
shift
export AWS_AMPLIFY_TELEMETRY=0 AWS_PAGER="" AWS_REGION="${AWS_REGION:-us-east-1}"
aws_() { CI=true "${AWS_CLI:-aws}" amplifygen3 "$@" --app frac --env "$ENVIRONMENT"; }
AMPLIFY_BACKEND_BRANCH_ARN=$(aws_ backend info --output text --query BranchArn)
read -r AMPLIFY_DATABASE_HOST AMPLIFY_DATABASE_PORT AMPLIFY_DATABASE_NAME < <(aws_ db token --output text --query '[host,port,database]')
[[ "$AMPLIFY_BACKEND_BRANCH_ARN" == arn:* && -n "$AMPLIFY_DATABASE_NAME" ]] || { echo "no database found for $ENVIRONMENT" >&2; exit 1; }
export AMPLIFY_BACKEND_BRANCH_ARN AMPLIFY_DATABASE_HOST AMPLIFY_DATABASE_PORT AMPLIFY_DATABASE_NAME
exec "$@"
