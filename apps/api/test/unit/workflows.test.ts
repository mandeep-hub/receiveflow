// Static checks of the GitHub Actions workflows (.github/workflows): CI never
// pushes, publishing is manual, main-only and confirmed, permissions are
// minimal, actions and tools are pinned, the database tests run the app as
// receiveflow_app, and the recorded digests are exactly the three image
// variables of .env.production.example. No network, no Docker.
//
// The YAML parser is js-yaml 4, a devDependency of apps/api (as in
// productionConfig.test.ts). It reads YAML 1.2, so the key "on" stays a string.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { REPOSITORY_ROOT } from "../permissionManifest.ts";

const read = (file: string) => readFileSync(path.join(REPOSITORY_ROOT, file), "utf8");
// From apps/api/node_modules: js-yaml is an exact devDependency of the API
// project. It has no bundled types, hence require and this one-method type.
const yaml = createRequire(import.meta.url)("js-yaml") as {
  load(text: string): unknown;
};

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string>; if?: string; id?: string };
type Job = {
  name?: string;
  if?: string;
  env?: Record<string, string>;
  needs?: string | string[];
  uses?: string;
  permissions?: Record<string, string>;
  services?: Record<string, { image: string; env: Record<string, string>; ports: string[]; options: string }>;
  strategy?: { matrix: { include: Record<string, string>[] } };
  steps?: Step[];
  "timeout-minutes"?: number;
  "continue-on-error"?: unknown;
};
type Workflow = { on: Record<string, unknown>; permissions: unknown; jobs: Record<string, Job>; env?: Record<string, string> };

const CI_FILE = ".github/workflows/ci.yml";
const PUBLISH_FILE = ".github/workflows/publish.yml";
const ci = yaml.load(read(CI_FILE)) as Workflow;
const publish = yaml.load(read(PUBLISH_FILE)) as Workflow;
const workflows: Record<string, Workflow> = { [CI_FILE]: ci, [PUBLISH_FILE]: publish };

const stepsOf = (workflow: Workflow) => Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
const runOf = (job: Job) => (job.steps ?? []).map((step) => step.run ?? "").join("\n");
const envExample = new Map<string, string>(
  read(".env.production.example")
    .split("\n")
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
);

// --- Triggers and separation --------------------------------------------------------------------

test("CI runs on pull requests, pushes to main and as publish.yml's first stage; nothing else", () => {
  assert.deepEqual(Object.keys(ci.on).sort(), ["pull_request", "push", "workflow_call"]);
  assert.deepEqual(ci.on.push, { branches: ["main"] });
});

test("publishing is only started by hand, with a required confirmation", () => {
  assert.deepEqual(Object.keys(publish.on), ["workflow_dispatch"]);
  const inputs = (publish.on.workflow_dispatch as { inputs: Record<string, { required: boolean; type: string }> }).inputs;
  assert.deepEqual(Object.keys(inputs), ["confirm"]);
  assert.equal(inputs.confirm.required, true);
  assert.equal(inputs.confirm.type, "string");
});

test("the guard fails unless the run is on main and confirmed with 'publish'; everything else waits for it", () => {
  const guard = publish.jobs.guard;
  const step = guard.steps![0];
  assert.equal(step.env?.CONFIRM, "${{ inputs.confirm }}", "the input reaches the script as data, never pasted into it");
  assert.ok(!step.run!.includes("${{"), "no expression inside the script");
  assert.match(step.run!, /if \[ "\$GITHUB_REF" != "refs\/heads\/main" \]; then[\s\S]*?exit 1/);
  assert.match(step.run!, /if \[ "\$CONFIRM" != "publish" \]; then[\s\S]*?exit 1/);
  assert.equal(guard.if, undefined, "the guard fails visibly instead of being skipped");
  assert.deepEqual(guard.permissions, {});

  assert.equal(publish.jobs.ci.needs, "guard");
  assert.equal(publish.jobs.ci.uses, "./.github/workflows/ci.yml");
  assert.equal(publish.jobs.publish.needs, "ci");
  assert.equal(publish.jobs.record.needs, "publish");
  assert.deepEqual(Object.keys(publish.jobs).sort(), ["ci", "guard", "publish", "record"]);
});

