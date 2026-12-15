# syntax=docker/dockerfile:1.7
# Two images from one file (deep review M43, M33):
#   runner  — what serves my.usefrac.app (ECS task definition
#             factor-web): Next's standalone output, no devDependencies, no
#             build tools, running as `node`, ~150 MB.
#   migrate — the one-shot that runs `prisma migrate deploy` (as the table
#             owner) and the seed (factor-migrate). The deploy runs it before
#             it rolls the service. The same image is factor-ops, the command
#             line: the runner has no pnpm, tsx or scripts/, so `pnpm workspace
#             …`, the seed, a rebuild and encryptSecrets run there
#             (docs/deploying.md). Only these two task
#             definitions get DATABASE_URL.
# CI builds both for linux/amd64 (.github/workflows/deploy.yml); the base
# image is multi-arch, so a local build on an arm64 Mac works too.

ARG NODE_IMAGE=node:22-alpine

# ── certs: the one CA Prisma verifies Aurora against ────────────────────────
FROM ${NODE_IMAGE} AS certs
RUN apk add --no-cache openssl
# DATABASE_URL carries
#   ?sslmode=require&sslcert=/etc/ssl/certs/rds-root.pem&sslaccept=strict
# and all three matter, because Prisma 5's engine is not libpq:
#   - it ignores `sslrootcert`; the CA file is `sslcert`
#   - it defaults to sslaccept=accept_invalid_certs, i.e. encrypted but NOT
#     authenticated — any certificate is accepted
#   - it reads only the FIRST certificate in the file, so AWS's 108-cert
#     global bundle silently becomes "trust the sa-east-1 root" and every
#     strict connection fails
# So this extracts the one root the `factor` cluster chains to. All verified
# on 2026-09-29: this root connects; system roots and a wrong hostname are both
# refused. If AWS ever moves the cluster to another CA (e.g. rds-ca-rsa4096-g1),
# books fails closed with "certificate verify failed" — change the CN here.
# instrumentation.ts refuses to start in production without the strict flags.
#
# The root is pinned by its SHA-256, not trusted on its name: a tampered bundle
# with a forged root under that CN would otherwise become the only CA Prisma
# trusts for the database (A7-15). Taken from AWS's bundle on 2026-10-14;
# valid until 2061. Pinned on the root, not the bundle, which changes as AWS
# adds regions.
ARG RDS_ROOT_SHA256=E4:CE:41:D0:69:F4:BD:CD:B7:14:25:90:58:96:1E:E4:2E:D1:8C:F2:BF:62:7A:3D:64:7A:FF:25:43:7D:4B:68
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /tmp/rds-bundle.pem
RUN cd /tmp && awk '/BEGIN CERT/{n++} {print > ("rds-" n ".pem")}' rds-bundle.pem \
 && for f in rds-*.pem; do \
      openssl x509 -in "$f" -noout -subject | grep -Eq 'CN ?= ?Amazon RDS us-east-1 Root CA RSA2048 G1(,|$)' \
        && cp "$f" /rds-root.pem || true; \
    done \
 && openssl x509 -in /rds-root.pem -noout -subject \
 && test "$(openssl x509 -in /rds-root.pem -noout -fingerprint -sha256 | cut -d= -f2)" = "$RDS_ROOT_SHA256"   # fails the build if not found or not the pinned root

# ── deps: every dependency, dev included, for the build and the migrate image ─
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# COREPACK_HOME outside /root, so pnpm's cached binary is readable by the
# `node` user the migrate/ops image runs as.
ENV COREPACK_HOME=/opt/corepack
RUN apk add --no-cache openssl \
 && corepack enable \
 && corepack prepare pnpm@9.15.0 --activate \
 && chmod -R a+rX /opt/corepack
COPY package.json pnpm-lock.yaml ./
COPY prisma ./prisma
RUN pnpm install --frozen-lockfile

# migrate sits before build so that a builder without BuildKit (which builds
# every stage up to the target, in file order) doesn't run a `next build` the
# migrate image never uses — that thrashed the old 2 GB box on 2026-09-30.

# ── migrate: prisma migrate deploy + the seed, then exit ─────────────────────
# Needs the prisma CLI and tsx, which are devDependencies, so it is built from
# `deps`, not from the pruned runner. Its task definitions give it
# DATABASE_URL (the owner) and APP_DATABASE_URL (for the seed).
FROM deps AS migrate
WORKDIR /app
COPY --from=certs /rds-root.pem /etc/ssl/certs/rds-root.pem
COPY prisma ./prisma
COPY lib ./lib
COPY scripts ./scripts
COPY tsconfig.json ./
ENV NODE_ENV=production TZ=UTC
USER node
# `migrate deploy` applies any committed migration in prisma/migrations/ that
# the database has not seen, and nothing else — it never diffs or drops on its
# own. The seed is idempotent: it adds missing default accounts and a settings
# row per workspace and never touches existing data.
CMD ["sh", "-c", "pnpm exec prisma migrate deploy && exec pnpm run db:seed"]

# ── build: next build with output: "standalone" (next.config.ts) ─────────────
FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm run build

# ── runner: the app ──────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runner
WORKDIR /app
RUN apk add --no-cache openssl
COPY --from=certs /rds-root.pem /etc/ssl/certs/rds-root.pem
# Standalone output is a self-contained server.js with the traced subset of
# node_modules — Prisma's client and engine included. Static assets and public/
# are not traced and go alongside, where server.js serves them.
#
# Owned by root, read-only to `node`, which the server runs as: a bug that lets
# a request write files can't rewrite server.js or a page for the next visitor
# (R-L105). The one place Next writes at run time — its cache — is node's.
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
RUN mkdir -p .next/cache && chown node:node .next/cache
# TZ: dates are stored at UTC midnight and formatted as UTC (lib/period.ts);
# the server's own zone must agree or `new Date(y, m, d)` shifts a day (M4).
# PORT: the factor-web target group's port. KEEP_ALIVE_TIMEOUT: longer than the
# load balancer's 60 s idle timeout, or Node (5 s by default) closes a
# connection the ALB is about to reuse and the ALB answers 502 (S77).
ENV NODE_ENV=production PORT=3333 HOSTNAME=0.0.0.0 TZ=UTC NEXT_TELEMETRY_DISABLED=1 KEEP_ALIVE_TIMEOUT=65000
EXPOSE 3333
USER node
# For `docker run`; ECS uses only a health check restated in the task definition.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/login" >/dev/null || exit 1
# The commit this image was built from, served by /api/version: the deploy's
# smoke test checks it, so a rolled-back deploy can't pass for a good one (S24).
# Last, so a new commit doesn't invalidate any layer above.
ARG GIT_SHA=dev
ENV GIT_SHA=$GIT_SHA
# Exec form: node is PID 1 and receives SIGTERM itself, so a deploy drains
# in-flight requests instead of being SIGKILLed ten seconds after `sh` swallowed
# the signal.
CMD ["node", "server.js"]
