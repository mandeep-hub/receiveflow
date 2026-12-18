# Security risk assessment: migration image

Two HIGH findings remain in the `receiveflow-migrate` image (the `migrate`
stage of `apps/api/Dockerfile`, Prisma CLI 7.9.1). Both come from exact
dependency pins in Prisma 7.9.1. They are covered by a formal, time-limited
exception that applies to the migration image only. They are **not hidden**:
Trivy still reports them, and every CI and publish run shows them as
temporarily accepted risks.

- **Assessed:** 2026-12-18
- **Status:** formal exception approved (see [Decision](#decision))
- **Exception valid until:** 2027-01-17 inclusive (UTC); scans fail from
  2027-01-18

Labels used below:

- **[Verified]**: checked in this repository, in the installed packages or in a
  CI run.
- **[Assumption]**: believed true but not proven.

## Summary

| | deepmerge-ts 7.1.5 | effect 3.20.0 |
|---|---|---|
| Advisory | CVE-2026-40345 / GHSA-ggr8-5vv4-36mx, CVSS 4.0 8.2, CWE-674 | CVE-2026-121707 / GHSA-7589-6fvf-x4pw, CVSS 4.0 8.7, CWE-1333 |
| Fixed in | 8.0.0 | 3.22.1 |
| Impact type | Availability only: stack exhaustion crashes the process | Availability only: regex backtracking blocks the event loop |
| Vulnerable code runs during migrations? | **Yes**, but only on our own configuration object | **No**: the vulnerable schema type is never built |
| Untrusted input reaches it? | **No** | **No** |
| Residual risk | Low | Very low |

## Decision

**Formal, time-limited exception**, approved 2026-12-18 by the project owner.

| Vulnerability | Package | Installed version | Severity |
|---|---|---|---|
| CVE-2026-40345 | deepmerge-ts | 7.1.5 | HIGH |
| CVE-2026-121707 | effect | 3.20.0 | HIGH |

- **Reason:** the residual risk is low (deepmerge-ts) and very low (effect),
  for the reasons below, and neither can be fixed while Prisma stays at 7.9.1
  without dependency overrides.
- **Scope:** the migration image only, in CI (`ci.yml`) and in publishing
  (`publish.yml`, which scans the exact pushed digest). The API and web images
  are scanned exactly as before, with `--exit-code 1` and no exceptions.
- **Expiry:** valid through **2027-01-17** inclusive (UTC). From 2027-01-18
  neither finding is accepted and the migration image scan fails. Renewing it
  means a reviewed change to the policy file, its tests and this document; the
  policy refuses an exception lasting more than 30 days after its approval.
- **Recorded in:** `.github/trivy/migrate-exceptions.json` (the four fields
  above and the dates), applied by `.github/scripts/trivy-exception-policy.mjs`.
- **Not suppressed:** no `.trivyignore`, VEX statement, severity change or
  `--ignore-*` flag. Trivy runs with the same flags as for the other images;
  the policy judges its JSON report. The full report is printed in the job log
  and kept as an artifact (`trivy-migrate-report`, 30 days, in CI;
  `trivy-migrate-report-pushed`, 90 days, in publishing). Each accepted
  finding is shown as a warning: "Temporarily accepted risk until 2027-01-17".
- **Image identity:** the policy only accepts a report of exactly the
  expected image. In CI, Trivy's `Metadata.ImageID` must equal the Docker
  image ID of `receiveflow-migrate:ci`; in publishing, `Metadata.RepoDigests`
  must be exactly the pushed `<image>@sha256:<digest>`. A missing or different
  digest fails.
- **Fails closed:** the migration image scan fails on any other HIGH or
  CRITICAL finding (also in `deepmerge-ts` or `effect`); on a different
  installed version, vulnerability ID or severity; when an accepted finding
  disappears or appears more than once; on an unreadable report or one of
  another image or digest; and after the expiry date. If Trivy writes no JSON
  report, the scan step fails; once it has, the report is uploaded even if
  printing the table or the policy fails.
- No dependency overrides or resolutions are added, and Prisma stays at 7.9.1.

**Removal conditions.** Remove both exceptions (the policy file entries, the
policy steps and this section) as soon as a Prisma release fixes them, or
earlier if the policy reports an exception as unmatched. Before 2027-01-17,
review this assessment against [When to revisit](#when-to-revisit) and either
renew it with new dates or replace it with a fix.

## Deployment context

1. **[Verified]** `migrate` is a one-off Compose job:
   - profile `ops`, `restart: "no"`;
   - started by hand, with `docker compose … run --rm migrate`, during
     deployment (`docs/production-deployment.md`) and restore
     (`deploy/host/receiveflow-restore.sh`);
   - it is not a long-running service and has no listening port.
2. **[Verified]** The image runs `prisma migrate deploy` as user `node`. It
   contains no npm, npx or `mysql2`. Production references it by digest
   (`MIGRATE_IMAGE=…@sha256:…`).
3. **[Verified]** Its inputs are fixed in the image or set by the operator:
   - `prisma.config.ts`, `prisma/schema.prisma` and `prisma/migrations/*` are
     copied in at build time;
   - its only runtime setting is `DATABASE_URL`, for role `receiveflow_owner`,
     built from `.env.production`;
   - **no user, HTTP or API input reaches it.**
4. Network:
   - **[Verified]** The container is attached only to `data`
     (`receiveflow-prod-data`, `internal: true`), which it shares with
     PostgreSQL. Docker's internal networks have no route to the internet.
   - **[Verified]** `deploy/host/receiveflow-network-check.sh` checks that
     `migrate` can reach PostgreSQL. It does **not** test that `migrate` has no
     internet access; that is only tested for `web`, `api` and `db`.
   - So internet isolation for `migrate` is **[Verified] in the configuration
     and an [Assumption] at runtime**.
5. **[Verified]** Container hardening:
   - `cap_drop: ALL`, `no-new-privileges:true`;
   - limits of 1 CPU and 512 MB of memory;
   - `/tmp` on tmpfs.

   It is **not** `read_only` and has no `pids` limit.
6. **[Verified]** CI run `50329947173` (commit `43bb2db`): the built image ran
   its own `prisma migrate deploy` against a disposable PostgreSQL 16, and the
   checks for that and for the image contents passed.

## Finding 1: deepmerge-ts 7.1.5 (CVE-2026-40345)

**1. What is vulnerable.** `deepmerge`, `deepmergeCustom`, `deepmergeInto` and
`deepmergeIntoCustom` don't track objects they have already visited. If two
inputs contain self-references at the same property path, recursion continues
until `RangeError: Maximum call stack size exceeded`. The advisory notes that
plain JSON cannot create such a recursive structure.

**2. Exercised during migrations?** **Yes. [Verified]**

- `@prisma/config` (`dist/index.js`, `loadConfigTsOrJs`) passes `deepmerge` to
  `c12` 3.3.4 as its `merger`.
- `c12` always calls it once (`dist/index.mjs`:
  `_merger(overrides, main, rc, packageJson, defaultConfig)`), where `main` is
  the object exported by `prisma.config.ts`.
- `@prisma/config` disables the other sources (`rcFile`, `packageJson`,
  `extend`, `giget`, `dotenv`), so those inputs are empty.
- Module tracing showed `deepmerge-ts` is loaded at CLI start-up.

**3. Untrusted input.** **None. [Verified]** The only merged value is our own
`prisma.config.ts`: a flat literal with `schema`, `migrations.path` and
`datasource.url`, and no self-references. `env("DATABASE_URL")` produces a
plain string, which cannot form a cycle. To create a recursive structure, an
attacker would have to change that file, which means changing code in the
image. That is already arbitrary code execution, a bigger compromise than this
flaw.

**4. Network.** The flaw is not network-reachable. The container is only on the
internal `data` network (see [Deployment context](#deployment-context), item 4).

**5. Other controls.**

- Images are digest-pinned and built only by CI from reviewed commits.
- The job is short-lived, runs by hand, and is not restarted.
- Non-root user, all capabilities dropped, CPU and memory limits.

**6. Residual risk: low.** The worst case is that a migration run crashes
before it changes the database. The operator sees the failure, and nothing is
left partly applied, because the crash would happen while the configuration is
loading.

## Finding 2: effect 3.20.0 (CVE-2026-121707)

**1. What is vulnerable.** A `Schema.TemplateLiteral` schema with two or more
`Schema.String` parts compiles to a regular expression with cubic
backtracking. Decoding a non-matching untrusted string can block the event
loop. This affects `Schema.decodeUnknown*` and `Schema.is` on such schemas.

**2. Exercised during migrations?** **No. [Verified]**

- `@prisma/config` decodes its configuration with
  `Schema.decodeUnknownEither`, but only uses `Struct`, `String`,
  `NonEmptyString`, `Boolean`, `Array`, `NullOr`, `Any`, `optional` and
  `mutable`. It never uses `TemplateLiteral`.
- `prisma/build/cli.js` bundles its own copy of Effect's Schema code. In that
  bundle the `TemplateLiteral` constructor is called only inside the library's
  own `TemplateLiteralParser`, and nothing calls that.

So no vulnerable schema is ever built, and the vulnerable regex is never
compiled. The package is loaded at start-up, but the vulnerable function never
runs.

**3. Untrusted input.** None: the only data decoded is our own configuration
(see Finding 1).

**4. Network.** Same as Finding 1.

**5. Other controls.** Same as Finding 1. In addition, a blocked event loop in
a one-off job only stalls that run; the operator would stop it.

**6. Residual risk: very low.** Reaching the flaw would require a Prisma code
path that doesn't exist in 7.9.1.

**[Verified]** The bundled copy inside `cli.js` isn't seen by Trivy, and
upgrading `node_modules/effect` wouldn't replace it. Only a Prisma release can
change it.

## Why they can't be fixed now

Both versions are exact pins in Prisma 7.9.1: `@prisma/config` pins
`deepmerge-ts` 7.1.5 and `effect` 3.20.0, and `prisma` pins `effect` 3.20.0.
Fixing them would require either a Yarn override or a Prisma upgrade. Overrides
are ruled out, and Prisma stays at 7.9.1.

**[Verified, from npm metadata]** Prisma 7.10.1 pins `deepmerge-ts` 8.0.2,
which fixes Finding 1, but still pins `effect` 3.20.0. Upgrading Prisma alone
would not clear Finding 2 today.

## Operational consequence

With the exception in place, the `Image migrate` CI job and publishing pass as
long as the report holds exactly the two accepted findings. From 2027-01-18,
or on any other finding, they fail again: `publish.yml` runs `ci.yml` as its
first stage, so **image publishing is blocked** until the exception is renewed
or the findings are fixed.

## When to revisit

Review this assessment before the exception expires (it is valid through
2027-01-17), or earlier if any of these happens:

- A Prisma release pins `effect` 3.22.1 or later, or `deepmerge-ts` 8.0.0 or
  later. Watch Dependabot and npm.
- New advisories, or changed severity or details, for either package. In
  particular, any report of a vulnerable `TemplateLiteral` path in
  `@prisma/config` or the Prisma CLI.
- `prisma.config.ts` starts reading external input: other env-based config,
  `extends` or remote config, `rcFile` or `package.json` config.
- The `migrate` image gets a new use: long-running, exposed on a network,
  attached to a network other than `data`, or used to run Prisma Studio or
  other CLI commands.
- A change to the container hardening, such as removing `cap_drop`, the limits
  or the non-root user.

## Suggested improvements (not yet applied)

1. Add a check to `deploy/host/receiveflow-network-check.sh` that `migrate` has
   **no** internet access, matching the existing checks for `web`, `api` and
   `db`. This would turn the runtime part of
   [Deployment context](#deployment-context) item 4 into a verified fact.
2. Consider `read_only: true` and a `pids` limit for the `migrate` service, as
   `db-roles` already has.