test("CI never pushes an image and never logs in to a registry", () => {
  for (const step of stepsOf(ci)) {
    assert.ok(!step.uses?.startsWith("docker/login-action"), "no registry login in CI");
    if (step.uses?.startsWith("docker/build-push-action")) {
      assert.equal(step.with?.push, false);
      assert.equal(step.with?.load, true);
    }
    assert.doesNotMatch(step.run ?? "", /docker (image )?push|docker login|ghcr\.io/);
  }
  for (const job of Object.values(ci.jobs)) {
    assert.deepEqual(job.permissions, { contents: "read" }, String(job.name));
  }
});

// --- Permissions and hardening -------------------------------------------------------------------

test("no default permissions; each job has only what it needs", () => {
  assert.deepEqual(ci.permissions, {});
  assert.deepEqual(publish.permissions, {});
  assert.deepEqual(publish.jobs.guard.permissions, {});
  assert.deepEqual(publish.jobs.ci.permissions, { contents: "read" });
  assert.deepEqual(publish.jobs.publish.permissions, {
    contents: "read",
    packages: "write",
    "id-token": "write",
    attestations: "write",
  });
  assert.deepEqual(publish.jobs.record.permissions, {});
});

test("no pull_request_target, no stored secrets beyond GITHUB_TOKEN, no continue-on-error", () => {
  for (const [file, workflow] of Object.entries(workflows)) {
    const text = read(file);
    assert.ok(!("pull_request_target" in workflow.on), file);
    const secrets = [...new Set(text.match(/secrets\.[A-Za-z_]+/g) ?? [])];
    assert.deepEqual(secrets.filter((name) => name !== "secrets.GITHUB_TOKEN"), [], file);
    assert.doesNotMatch(text, /continue-on-error/, file);
    assert.doesNotMatch(text, /set -x|bash -x/, file);
  }
  const logins = stepsOf(publish).filter((step) => step.uses?.startsWith("docker/login-action"));
  assert.equal(logins.length, 1);
  assert.equal(logins[0].with?.password, "${{ secrets.GITHUB_TOKEN }}");
});

test("every checkout leaves no credentials behind", () => {
  for (const [file, workflow] of Object.entries(workflows)) {
    const checkouts = stepsOf(workflow).filter((step) => step.uses?.startsWith("actions/checkout@"));
    assert.ok(checkouts.length > 0, file);
    for (const step of checkouts) assert.equal(step.with?.["persist-credentials"], false, file);
  }
});

test("every action is pinned to a full commit SHA with its version noted; the only local reference is ci.yml", () => {
  for (const file of [CI_FILE, PUBLISH_FILE]) {
    for (const line of read(file).split("\n").filter((line) => /^\s*(- )?uses:/.test(line))) {
      const local = /uses: \.\/\.github\/workflows\/ci\.yml(\s|$)/.test(line);
      assert.ok(local || /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line), `${file}: ${line.trim()}`);
    }
  }
});

test("every downloaded tool is checked against a pinned SHA-256 before use", () => {
  for (const file of [CI_FILE, PUBLISH_FILE]) {
    for (const step of stepsOf(workflows[file]).filter((step) => /curl /.test(step.run ?? ""))) {
      const downloads = [...step.run!.matchAll(/curl -sSfL -o (\S+) \\\n\s+https:\/\/github\.com\/\S+\/releases\/download\/v[\d.]+\/\S+/g)];
      assert.ok(downloads.length > 0, String(step.name));
      for (const [, output = ""] of downloads) {
        assert.match(step.run!, new RegExp(`echo "[0-9a-f]{64}  ${output.replace(".", "\\.")}" \\| sha256sum -c -`), `${step.name}: ${output}`);
      }
      assert.match(step.run!, /^set -euo pipefail$/m, String(step.name));
    }
  }
});

test("matrix values and step outputs reach scripts through env, never pasted into them", () => {
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const step of stepsOf(workflow)) {
      assert.doesNotMatch(step.run ?? "", /\$\{\{/, `${file}: ${step.name}`);
    }
  }
});

