# CI and image publishing

Two GitHub Actions workflows, kept strictly apart:

| Workflow | Starts | Can push images | Purpose |
|---|---|---|---|
| [`ci.yml`](../.github/workflows/ci.yml) | every pull request, every push to `main`, and as the first stage of publishing | **never**: no registry login, `push: false`, read-only token | tests, type checks, configuration checks; builds and scans the three images |
| [`publish.yml`](../.github/workflows/publish.yml) | **only by hand** (Actions → Publish images → Run workflow), **only from `main`**, **only after typing `publish`** | yes, to GHCR, tagged with the commit | runs all of CI, then pushes, scans and records the three images |

Production never uses a tag: it runs the digests that `publish.yml` records
([production-deployment.md](production-deployment.md), "Images by digest").

## CI jobs

**API tests and type checks** (`api`)

1. Installs two Yarn 1 projects with `--frozen-lockfile`: the root project,
   for the Prisma CLI 7.9.1, and `apps/api` (whose devDependencies include
   `js-yaml`, the YAML parser of the configuration tests).
2. Runs `prisma generate` with a placeholder URL. It makes no connection.
3. Type checks the API and its tests.
4. Creates an empty `apps/api/.env.test`. The test scripts load that file
   (`node --env-file`), it's gitignored, and Node stops when it's missing. On
   CI every setting comes from the environment, which takes precedence over
   the file anyway.
5. Runs the unit tests (no database).
6. Checks that psql is version 15 or newer, which `roles.sql`'s `\getenv`
   needs, and installs the PostgreSQL 16 client only if not.
7. Prepares a throwaway database and runs **every** API test, in one step:

| | Account | |
|---|---|---|
| Service start | `postgres` (bootstrap superuser) | the production PostgreSQL image, by the same digest as `POSTGRES_IMAGE`; creates `receiveflow_test`; port published on the runner's loopback only; ready only when `pg_isready` succeeds over TCP, so not during the image's first-start setup |
| `roles.sql` | `postgres`, from the `postgres` maintenance database | creates `receiveflow_owner` and `receiveflow_app` (neither superuser nor CREATEDB), gives `receiveflow_test` and its schema to the owner |
| `prisma migrate deploy` | `receiveflow_owner` | `DATABASE_URL` set for this one command only |
| `grants.sql` | `receiveflow_owner` | the file refuses any other user |
| Tests: fixtures | `receiveflow_owner` | `TEST_DATABASE_URL` |
| Tests: the app under test | `receiveflow_app` | `TEST_APP_DATABASE_URL`, with `TEST_REQUIRE_APP_ROLE=1` |

The two role passwords are generated in that step (`openssl rand -hex 32`),
masked in the log before first use, passed to `roles.sql` through the
environment variables it reads (`RECEIVEFLOW_OWNER_PASSWORD`,
`RECEIVEFLOW_APP_PASSWORD`), and never written to a file or `$GITHUB_ENV`. The
superuser's password is a fixed, non-secret string: the database exists only
on a single-use runner and listens only on its loopback address.

**The suite can't fall back to a privileged connection:**
- **The test guard** refuses to run without the app URL, with the same user
  for both URLs, or with a different host, port or database. It sets
  `DATABASE_URL` itself (`DATABASE_URL` is removed from the step's
  environment).
- **`permissions.test.ts`** then checks that the app's connection really is
  `receiveflow_app`, the fixtures' `receiveflow_owner`, and that neither is
  privileged.

**Web tests, lint and build** (`web`): lint, `tsc -b`, the tests, and the
production build with `VITE_API_URL=https://receiveflow.dk/api`.

**Scripts, Compose file and workflows** (`config`):
- `bash -n` / `dash -n` and `shellcheck` (warnings and worse) on the deploy
  scripts;
- `docker compose config` on the production Compose file, with a temporary
  copy of `.env.production.example` whose placeholders and empty values are
  filled with dummies;
- `actionlint` and `zizmor` (workflow security audit, offline), downloaded at
  pinned versions and checked against pinned SHA-256 sums.

**Image … (build and scan, not pushed)** (`images`, once each for `api`,
`migrate` and `web`):

