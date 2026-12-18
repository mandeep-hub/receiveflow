# syntax=docker/dockerfile:1
#
# ReceiveFlow API image. Build from the REPOSITORY ROOT, because the Prisma CLI,
# prisma.config.ts and prisma/ live there:
#
#   docker build -f apps/api/Dockerfile -t receiveflow-api .                    # runtime (default)
#   docker build -f apps/api/Dockerfile --target migrate -t receiveflow-migrate .
#
# The root and apps/api are separate Yarn 1 projects with their own lockfiles,
# so each is installed on its own. No .env file is ever copied: .dockerignore
# excludes them, and every setting (DATABASE_URL, FRONTEND_ORIGIN, ...) comes
# from the container environment at run time.

# Base images: version tag for readability, digest for what is built (a
# multi-platform index, checked against Docker Hub on 2026-12-18). Update both
# deliberately; docs/ci-cd.md, "Updating pinned versions".
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# ---------------------------------------------------------------------------
# os: the pinned Node.js image with Debian's current security updates. The
# digest fixes the starting point; the upgrade adds fixes Debian has published
# since that image was built (bookworm-security), so the runtime and migrate
# images don't carry already-fixed OS vulnerabilities. Every other stage starts
# here. Configuration files are kept as shipped (confold).
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS os
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
      -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
 && rm -rf /var/lib/apt/lists/*

# ---------------------------------------------------------------------------
# base: Node.js 22 (with Yarn 1.22) and the repository layout under /app.
# ---------------------------------------------------------------------------
FROM os AS base
WORKDIR /app
# No Prisma update checks or telemetry calls from the CLI during builds/migrations.
ENV CHECKPOINT_DISABLE=1

# ---------------------------------------------------------------------------
# root-deps: the root Yarn project, including devDependencies, for the Prisma
# CLI 7.9.1 (prisma generate / migrate deploy) and prisma.config.ts's imports
# (prisma/config, dotenv). OpenSSL lets Prisma detect the platform and run its
# schema engine, which `migrate deploy` uses.
# ---------------------------------------------------------------------------
FROM base AS root-deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*
COPY package.json yarn.lock ./
# mysql2 comes with the Prisma CLI (an exact dependency of prisma 7.9.1), but
# only Prisma Studio loads it, and only for MySQL databases. ReceiveFlow uses
# PostgreSQL, so it is removed in the same step: no layer of the build or
# migrate images contains it. CI runs the migrate image's real
# `prisma migrate deploy` against a throwaway PostgreSQL to prove it.
RUN yarn install --frozen-lockfile --non-interactive --network-timeout 600000 \
 && yarn cache clean \
 && rm -rf node_modules/mysql2

# ---------------------------------------------------------------------------
# api-deps: every API dependency, including TypeScript, to compile the API.
# Installed here, for Linux, never copied from the developer's machine.
# ---------------------------------------------------------------------------
FROM base AS api-deps
COPY apps/api/package.json apps/api/yarn.lock apps/api/
RUN cd apps/api \
 && yarn install --frozen-lockfile --non-interactive --network-timeout 600000 \
 && yarn cache clean

# ---------------------------------------------------------------------------
# api-prod-deps: only the API's runtime dependencies (express, cors, argon2,
# @prisma/client, @prisma/adapter-pg, pg, dotenv), for the runtime image.
# ---------------------------------------------------------------------------
FROM base AS api-prod-deps
COPY apps/api/package.json apps/api/yarn.lock apps/api/
# Yarn 1 still installs the devDependency typescript here, because it satisfies
# @prisma/client's optional peer dependency; with it comes TypeScript 7's native
# compiler, a Go binary. The runtime runs compiled JavaScript and never needs
# either, so both are removed. The build stage compiles with api-deps instead.
RUN cd apps/api \
 && yarn install --frozen-lockfile --production --non-interactive --network-timeout 600000 \
 && yarn cache clean \
 && rm -rf node_modules/typescript node_modules/@typescript

# ---------------------------------------------------------------------------
# build: generate the Prisma Client, then compile the API with tsc.
# ---------------------------------------------------------------------------
FROM root-deps AS build
COPY --from=api-deps /app/apps/api/node_modules apps/api/node_modules
COPY prisma.config.ts ./
COPY prisma ./prisma
COPY apps/api/package.json apps/api/yarn.lock apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
# prisma.config.ts reads DATABASE_URL, but `prisma generate` never connects.
# The placeholder exists only for this one command and is not stored in the
# image; the real address is given when a container runs.
RUN DATABASE_URL="postgresql://placeholder:placeholder@localhost:5432/placeholder" \
    node_modules/.bin/prisma generate
RUN cd apps/api && yarn build

# ---------------------------------------------------------------------------
# migrate: one-off image that applies committed migrations to the database in
# DATABASE_URL (`prisma migrate deploy`; never `migrate dev`). It only runs
# when started explicitly, e.g. as a separate Compose service.
# ---------------------------------------------------------------------------
FROM root-deps AS migrate
# npm and npx are not used at run time (the image runs node directly, and the
# builds use Yarn), and npm's bundled packages carry vulnerabilities, so they
# are removed from this final image. Yarn and Corepack stay.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY prisma.config.ts ./
COPY prisma ./prisma
USER node
CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

# ---------------------------------------------------------------------------
# runtime (default target): compiled API + production dependencies only.
# No Prisma CLI, no TypeScript, no tsx, no source files, no .env.
# ---------------------------------------------------------------------------
FROM os AS runtime
# npm and npx are not used at run time (the image runs node directly, and the
# builds use Yarn), and npm's bundled packages carry vulnerabilities, so they
# are removed from this final image. Yarn and Corepack stay.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app/apps/api
# Internal port; override with PORT if ever needed. NODE_ENV is deliberately
# not set here: "production" requires an https FRONTEND_ORIGIN, so it is chosen
# per environment (Compose / Azure), not baked into the image.
ENV PORT=3000
# package.json is needed at run time: "type": "module" makes dist/*.js ES modules.
COPY apps/api/package.json ./
COPY --from=api-prod-deps /app/apps/api/node_modules ./node_modules
COPY --from=build /app/apps/api/dist ./dist
# Files stay owned by root and read-only for the app; it never writes to disk.
USER node
EXPOSE 3000
# The slim image has no curl or wget, so the healthcheck uses Node itself.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Run node directly (not `yarn start`) so it receives stop signals. Use
# `init: true` in Compose (or `docker run --init`) for clean, fast shutdown.
CMD ["node", "dist/server.js"]