// --- The database tests ------------------------------------------------------------------------------

test("the CI PostgreSQL is the production image, starts receiveflow_test, and is ready only once really running", () => {
  const service = ci.jobs.api.services!.postgres;
  assert.equal(service.image, envExample.get("POSTGRES_IMAGE"));
  assert.equal(service.env.POSTGRES_USER, "postgres");
  assert.equal(service.env.POSTGRES_DB, "receiveflow_test");
  assert.deepEqual(service.ports, ["127.0.0.1:5432:5432"], "loopback only");
  assert.match(service.options, /--health-cmd "pg_isready -h 127\.0\.0\.1 -U postgres -d receiveflow_test"/);
});

test("database preparation: roles.sql as postgres, migrations and grants.sql as receiveflow_owner, the app as receiveflow_app", () => {
  const step = ci.jobs.api.steps!.find((step) => step.run?.includes("roles.sql"))!;
  const run = step.run!;
  assert.match(run, /^set -euo pipefail$/m);
  const commands = run.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  assert.doesNotMatch(commands, /GITHUB_ENV|GITHUB_OUTPUT|tee |> *[^&/ ]*\.env\b/, "passwords are never written anywhere");

  // Passwords: generated here, masked before any use.
  const mask = run.indexOf('echo "::add-mask::$owner_password"');
  assert.ok(mask > 0 && run.indexOf('echo "::add-mask::$app_password"') > 0);
  assert.ok(mask < run.indexOf("owner_url="), "masked before use");
  assert.match(run, /owner_password=\$\(openssl rand -hex 32\)/);
  assert.match(run, /app_password=\$\(openssl rand -hex 32\)/);

  // 1. roles.sql, as the superuser from the maintenance database, passwords by
  //    environment (\getenv), never on a command line.
  assert.match(
    run,
    /RECEIVEFLOW_OWNER_PASSWORD="\$owner_password" RECEIVEFLOW_APP_PASSWORD="\$app_password" \\\n\s*PGPASSWORD="\$SUPERUSER_PASSWORD" \\\n\s+psql -X -h localhost -U postgres -d postgres -v ON_ERROR_STOP=1 \\\n\s+-v dbname=receiveflow_test -f deploy\/postgres\/roles\.sql/,
  );
  assert.doesNotMatch(run, /-v (owner|app)_password=/);
  // 2. migrations as receiveflow_owner.
  assert.match(run, /owner_url="postgresql:\/\/receiveflow_owner:\$\{owner_password\}@localhost:5432\/receiveflow_test"/);
  assert.match(run, /DATABASE_URL="\$owner_url" node_modules\/\.bin\/prisma migrate deploy/);
  // 3. grants.sql as receiveflow_owner.
  assert.match(run, /PGPASSWORD="\$owner_password" \\\n\s+psql -X -h localhost -U receiveflow_owner -d receiveflow_test -v ON_ERROR_STOP=1 \\\n\s+-f deploy\/postgres\/grants\.sql/);
  // 4. fixtures as receiveflow_owner, the app as receiveflow_app, no fallback.
  assert.match(run, /app_url="postgresql:\/\/receiveflow_app:\$\{app_password\}@localhost:5432\/receiveflow_test"/);
  assert.match(
    run,
    /env -u DATABASE_URL \\\n\s+TEST_DATABASE_URL="\$owner_url" \\\n\s+TEST_APP_DATABASE_URL="\$app_url" \\\n\s+TEST_REQUIRE_APP_ROLE=1 \\\n\s+yarn test/,
  );
  const order = ["roles.sql", "prisma migrate deploy", "grants.sql", "yarn test"].map((text) => run.indexOf(text));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));

  assert.equal(step.env?.SUPERUSER_PASSWORD, ci.jobs.api.services!.postgres.env.POSTGRES_PASSWORD);
  assert.equal(ci.jobs.api.env, undefined);
  assert.equal(ci.env?.DATABASE_URL, undefined, "no DATABASE_URL anywhere around the tests");
});