| Image | Dockerfile, target | Build argument |
|---|---|---|
| `receiveflow-api` | `apps/api/Dockerfile`, `runtime` | — |
| `receiveflow-migrate` | `apps/api/Dockerfile`, `migrate` | — |
| `receiveflow-web` | `apps/web/Dockerfile`, `runtime` | `VITE_API_URL=https://receiveflow.dk/api` |

For each image, the job:
1. builds it for `linux/amd64` into the runner's Docker only;
2. checks its start command and user (`node dist/server.js` and `prisma
   migrate deploy`, both as `node`). For the web image, it checks that the
   bundle contains `https://receiveflow.dk/api` and that Nginx forwards
   `/api/`;
3. scans it with Trivy, which fails on any HIGH or CRITICAL vulnerability
   with a fix available. The API and web images are scanned strictly, with no
   exceptions. The migration image is scanned with the same flags into a JSON
   report, printed in full and kept as the `trivy-migrate-report` artifact
   (30 days) even if a later step fails; `.github/scripts/trivy-exception-policy.mjs`
   then checks that the report is of this image (its Docker image ID) and
   fails on every finding except two time-limited exceptions (CVE-2026-40345
   in deepmerge-ts 7.1.5, CVE-2026-121707 in effect 3.20.0, valid through
   2027-01-17), listed in `.github/trivy/migrate-exceptions.json`. See
   [the security risk assessment](security-risk-assessment.md).

It starts only after the three other jobs pass.

## Publishing

1. **Guard:** fails unless the run is on `refs/heads/main` and the confirm
   field is exactly `publish`. The input reaches the script as an environment
   variable, never as script text.
2. **CI:** the whole of `ci.yml`, for this commit.
3. **Publish** (once per image):
   1. builds without the CI cache, so nothing a pull request wrote can reach
      a published image;
   2. pushes `ghcr.io/<owner>/receiveflow-<name>:sha-<commit>`. There is no
      `latest` and no branch tag; tags can move, digests can't;
   3. attaches BuildKit provenance (`mode=max`) and an SBOM;
   4. scans **the pushed digest** with Trivy, with the same rules as CI: the
      API and web images strictly, the migration image through the exception
      policy, which also checks that the report is of the pushed digest; its
      report is kept as `trivy-migrate-report-pushed` (90 days);
   5. adds a signed GitHub provenance attestation (public repositories; see
      "Limits");
   6. saves the digest for the next job.
4. **Record:** writes three lines, checks each digest's format and that the
   names are exactly `API_IMAGE`, `WEB_IMAGE` and `MIGRATE_IMAGE` (the order
   of `.env.production.example`), and shows them in the run summary.
   They're also kept as the artifact `image-digests-<commit>` for 90 days.
   For example:

   ```sh
   API_IMAGE=ghcr.io/mandeep-hub/receiveflow-api@sha256:<64 hex>
   WEB_IMAGE=ghcr.io/mandeep-hub/receiveflow-web@sha256:<64 hex>
   MIGRATE_IMAGE=ghcr.io/mandeep-hub/receiveflow-migrate@sha256:<64 hex>
   ```

If a scan fails after the push, the image stays in GHCR, but no line is
recorded. **Deploy only digests from a run whose "Record the digests" job
succeeded.**

## Permissions

Both workflows start from `permissions: {}`. Each job gets only:

| Job | Permissions |
|---|---|
| every CI job; publishing's `ci` stage | `contents: read` |
| `guard`, `record` | none |
| `publish` | `contents: read`; `packages: write` (push the three packages); `id-token: write` and `attestations: write` (the signed attestation) |

**Hardening in both workflows:**
- The registry login uses the job's own `GITHUB_TOKEN`. There is no stored
  secret and no personal token.
- Every checkout uses `persist-credentials: false`.
- There is no `pull_request_target` trigger.
- Every action is pinned to a full commit SHA, with the version in a comment.
- Every downloaded tool is checked against a pinned SHA-256.
- `apps/api/test/unit/workflows.test.ts` checks all of the above, and the
  separation of CI and publishing.

## Setting up GHCR (once, after the first publish)

