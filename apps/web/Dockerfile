# syntax=docker/dockerfile:1
#
# ReceiveFlow web image: the React app built with Vite and served by Nginx,
# which also forwards /api/ to the API container. Build from the REPOSITORY
# ROOT, like the API image (the .dockerignore there applies):
#
#   docker build -f apps/web/Dockerfile \
#     --build-arg VITE_API_URL=http://localhost:8080/api \
#     -t receiveflow-web .
#
# VITE_API_URL is required: Vite writes it into the JavaScript bundle at build
# time, and `yarn build` stops with an error when it is missing or invalid.
# It is a public address, not a secret. No .env file is copied; .dockerignore
# excludes them.

# Base images: version tag for readability, digest for what is built (a
# multi-platform index, checked against Docker Hub on 2026-12-18). Update both
# deliberately; docs/ci-cd.md, "Updating pinned versions".
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ARG NGINX_IMAGE=nginx:1.30.9-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce

# ---------------------------------------------------------------------------
# build: install the web project's dependencies (its own Yarn 1 project and
# lockfile) and build the static site into apps/web/dist.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app/apps/web

# Dependencies first, so this layer is reused until package.json or
# yarn.lock changes. The xlsx package is downloaded from cdn.sheetjs.com.
COPY apps/web/package.json apps/web/yarn.lock ./
RUN yarn install --frozen-lockfile --non-interactive --network-timeout 600000 \
 && yarn cache clean

# Only what `tsc -b && vite build` needs.
COPY apps/web/index.html apps/web/vite.config.ts ./
COPY apps/web/tsconfig.json apps/web/tsconfig.app.json apps/web/tsconfig.node.json ./
COPY apps/web/public ./public
COPY apps/web/src ./src

# Build arguments are visible to RUN as environment variables, so Vite reads
# VITE_API_URL from here. It is not stored as an ENV in any image.
ARG VITE_API_URL
RUN yarn build

# ---------------------------------------------------------------------------
# runtime (default target): Nginx serving the built files. No Node.js, no
# source code, no node_modules.
# ---------------------------------------------------------------------------
FROM ${NGINX_IMAGE} AS runtime

# Alpine's current security updates for the image's packages (such as BusyBox),
# published since the pinned image was built. Nginx and its modules come from
# nginx.org with exact versions in /etc/apk/world, so the upgrade leaves them
# alone; the build stops if the Nginx version changes all the same.
RUN nginx_before="$(nginx -v 2>&1)" \
 && apk upgrade --no-cache \
 && [ "$(nginx -v 2>&1)" = "$nginx_before" ]

# Replace the image's default site with ReceiveFlow's.
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html

EXPOSE 80

# Alpine's BusyBox wget is available. This checks Nginx itself, not the API.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1/"]
