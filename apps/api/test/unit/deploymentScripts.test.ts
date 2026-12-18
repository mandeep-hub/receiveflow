// Runs the production host scripts for real, against stand-ins: no Docker,
// no database, no change to this machine's firewall.
//   - guarded-entrypoint.sh, with a fake docker-entrypoint.sh;
//   - receiveflow-volumes.sh, with a fake `docker` and `id` on PATH;
//   - receiveflow-metadata-firewall.sh, inside throwaway user and network
//     namespaces (skipped where unshare or nft aren't available).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPOSITORY_ROOT } from "../permissionManifest.ts";

const GUARD = path.join(REPOSITORY_ROOT, "deploy/postgres/guarded-entrypoint.sh");
const VOLUMES = path.join(REPOSITORY_ROOT, "deploy/host/receiveflow-volumes.sh");
const FIREWALL = path.join(REPOSITORY_ROOT, "deploy/host/receiveflow-metadata-firewall.sh");
const MARKER = "receiveflow-initialize-new-database";

function scratch(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(path.join(tmpdir(), "receiveflow-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function executable(file: string, body: string) {
  writeFileSync(file, `#!/bin/sh\n${body}`);
  chmodSync(file, 0o755);
}

function run(command: string, args: string[], env: Record<string, string>, input = "") {
  const result = spawnSync(command, args, { env: { ...env }, input, encoding: "utf8" });
  return { status: result.status, out: result.stdout + result.stderr };
}

// --- The database volume guard ------------------------------------------------------

function guardFixture(t: { after(fn: () => void): void }) {
  const dir = scratch(t);
  const bin = path.join(dir, "bin");
  const volume = path.join(dir, "volume");
  mkdirSync(bin);
  mkdirSync(volume);
  executable(path.join(bin, "docker-entrypoint.sh"), 'echo "POSTGRES STARTED: $*"\n');
  const start = (pgdata = path.join(volume, "pgdata")) =>
    run("sh", [GUARD, "postgres", "-c", "max_connections=50"], {
      PATH: `${bin}:/usr/bin:/bin`,
      PGDATA: pgdata,
      RECEIVEFLOW_DB_VOLUME: volume,
    });
  return { volume, start };
}

test("the db guard starts PostgreSQL when the volume holds a database", (t) => {
  const { volume, start } = guardFixture(t);
  mkdirSync(path.join(volume, "pgdata"));
  writeFileSync(path.join(volume, "pgdata", "PG_VERSION"), "16\n");

  const result = start();
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /POSTGRES STARTED: postgres -c max_connections=50/);
});

test("the db guard refuses an empty volume without the marker: no new, empty database", (t) => {
  const { start } = guardFixture(t);

  const result = start();
  assert.equal(result.status, 1);
  assert.match(result.out, /REFUSING TO START: the database volume holds no database/);
  assert.doesNotMatch(result.out, /POSTGRES STARTED/);
});

test("the db guard initializes once when the marker is present, and removes the marker", (t) => {
  const { volume, start } = guardFixture(t);
  writeFileSync(path.join(volume, MARKER), "");

  const first = start();
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /creating a NEW, EMPTY database/);
  assert.ok(!existsSync(path.join(volume, MARKER)), "the marker works once");

  // Initialization didn't happen (the fake starts nothing): the next start refuses.
  assert.equal(start().status, 1);
});

test("the db guard refuses a damaged data directory and a PGDATA outside the volume", (t) => {
  const { volume, start } = guardFixture(t);
  mkdirSync(path.join(volume, "pgdata"));
  writeFileSync(path.join(volume, "pgdata", "postgresql.conf"), "");
  writeFileSync(path.join(volume, MARKER), "");

  // Even with the marker: initializing would fail on a non-empty directory.
  const refused = start();
  assert.equal(refused.status, 1);
  assert.match(refused.out, /is not empty but holds no PG_VERSION/);
  assert.doesNotMatch(refused.out, /POSTGRES STARTED/);
  assert.ok(existsSync(path.join(volume, MARKER)), "the marker is kept");

  const outside = start(volume);
  assert.equal(outside.status, 1);
  assert.match(outside.out, /must be a subdirectory/);
});

// --- Volume creation and checks ---------------------------------------------------------