test("the test scripts' .env.test exists on CI (empty), and the unit tests run before the database tests", () => {
  const steps = ci.jobs.api.steps!;
  const at = (pattern: RegExp) => steps.findIndex((step) => pattern.test(step.run ?? ""));
  assert.ok(at(/install -m 600 \/dev\/null apps\/api\/\.env\.test/) >= 0);
  assert.ok(at(/install -m 600 \/dev\/null apps\/api\/\.env\.test/) < at(/test:unit/));
  assert.ok(at(/test:unit/) < at(/roles\.sql/));
  assert.ok(at(/prisma generate/) < at(/tsc --noEmit/));
  assert.doesNotMatch(runOf(ci.jobs.api), /apps\/web/, "the API job installs only the root and apps/api");
  const api = JSON.parse(read("apps/api/package.json")) as { devDependencies: Record<string, string> };
  assert.equal(api.devDependencies["js-yaml"], "4.3.2", "the YAML parser the configuration tests use, pinned exactly");
});

// --- Images -------------------------------------------------------------------------------------------

const IMAGES = [
  { name: "api", dockerfile: "apps/api/Dockerfile", target: "runtime", "build-args": "" },
  { name: "migrate", dockerfile: "apps/api/Dockerfile", target: "migrate", "build-args": "" },
  { name: "web", dockerfile: "apps/web/Dockerfile", target: "runtime", "build-args": "VITE_API_URL=https://receiveflow.dk/api" },
];

test("CI and publishing build the same three images, the web one for https://receiveflow.dk/api", () => {
  assert.deepEqual(ci.jobs.images.strategy!.matrix.include, IMAGES);
  assert.deepEqual(publish.jobs.publish.strategy!.matrix.include, IMAGES);
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const step of stepsOf(workflow).filter((step) => step.uses?.startsWith("docker/build-push-action"))) {
      assert.equal(step.with?.context, ".", file);
      assert.equal(step.with?.file, "${{ matrix.dockerfile }}", file);
      assert.equal(step.with?.target, "${{ matrix.target }}", file);
      assert.equal(step.with?.["build-args"], "${{ matrix.build-args }}", file);
      assert.equal(step.with?.platforms, "linux/amd64", file);
    }
  }
  assert.equal(ci.jobs.web.steps!.find((step) => step.name === "Production build")!.env?.VITE_API_URL, "https://receiveflow.dk/api");
  for (const target of ["runtime", "migrate"]) {
    assert.match(read("apps/api/Dockerfile"), new RegExp(`^FROM .* AS ${target}$`, "m"));
  }
  assert.match(read("apps/web/Dockerfile"), /^FROM .* AS runtime$/m);
  assert.match(read("apps/web/Dockerfile"), /^ARG VITE_API_URL$/m);
});

test("published images are tagged only with the commit, scanned by digest, and built without the CI cache", () => {
  const build = publish.jobs.publish.steps!.find((step) => step.id === "build")!;
  assert.equal(build.with?.push, true);
  assert.equal(build.with?.tags, "${{ steps.image.outputs.name }}:sha-${{ github.sha }}");
  assert.equal(build.with?.["cache-from"], undefined);
  assert.equal(build.with?.["cache-to"], undefined);
  assert.equal(build.with?.provenance, "mode=max");
  assert.equal(build.with?.sbom, true);
  assert.doesNotMatch(read(PUBLISH_FILE), /:latest|:main\b/);
  const scan = publish.jobs.publish.steps!.find((step) => step.name === "Scan exactly the pushed digest")!;
  assert.match(scan.run!, /"\$IMAGE@\$DIGEST"/);
  assert.equal(scan.env?.DIGEST, "${{ steps.build.outputs.digest }}");
  const attest = publish.jobs.publish.steps!.find((step) => step.uses?.startsWith("actions/attest-build-provenance"))!;
  assert.equal(attest.with?.["subject-digest"], "${{ steps.build.outputs.digest }}");
  assert.equal(attest.with?.["push-to-registry"], true);
  const steps = publish.jobs.publish.steps!.map((step) => step.name ?? step.uses ?? "");
  assert.ok(steps.indexOf("Scan exactly the pushed digest") < steps.indexOf("Save the digest for the record job"), "only scanned digests are recorded");
});

