// Static checks of apps/api/Dockerfile: which stage provides which packages,
// and that the two final images keep their users and commands. No Docker.
//
// TypeScript must reach the build stage (it compiles the API) but not the
// runtime image: Yarn 1 installs the devDependency typescript even with
// --production, because @prisma/client declares it as an optional peer, and
// TypeScript 7 ships a native Go compiler that image scanners flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPOSITORY_ROOT } from "../permissionManifest.ts";

type Instruction = { op: string; args: string };
type Stage = { name: string; from: string; instructions: Instruction[] };

function parseStages(text: string): Stage[] {
  const stages: Stage[] = [];
  const lines = text
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

  for (const line of lines) {
    const [op, ...rest] = line.split(/\s+/);
    const args = rest.join(" ");
    const from = /^(\S+)\s+AS\s+(\S+)$/i.exec(args);

    if (op.toUpperCase() === "FROM" && from) {
      stages.push({ name: from[2], from: from[1], instructions: [] });
    } else if (stages.length > 0) {
      stages.at(-1)!.instructions.push({ op: op.toUpperCase(), args });
    }
  }

  return stages;
}

const stages = parseStages(readFileSync(path.join(REPOSITORY_ROOT, "apps/api/Dockerfile"), "utf8"));
const stage = (name: string) => {
  const found = stages.find((candidate) => candidate.name === name);
  assert.ok(found, `stage ${name} exists`);
  return found;
};
const runs = (name: string) => stage(name).instructions.filter((i) => i.op === "RUN").map((i) => i.args);
const REMOVES_TYPESCRIPT = /rm -rf node_modules\/typescript node_modules\/@typescript(\s|$)/;

test("the stages and what each is built on are unchanged", () => {
  assert.deepEqual(
    stages.map((s) => [s.name, s.from]),
    [
      ["os", "${NODE_IMAGE}"],
      ["base", "os"],
      ["root-deps", "base"],
      ["api-deps", "base"],
      ["api-prod-deps", "base"],
      ["build", "root-deps"],
      ["migrate", "root-deps"],
      ["runtime", "os"],
    ],
  );
});

test("api-prod-deps removes typescript and @typescript in the same step as the production install", () => {
  const [install, ...others] = runs("api-prod-deps");

  assert.equal(others.length, 0, "a single RUN in api-prod-deps");
  assert.match(install, /yarn install --frozen-lockfile --production /);
  assert.match(install, REMOVES_TYPESCRIPT);
  assert.ok(
    install.indexOf("yarn cache clean") < install.search(REMOVES_TYPESCRIPT),
    "removed after the install and cache cleanup",
  );
});

test("root-deps removes mysql2 in the same step as the root install, so the migrate image never contains it", () => {
  const install = runs("root-deps").filter((args) => args.includes("yarn install"));

  assert.equal(install.length, 1, "a single install step in root-deps");
  assert.match(install[0], /yarn install --frozen-lockfile --non-interactive /);
  assert.match(install[0], /rm -rf node_modules\/mysql2$/);
  assert.ok(install[0].indexOf("yarn cache clean") < install[0].indexOf("rm -rf node_modules/mysql2"));
  assert.equal(stage("migrate").from, "root-deps");
  assert.deepEqual(
    stages.filter((s) => runs(s.name).some((args) => args.includes("mysql2"))).map((s) => s.name),
    ["root-deps"],
    "only root-deps touches mysql2",
  );
});

test("the runtime image takes its node_modules from api-prod-deps, so without TypeScript", () => {
  const copies = stage("runtime").instructions.filter((i) => i.op === "COPY").map((i) => i.args);

  assert.ok(copies.includes("--from=api-prod-deps /app/apps/api/node_modules ./node_modules"));
  assert.ok(!copies.some((args) => /--from=(api-deps|root-deps|build) \S*node_modules/.test(args)));
});

test("the build stage still compiles with TypeScript, from api-deps", () => {
  const build = stage("build").instructions;
  const devDependencies = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, "apps/api/package.json"), "utf8"))
    .devDependencies as Record<string, string>;

  assert.ok(devDependencies.typescript, "typescript is an API devDependency");
  assert.match(runs("api-deps").join("\n"), /yarn install --frozen-lockfile --non-interactive/);
  assert.doesNotMatch(runs("api-deps").join("\n"), /--production/);
  assert.ok(build.some((i) => i.op === "COPY" && i.args === "--from=api-deps /app/apps/api/node_modules apps/api/node_modules"));
  assert.ok(!build.some((i) => i.op === "COPY" && i.args.includes("--from=api-prod-deps")));
  assert.ok(build.some((i) => i.op === "RUN" && i.args === "cd apps/api && yarn build"));
});

test("only api-prod-deps removes TypeScript", () => {
  const removing = stages.filter((s) => runs(s.name).some((args) => /node_modules\/(typescript|@typescript)/.test(args)));

  assert.deepEqual(removing.map((s) => s.name), ["api-prod-deps"]);
});

test("the runtime and migrate images keep their users, commands and settings", () => {
  const settings = (name: string) =>
    stage(name)
      .instructions.filter((i) => ["USER", "CMD", "ENTRYPOINT", "HEALTHCHECK", "EXPOSE", "ENV", "WORKDIR"].includes(i.op))
      .map((i) => `${i.op} ${i.args}`);

  assert.deepEqual(settings("runtime"), [
    "WORKDIR /app/apps/api",
    "ENV PORT=3000",
    "USER node",
    "EXPOSE 3000",
    "HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD [\"node\", \"-e\", \"fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))\"]",
    'CMD ["node", "dist/server.js"]',
  ]);
  assert.deepEqual(settings("migrate"), ["USER node", 'CMD ["node_modules/.bin/prisma", "migrate", "deploy"]']);
});