// A fake docker CLI that keeps volumes as directories.
const FAKE_DOCKER = `
store="$FAKE_DOCKER_STORE"
[ "$1" = volume ] || { echo "fake docker: unsupported: $*" >&2; exit 99; }
shift
case "$1" in
  create)
    shift; label=""
    while [ $# -gt 1 ]; do
      case "$1" in
        --label) label=\${2#org.receiveflow.volume=}; shift 2 ;;
        --driver) shift 2 ;;
        *) echo "fake docker: unsupported option $1" >&2; exit 99 ;;
      esac
    done
    mkdir -p "$store/$1/_data"
    printf '%s' "$label" >"$store/$1/label"
    count=$(ls "$store" | wc -l)
    echo "2026-12-18T10:00:0$count+01:00" >"$store/$1/created"
    echo "$1" ;;
  inspect)
    shift; format=""
    [ "$1" = --format ] && { format=$2; shift 2; }
    [ -d "$store/$1" ] || { echo "Error: no such volume: $1" >&2; exit 1; }
    case "$format" in
      *Driver*) echo "local|$store/$1/_data|$(cat "$store/$1/created")|$(cat "$store/$1/label")" ;;
      *) echo "$1" ;;
    esac ;;
  *) echo "fake docker: unsupported: volume $*" >&2; exit 99 ;;
esac
`;

function volumesFixture(t: { after(fn: () => void): void }) {
  const dir = scratch(t);
  const bin = path.join(dir, "bin");
  const store = path.join(dir, "volumes");
  const state = path.join(dir, "etc");
  mkdirSync(bin);
  mkdirSync(store);
  executable(path.join(bin, "docker"), FAKE_DOCKER);
  executable(path.join(bin, "id"), "echo 0\n");
  const volumes = (command: string, input = "") =>
    run("sh", [VOLUMES, command], {
      PATH: `${bin}:/usr/bin:/bin`,
      FAKE_DOCKER_STORE: store,
      RECEIVEFLOW_STATE_DIR: state,
    }, input);
  const data = (name: string) => path.join(store, name, "_data");
  return { store, state, data, volumes };
}

test("create makes the three labelled volumes once, arms the new database and records them", (t) => {
  const { state, data, volumes } = volumesFixture(t);

  const created = volumes("create");
  assert.equal(created.status, 0, created.out);
  assert.match(created.out, /NEW {3}receiveflow-prod-pgdata: empty; db will create a NEW, EMPTY database/);
  assert.match(created.out, /NEW {3}receiveflow-prod-caddy-data: no certificates yet/);
  assert.match(created.out, /OK {4}receiveflow-prod-caddy-config/);
  assert.ok(existsSync(path.join(data("receiveflow-prod-pgdata"), MARKER)));

  const record = readFileSync(path.join(state, "volumes.created"), "utf8");
  for (const name of ["receiveflow-prod-pgdata", "receiveflow-prod-caddy-data", "receiveflow-prod-caddy-config"]) {
    assert.match(record, new RegExp(`^${name} 2026-`, "m"));
  }

  const again = volumes("create");
  assert.equal(again.status, 1);
  assert.match(again.out, /REFUSED: volumes were already created/);
});

test("create refuses when a volume already exists, and creates nothing", (t) => {
  const { store, volumes } = volumesFixture(t);
  mkdirSync(path.join(store, "receiveflow-prod-caddy-data", "_data"), { recursive: true });

  const result = volumes("create");
  assert.equal(result.status, 1);
  assert.match(result.out, /REFUSED: volume receiveflow-prod-caddy-data already exists/);
  assert.ok(!existsSync(path.join(store, "receiveflow-prod-pgdata")));
});