test("the recorded lines are exactly the three image variables of .env.production.example, by digest", () => {
  const ghcrVariables = [...envExample].filter(([, value]) => value.startsWith("ghcr.io/")).map(([key]) => key);
  assert.deepEqual(ghcrVariables, ["API_IMAGE", "WEB_IMAGE", "MIGRATE_IMAGE"]);
  for (const key of ghcrVariables) {
    const name = key.replace(/_IMAGE$/, "").toLowerCase();
    assert.equal(envExample.get(key), `ghcr.io/<github-owner>/receiveflow-${name}@sha256:<digest>`);
  }

  const run = publish.jobs.record.steps!.find((step) => step.name === "Write and check the .env.production lines")!.run!;
  // The loop's order and the generated names follow the example file.
  const loop = /for name in ([a-z ]+); do/.exec(run)![1].split(" ");
  assert.deepEqual(loop.map((name) => `${name.toUpperCase()}_IMAGE`), ghcrVariables);
  assert.match(run, /echo "\$\{name\^\^\}_IMAGE=ghcr\.io\/\$owner\/receiveflow-\$name@\$digest"/);
  assert.match(run, /\[\[ \$digest =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\]/);
  assert.match(run, /owner=\$\{GITHUB_REPOSITORY_OWNER,,\}/);
  assert.match(run, /"\$names" != "API_IMAGE MIGRATE_IMAGE WEB_IMAGE "/);
});

test("the built migrate image runs its own prisma migrate deploy against a throwaway PostgreSQL, before the scan", () => {
  const steps = ci.jobs.images.steps!;
  const at = (name: RegExp) => steps.findIndex((step) => name.test(step.name ?? ""));
  const contents = steps[at(/^Migrate image contents/)];
  const deploy = steps[at(/^Migrate image runs prisma migrate deploy/)];
  const commands = (deploy.run ?? "").split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

  for (const step of [contents, deploy]) {
    assert.equal(step.if, "matrix.name == 'migrate'", String(step.name));
    assert.match(step.run ?? "", /^set -euo pipefail$/m, String(step.name));
    assert.ok(steps.indexOf(step) < at(/^Vulnerability scan/), `${step.name} runs before the scan`);
  }

  // No mysql2 in the final image, and still Prisma 7.9.1; neither check has network access.
  assert.match(contents.run!, /docker run --rm --network none --entrypoint sh receiveflow-migrate:ci -c \\\n\s*'test ! -e \/app\/node_modules\/mysql2'/);
  assert.match(contents.run!, /grep -Eq '\^prisma \+: 7\\\.9\\\.1\$'/);
  assert.equal(JSON.parse(read("package.json")).devDependencies.prisma, "7.9.1");

  // The production PostgreSQL image, on an internal network, nothing published, removed afterwards.
  assert.equal(deploy.env?.POSTGRES_IMAGE, envExample.get("POSTGRES_IMAGE"));
  assert.match(commands, /docker network create --internal "\$net"/);
  assert.match(commands, /docker run -d --name "\$db" --network "\$net" \\\n\s*-e POSTGRES_USER=postgres -e POSTGRES_PASSWORD -e POSTGRES_DB=receiveflow/);
  assert.doesNotMatch(commands, /(\s-p\s|--publish|--network host|--privileged)/);
  assert.match(commands, /^trap cleanup EXIT$/m);
  assert.match(commands, /docker rm -f "\$db"/);
  assert.match(commands, /docker network rm "\$net"/);

  // Fresh, masked passwords, given only as environment variables.
  for (const name of ["superuser_password", "owner_password", "app_password"]) {
    assert.match(commands, new RegExp(`^${name}=\\$\\(openssl rand -hex 32\\)$`, "m"));
    const masked = commands.indexOf(`echo "::add-mask::$${name}"`);
    assert.ok(masked >= 0 && masked < commands.indexOf("docker network create"), `${name} masked before first use`);
  }
  assert.doesNotMatch(commands, /-e [A-Z_]*PASSWORD=/, "no password value on a docker command line");
  assert.doesNotMatch(commands, /GITHUB_ENV|GITHUB_OUTPUT|tee /);

  // roles.sql as postgres, then the image's unchanged command as receiveflow_owner, then every migration applied.
  const order = [
    /psql -X -h 127\.0\.0\.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -v dbname=receiveflow -f - \\\n\s*< deploy\/postgres\/roles\.sql/,
    /DATABASE_URL="postgresql:\/\/receiveflow_owner:\$owner_password@\$db:5432\/receiveflow" \\\n\s*docker run --rm --network "\$net" -e DATABASE_URL receiveflow-migrate:ci$/m,
    /FROM _prisma_migrations/,
    /\[ "\$applied" != "\$expected" \] \|\| \[ "\$unfinished" != 0 \]/,
  ];
  const positions = order.map((pattern) => commands.search(pattern));
  assert.ok(positions.every((position) => position >= 0), `all present: ${positions}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, "in this order");
  assert.doesNotMatch(commands, /receiveflow-migrate:ci [^\n]*(prisma|migrate|sh)/, "the image's own command, not an override");
});

// --- Vulnerability scans: strict for api and web, a time-limited policy for migrate -----------------

const STRICT_SCANS = {
  [CI_FILE]: {
    name: "Vulnerability scan (fails on HIGH or CRITICAL with a fix available)",
    run: 'trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed \\\n  --exit-code 1 --no-progress "receiveflow-$NAME:ci"\n',
    target: '"receiveflow-$NAME:ci"',
  },
  [PUBLISH_FILE]: {
    name: "Scan exactly the pushed digest",
    run:
      "set -euo pipefail\n" +
      "[[ $DIGEST =~ ^sha256:[0-9a-f]{64}$ ]] || { echo \"::error::no digest from the push: '$DIGEST'\"; exit 1; }\n" +
      'trivy image --platform linux/amd64 --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed \\\n  --exit-code 1 --no-progress "$IMAGE@$DIGEST"\n',
    target: '"$IMAGE@$DIGEST"',
  },
};
const scanJob = (file: string) => (file === CI_FILE ? ci.jobs.images : publish.jobs.publish);
// Steps that run after the JSON report was written, even if the table or policy step failed.
const AFTER_MIGRATE_SCAN = "always() && matrix.name == 'migrate' && steps.migrate-scan.outcome == 'success'";
const MIGRATE_ONLY = ["matrix.name == 'migrate'", AFTER_MIGRATE_SCAN];
const appliesTo = (step: Step, name: string) =>
  step.if === undefined || (step.if === "matrix.name != 'migrate'" ? name !== "migrate" : MIGRATE_ONLY.includes(step.if) ? name === "migrate" : (() => { throw new Error(`unexpected if: ${step.if}`); })());

test("the api and web images are scanned exactly as before: strict, --exit-code 1, no exceptions", () => {
  for (const [file, strict] of Object.entries(STRICT_SCANS)) {
    const job = scanJob(file);
    const step = job.steps!.find((s) => s.name === strict.name)!;
    assert.equal(step.if, "matrix.name != 'migrate'", file);
    assert.equal(step.run, strict.run, `${file}: the command is unchanged`);
    assert.deepEqual(job.strategy!.matrix.include.map((image) => image.name), ["api", "migrate", "web"], file);
    // Every image is scanned by exactly one trivy image step; api and web by the strict one.
    const scans = job.steps!.filter((s) => /trivy image /.test(s.run ?? ""));
    for (const image of ["api", "migrate", "web"]) {
      const applying = scans.filter((s) => appliesTo(s, image));
      assert.equal(applying.length, 1, `${file}: ${image}`);
      if (image !== "migrate") assert.equal(applying[0], step, `${file}: ${image}`);
    }
    // Only the migrate steps read the exceptions or let Trivy itself pass.
    for (const s of job.steps!.filter((s) => /--exit-code 0|trivy-exception-policy|migrate-exceptions|trivy-migrate/.test(`${s.run ?? ""} ${JSON.stringify(s.with ?? {})}`))) {
      assert.ok(MIGRATE_ONLY.includes(String(s.if)), `${file}: ${s.name}`);
    }
  }
});

test("the migrate image: same scan as JSON, printed in full, judged by the exception policy, report always kept", () => {
  for (const [file, retention] of [[CI_FILE, 30], [PUBLISH_FILE, 90]] as const) {
    const steps = scanJob(file).steps!;
    const scan = steps.find((s) => s.id === "migrate-scan")!;
    const table = steps.find((s) => /trivy convert/.test(s.run ?? ""))!;
    const policy = steps.find((s) => /trivy-exception-policy/.test(s.run ?? ""))!;
    const upload = steps.find((s) => s.uses?.startsWith("actions/upload-artifact") && s.with?.path === "trivy-migrate.json")!;
    const node = steps.find((s) => s.uses?.startsWith("actions/setup-node"))!;
    for (const s of [scan, table, node]) assert.equal(s.if, "matrix.name == 'migrate'", `${file}: ${s.name ?? s.uses}`);

    // JSON generation alone: same flags as the strict scan, and a missing or empty report fails the step.
    const target = STRICT_SCANS[file].target.replace(/[$"]/g, (c) => `\\${c}`);
    assert.match(scan.run!, /^set -euo pipefail$/m);
    assert.match(scan.run!, new RegExp(`trivy image (--platform linux/amd64 )?--scanners vuln --severity HIGH,CRITICAL --ignore-unfixed \\\\\\n\\s+--exit-code 0 --no-progress --format json --output trivy-migrate\\.json ${target.replace(/"/g, '"?').replace(/\\\$NAME/, "migrate")}$`, "m"), file);
    assert.match(scan.run!, /^test -s trivy-migrate\.json \|\| \{ echo "::error::Trivy wrote no JSON report"; exit 1; \}$/m, `${file}: missing JSON fails`);
    assert.doesNotMatch(scan.run!, /trivy convert/, `${file}: the table is a separate step`);
    assert.equal(table.run, "trivy convert --format table trivy-migrate.json", `${file}: the full table is printed`);

    // The policy and the upload run whenever the JSON exists, even if the table or policy step failed.
    assert.equal(policy.if, AFTER_MIGRATE_SCAN, file);
    assert.equal(upload.if, AFTER_MIGRATE_SCAN, file);
    assert.match(policy.run!, /^set -euo pipefail$/m);
    assert.match(policy.run!, /node \.github\/scripts\/trivy-exception-policy\.mjs --policy \.github\/trivy\/migrate-exceptions\.json \\\n\s+--report trivy-migrate\.json --today "\$\(date -u \+%F\)" \\\n\s+--image /);
    assert.equal(node.with?.["node-version"], "${{ env.NODE_VERSION }}");
    assert.equal(node.with?.["package-manager-cache"], false, `${file}: no cache in the scan job`);
    assert.equal(upload.with?.["if-no-files-found"], "error");
    assert.equal(upload.with?.["retention-days"], retention, file);

    const at = (s: Step) => steps.indexOf(s);
    assert.ok(at(node) < at(scan) && at(scan) < at(table) && at(table) < at(policy) && at(policy) < at(upload), `${file}: in order`);
  }

  // CI: the report must carry the Docker image ID of receiveflow-migrate:ci, read just before the scan.
  const ciSteps = ci.jobs.images.steps!;
  const ciScan = ciSteps.find((s) => s.id === "migrate-scan")!;
  const ciPolicy = ciSteps.find((s) => /trivy-exception-policy/.test(s.run ?? ""))!;
  assert.match(ciScan.run!, /^image_id=\$\(docker image inspect -f '\{\{\.Id\}\}' receiveflow-migrate:ci\)$/m);
  assert.ok(ciScan.run!.indexOf("image_id=") < ciScan.run!.indexOf("trivy image"), "image ID read before the scan");
  assert.match(ciScan.run!, /^echo "image-id=\$image_id" >> "\$GITHUB_OUTPUT"$/m);
  assert.equal(ciPolicy.env?.IMAGE_ID, "${{ steps.migrate-scan.outputs.image-id }}");
  assert.match(ciPolicy.run!, /--image receiveflow-migrate:ci --image-id "\$IMAGE_ID"$/m);

  // Publishing scans exactly the pushed digest, checks that digest in the report, and records it only after the policy passed.
  const steps = publish.jobs.publish.steps!;
  const scan = steps.find((s) => s.id === "migrate-scan")!;
  const policy = steps.find((s) => /trivy-exception-policy/.test(s.run ?? ""))!;
  for (const s of [scan, policy]) {
    assert.equal(s.env?.IMAGE, "${{ steps.image.outputs.name }}", String(s.name));
    assert.equal(s.env?.DIGEST, "${{ steps.build.outputs.digest }}", String(s.name));
  }
  assert.match(scan.run!, /\[\[ \$DIGEST =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\] \|\| \{/);
  assert.match(scan.run!, /--output trivy-migrate\.json "\$IMAGE@\$DIGEST"$/m);
  assert.match(policy.run!, /--image "\$IMAGE@\$DIGEST" --repo-digest "\$IMAGE@\$DIGEST"$/m);
  const policyAt = steps.indexOf(policy);
  const saveAt = steps.findIndex((s) => s.name === "Save the digest for the record job");
  assert.ok(policyAt < saveAt, "only a digest that passed the policy is recorded");
  assert.equal(steps[saveAt].if, undefined, "saving the digest runs only if every earlier step succeeded");
  assert.equal(new Set([ci, publish].map((w) => stepsOf(w).find((s) => s.with?.path === "trivy-migrate.json")!.with!.name)).size, 2, "distinct artifact names");
});

test("no blanket vulnerability suppression anywhere: no ignore files, VEX or skip flags", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(path.join(REPOSITORY_ROOT, dir), { withFileTypes: true })) {
      if (["node_modules", ".git", "dist", "generated"].includes(entry.name)) continue;
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(relative);
      else files.push(relative);
    }
  };
  walk(".");
  assert.deepEqual(files.filter((file) => /(^|\/)\.trivyignore|trivy\.ya?ml$|\.vex\.json$|openvex/i.test(file)), []);
  for (const file of [CI_FILE, PUBLISH_FILE]) {
    assert.doesNotMatch(read(file), /--ignorefile|--ignore-policy|--skip-(dirs|files|db-update)|--vex|--pkg-types|--severity (?!HIGH,CRITICAL )/, file);
    assert.equal(read(file).match(/trivy image /g)?.length, 2, `${file}: two scan commands`);
  }
});

// --- Pinned versions kept in step ----------------------------------------------------------------------

test("base images are pinned by digest, and CI uses the images' Node.js version", () => {
  const node = /^ARG NODE_IMAGE=node:(\d+\.\d+\.\d+)-bookworm-slim@sha256:[0-9a-f]{64}$/m;
  const apiNode = node.exec(read("apps/api/Dockerfile"));
  const webNode = node.exec(read("apps/web/Dockerfile"));
  assert.ok(apiNode && webNode);
  assert.equal(apiNode[0], webNode[0], "both Dockerfiles use the same Node.js image");
  assert.match(read("apps/web/Dockerfile"), /^ARG NGINX_IMAGE=nginx:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/m);
  assert.equal(ci.env?.NODE_VERSION, apiNode[1]);
  assert.equal(publish.env?.NODE_VERSION, apiNode[1], "publish.yml runs the exception policy on the same Node.js");
  for (const step of [...stepsOf(ci), ...stepsOf(publish)].filter((step) => step.uses?.startsWith("actions/setup-node"))) {
    assert.equal(step.with?.["node-version"], "${{ env.NODE_VERSION }}");
  }
});

test("every job has a timeout", () => {
  for (const [file, workflow] of Object.entries(workflows)) {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (job.uses) continue; // a reusable workflow's jobs carry their own
      assert.ok(typeof job["timeout-minutes"] === "number", `${file}: ${name}`);
    }
  }
});

test("Dependabot keeps the pinned actions current", () => {
  const config = yaml.load(read(".github/dependabot.yml")) as { version: number; updates: { "package-ecosystem": string; directory: string }[] };
  assert.equal(config.version, 2);
  assert.deepEqual(config.updates.map((update) => [update["package-ecosystem"], update.directory]), [["github-actions", "/"]]);
});