The first push creates the three packages under your account. Then, for each
of `receiveflow-api`, `receiveflow-web` and `receiveflow-migrate`, open
GitHub → your profile → Packages → the package → Package settings:

1. **Visibility: Private.** Change it if it isn't.
2. **Repository:** connected to `mandeep-hub/receiveflow`. The image's
   `org.opencontainers.image.source` label does this; connect it by hand if
   not.
3. **Manage Actions access:** only `mandeep-hub/receiveflow`, role **Write**.
4. Nobody else under "Manage access", except the read-only account whose token
   the VM uses (production-deployment.md, "Images by digest", step 3).

## Limits

- **Required reviewer for publishing: not configured.** According to GitHub's
  documentation (check it against your current plan), deployment protection
  rules such as required reviewers are free only on public repositories. On
  private repositories they need GitHub Enterprise. The decision was to use one only
  if it costs nothing, so the workflow has no `environment:`, and the manual
  start, the `main`-only guard and the typed confirmation are the controls.
  If the repository is public, you can add one at no cost:
  1. create the environment `ghcr-publish` (Settings → Environments) with
     yourself as required reviewer, and "Prevent self-review" off, since you
     are the only reviewer;
  2. add `environment: ghcr-publish` to the `publish` job.
- **Signed provenance attestation:** made only when the repository is public
  (`github.event.repository.private` is false). In private repositories it
  needs GitHub Enterprise Cloud. Every image still carries BuildKit's
  provenance and SBOM. The run summary says when the signed attestation was
  skipped.
- **Platform:** images are built for `linux/amd64` only. Before the first
  deployment, check the VM: `uname -m` must print `x86_64`. If it prints
  `aarch64`, change `platforms` in both workflows to `linux/arm64`. The pinned
  base, Caddy and PostgreSQL images are multi-platform indexes, so they
  resolve on either.
- **Vulnerability gate:** a new fixable HIGH or CRITICAL vulnerability in a
  base image fails CI until the base image is updated (below). That is
  intended.
- **Dockerfile misconfiguration scanning** (Trivy's `config` scanner) isn't
  enabled. It would flag that the web image's Nginx master process runs as
  root, which needs a separate decision.

## Updating pinned versions

| What | Where | How |
|---|---|---|
| GitHub Actions | `uses: owner/action@<sha> # vX.Y.Z` | Dependabot opens weekly pull requests. Check the release notes before merging |
| actionlint, zizmor, Trivy | the install steps in `ci.yml` and `publish.yml` | New version in the URL; SHA-256 from the release's checksum file, compared with the asset digest GitHub shows on the release |
| Node.js base image | `NODE_IMAGE` in both Dockerfiles, and `NODE_VERSION` in `ci.yml` | Same version everywhere (a unit test checks); digest of the multi-platform index from Docker Hub |
| Nginx base image | `NGINX_IMAGE` in `apps/web/Dockerfile` | Current stable `x.y.z-alpine`, by digest |
| PostgreSQL in CI | the `api` job's service image | Must equal `POSTGRES_IMAGE` in `.env.production.example` (a unit test checks) |

**Pinned now** (checked on 2026-12-18):

| Item | Version | Pin |
|---|---|---|
| actions/checkout | v7.0.1 | `3d3c42e5…` |
| actions/setup-node | v7.2.0 | `8fccf151…` |
| actions/upload-artifact | v7.0.2 | `cf430e03…` |
| actions/download-artifact | v8.0.2 | `9000827c…` |
| actions/attest-build-provenance | v4.2.2 | `4d101475…` |
| docker/setup-buildx-action | v4.4.1 | `f87e5991…` |
| docker/login-action | v4.8.0 | `8aa5831f…` |
| docker/build-push-action | v7.4.0 | `c3c9e263…` |
| actionlint | 1.7.12 | SHA-256 `8aca8db9…` |
| zizmor | 1.33.1 | SHA-256 `3e6a301c…` |
| Trivy | 0.77.0 | SHA-256 `c9504e6f…` |
| node | 22.24.0-bookworm-slim | `sha256:bb1bfa8e…` |
| nginx | 1.30.9-alpine | `sha256:83cc137b…` |