test("check passes once the database exists, and fails for a missing, unlabelled or replaced volume", (t) => {
  const { store, data, volumes } = volumesFixture(t);
  assert.equal(volumes("create").status, 0);
  rmSync(path.join(data("receiveflow-prod-pgdata"), MARKER));
  mkdirSync(path.join(data("receiveflow-prod-pgdata"), "pgdata"));
  writeFileSync(path.join(data("receiveflow-prod-pgdata"), "pgdata", "PG_VERSION"), "16\n");
  mkdirSync(path.join(data("receiveflow-prod-caddy-data"), "caddy", "certificates"), { recursive: true });

  const healthy = volumes("check");
  assert.equal(healthy.status, 0, healthy.out);
  assert.match(healthy.out, /OK {4}receiveflow-prod-pgdata: database present \(PostgreSQL 16\)/);
  assert.match(healthy.out, /OK {4}receiveflow-prod-caddy-data: certificates present/);

  // Lost.
  rmSync(path.join(store, "receiveflow-prod-pgdata"), { recursive: true });
  const missing = volumes("check");
  assert.equal(missing.status, 1);
  assert.match(missing.out, /FAIL {2}receiveflow-prod-pgdata is missing/);

  // Recreated by hand: `docker volume create receiveflow-prod-pgdata`.
  mkdirSync(data("receiveflow-prod-pgdata"), { recursive: true });
  writeFileSync(path.join(store, "receiveflow-prod-pgdata", "label"), "");
  writeFileSync(path.join(store, "receiveflow-prod-pgdata", "created"), "2026-12-19T08:00:00+01:00\n");
  const unlabelled = volumes("check");
  assert.equal(unlabelled.status, 1);
  assert.match(unlabelled.out, /was not created by receiveflow-volumes\.sh/);
  assert.match(unlabelled.out, /holds no database and no marker; db will refuse to start/);

  // Recreated with the right label: the creation time gives it away.
  writeFileSync(path.join(store, "receiveflow-prod-pgdata", "label"), "pgdata");
  const replaced = volumes("check");
  assert.equal(replaced.status, 1);
  assert.match(replaced.out, /it was deleted and replaced/);
});

test("arm-new-database needs the typed confirmation and an empty volume", (t) => {
  const { data, volumes } = volumesFixture(t);
  assert.equal(volumes("create").status, 0);
  const marker = path.join(data("receiveflow-prod-pgdata"), MARKER);
  rmSync(marker);

  const unconfirmed = volumes("arm-new-database", "yes\n");
  assert.equal(unconfirmed.status, 1);
  assert.match(unconfirmed.out, /not confirmed; nothing was changed/);
  assert.ok(!existsSync(marker));

  const armed = volumes("arm-new-database", "create an empty database\n");
  assert.equal(armed.status, 0, armed.out);
  assert.ok(existsSync(marker));

  rmSync(marker);
  mkdirSync(path.join(data("receiveflow-prod-pgdata"), "pgdata"));
  writeFileSync(path.join(data("receiveflow-prod-pgdata"), "pgdata", "PG_VERSION"), "16\n");
  const full = volumes("arm-new-database", "create an empty database\n");
  assert.equal(full.status, 1);
  assert.match(full.out, /REFUSED: receiveflow-prod-pgdata is not empty/);
  assert.ok(!existsSync(marker));
});

test("recreate replaces only a volume that is gone, arms a new database volume and updates the record", (t) => {
  const { store, state, data, volumes } = volumesFixture(t);
  assert.equal(volumes("create").status, 0);
  const record = () => readFileSync(path.join(state, "volumes.created"), "utf8");
  const before = record();

  rmSync(path.join(store, "receiveflow-prod-pgdata"), { recursive: true });
  const env = {
    PATH: `${path.join(path.dirname(store), "bin")}:/usr/bin:/bin`,
    FAKE_DOCKER_STORE: store,
    RECEIVEFLOW_STATE_DIR: state,
  };
  const unconfirmed = run("sh", [VOLUMES, "recreate", "receiveflow-prod-pgdata"], env, "yes\n");
  assert.equal(unconfirmed.status, 1);
  assert.ok(!existsSync(path.join(store, "receiveflow-prod-pgdata")));

  const recreated = run("sh", [VOLUMES, "recreate", "receiveflow-prod-pgdata"], env, "recreate receiveflow-prod-pgdata\n");
  assert.equal(recreated.status, 0, recreated.out);
  assert.ok(existsSync(path.join(data("receiveflow-prod-pgdata"), MARKER)));
  assert.notEqual(record(), before);
  assert.equal(record().match(/^receiveflow-prod-pgdata /gm)?.length, 1);
  assert.match(record(), /^receiveflow-prod-caddy-data /m);
  assert.equal(volumes("check").status, 0, "the recreated volume is accepted");

  const again = run("sh", [VOLUMES, "recreate", "receiveflow-prod-pgdata"], env, "recreate receiveflow-prod-pgdata\n");
  assert.equal(again.status, 1);
  assert.match(again.out, /REFUSED: receiveflow-prod-pgdata exists/);
});

// --- The metadata firewall, in throwaway namespaces ------------------------------------------

const namespacesWork =
  spawnSync("unshare", ["-rn", "nft", "list", "ruleset"], { encoding: "utf8" }).status === 0 &&
  spawnSync("unshare", ["-rn", "ip", "link"], { encoding: "utf8" }).status === 0;
const skipNamespaces = namespacesWork ? false : "needs unshare -rn with nft and ip";

const inNamespace = (script: string) =>
  run("unshare", ["-rn", "--kill-child", "sh", "-c", script], { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", FIREWALL });

test("the firewall script loads its table atomically, idempotently, and removes it", { skip: skipNamespaces }, () => {
  const result = inNamespace(`
    set -e
    sh "$FIREWALL" --check && echo "UNEXPECTED: loaded before start" || true
    sh "$FIREWALL"
    sh "$FIREWALL"
    echo "tables: $(nft list tables | grep -c receiveflow_metadata)"
    sh "$FIREWALL" --check
    nft list chain inet receiveflow_metadata forward
    sh "$FIREWALL" --remove
    sh "$FIREWALL" --check || echo "check after remove: failed as expected"
  `);

  assert.equal(result.status, 0, result.out);
  assert.doesNotMatch(result.out, /UNEXPECTED/);
  assert.match(result.out, /tables: 1/);
  assert.match(result.out, /rules loaded/);
  assert.match(result.out, /hook forward priority filter - 10; policy accept;/);
  assert.match(result.out, /check after remove: failed as expected/);
});

test("forwarded (container) traffic to the metadata addresses is dropped; the host's own is not", { skip: skipNamespaces }, () => {
  // Three namespaces: a "container" routed through this "host" to a server
  // holding both Azure addresses, plus a third address that stays reachable.
  const result = inNamespace(String.raw`
    set -u
    unshare -n sleep 20 & C=$!
    unshare -n sleep 20 & M=$!
    sleep 0.3
    inC() { nsenter -t $C -n "$@"; }; inM() { nsenter -t $M -n "$@"; }
    ip link set lo up
    ip link add vc type veth peer name eth0 netns $C
    ip link add vm type veth peer name eth0 netns $M
    ip addr add 172.30.0.1/24 dev vc; ip link set vc up
    ip addr add 10.9.0.1/24 dev vm; ip link set vm up
    echo 1 > /proc/sys/net/ipv4/ip_forward
    inC ip link set lo up; inC ip addr add 172.30.0.2/24 dev eth0; inC ip link set eth0 up; inC ip route add default via 172.30.0.1
    inM ip link set lo up; inM ip addr add 10.9.0.2/24 dev eth0; inM ip link set eth0 up; inM ip route add default via 10.9.0.1
    inM ip addr add 169.254.169.254/32 dev lo; inM ip addr add 168.63.129.16/32 dev lo
    ip route add 169.254.169.254/32 via 10.9.0.2; ip route add 168.63.129.16/32 via 10.9.0.2
    reach() { if "$@" >/dev/null 2>&1; then echo reachable; else echo blocked; fi; }
    sh "$FIREWALL" >/dev/null
    for target in 169.254.169.254 168.63.129.16; do
      echo "container $target $(reach inC ping -c1 -W1 $target)"
      echo "host $target $(reach ping -c1 -W1 $target)"
    done
    echo "container other $(reach inC ping -c1 -W1 10.9.0.2)"
    kill $C $M
  `);

  if (/Operation not permitted|ping: socket/.test(result.out)) return; // ping can't run here
  assert.match(result.out, /^container 169\.254\.169\.254 blocked$/m, result.out);
  assert.match(result.out, /^host 169\.254\.169\.254 reachable$/m, result.out);
  assert.match(result.out, /^container 168\.63\.129\.16 blocked$/m, result.out);
  assert.match(result.out, /^host 168\.63\.129\.16 reachable$/m, result.out);
  assert.match(result.out, /^container other reachable$/m, result.out);
});
