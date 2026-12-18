// Runs the backup and restore scripts for real, against a fake `docker` and a
// fake `curl` that log every call: no Docker, no database, no Azure.
//
// The fake docker keeps a small model of the PostgreSQL cluster in a file,
// one "<database> <contents>" line each: CREATE DATABASE adds one ("restored"),
// ALTER DATABASE … RENAME renames one and fails like PostgreSQL if the source
// is missing or the target exists. "original" marks production's data. So the
// tests can check, after every failure and every recovery, which data is
// called receiveflow and that neither copy was lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GRANTS_SQL_PATH, REPOSITORY_ROOT, parsePermissionManifest } from "../permissionManifest.ts";

const BACKUP = path.join(REPOSITORY_ROOT, "deploy/host/receiveflow-backup.sh");
const RESTORE = path.join(REPOSITORY_ROOT, "deploy/host/receiveflow-restore.sh");
const TOKEN = "fake-access-token-must-never-reach-a-command-line";
const TABLES = parsePermissionManifest(readFileSync(GRANTS_SQL_PATH, "utf8")).map((row) => row.table);
const ENUMS = [...readFileSync(path.join(REPOSITORY_ROOT, "prisma/schema.prisma"), "utf8").matchAll(/^enum (\w+) \{/gm)].map(
  (match) => match[1],
);

// The database's schema objects, as the backup's catalog query reports them.
const OBJECTS = [
  ...TABLES.map((table) => `TABLE ${table}`),
  ...ENUMS.map((type) => `TYPE ${type}`),
  ...TABLES.map((table) => `CONSTRAINT ${table} ${table}_pkey`),
  "FK CONSTRAINT Receiving Receiving_purchaseOrderId_fkey",
  "FK CONSTRAINT Session Session_userId_fkey",
  "INDEX Session_expiresAt_idx",
  "INDEX User_email_key",
];

// pg_restore --list lines for those objects. withData: a TABLE DATA entry for
// every table; otherwise only for the migration history (all tables empty).
function tocFor(objects: string[], withData: boolean) {
  const lines = objects.map((object, index) => {
    const [, kind, name] = /^(FK CONSTRAINT|\w+) (.+)$/.exec(object)!;
    return `${200 + index}; 1259 ${16400 + index} ${kind} public ${name} receiveflow_owner`;
  });
  const data = (withData ? TABLES : ["_prisma_migrations"]).map(
    (table, index) => `${3400 + index}; 0 ${16390 + index} TABLE DATA public ${table} receiveflow_owner`,
  );
  return [";     Archive created at 2026-12-18 01:15:02 UTC", ...lines, ...data].join("\n");
}

const DUMP = Buffer.concat([Buffer.from("PGDMP"), Buffer.alloc(4096, 7)]);

// Logs its arguments, one per line, then "---". FAKE_FAIL_ON: fail a matching
// call before it does anything. FAKE_FAIL_AFTER: do it, then fail, as when
// the connection drops after the statement committed.
const FAKE_DOCKER = `#!/bin/bash
{ printf '%s\\n' "$@"; echo ---; } >>"$FAKE/docker.log"
ARGS="$*"
if [ -n "\${FAKE_FAIL_ON:-}" ] && grep -Eq -- "$FAKE_FAIL_ON" <<<"$ARGS"; then echo "fake failure" >&2; exit 1; fi
lost_reply() {
  if [ -n "\${FAKE_FAIL_AFTER:-}" ] && grep -Eq -- "$FAKE_FAIL_AFTER" <<<"$ARGS"; then
    echo "fake: connection lost after the statement ran" >&2; exit 1
  fi
}
dbs="$FAKE/databases"
case " $ARGS " in
  *" RENAME TO "*)
    from=$(sed -nE 's/.*ALTER DATABASE ([a-z0-9_]+) RENAME TO ([a-z0-9_]+).*/\\1/p' <<<"$ARGS")
    to=$(sed -nE 's/.*ALTER DATABASE ([a-z0-9_]+) RENAME TO ([a-z0-9_]+).*/\\2/p' <<<"$ARGS")
    grep -q "^$from " "$dbs" || { echo "ERROR: database \\"$from\\" does not exist" >&2; exit 1; }
    if grep -q "^$to " "$dbs"; then echo "ERROR: database \\"$to\\" already exists" >&2; exit 1; fi
    sed -i "s/^$from /$to /" "$dbs"
    lost_reply ;;
  *"CREATE DATABASE "*)
    echo "$(sed -nE 's/.*CREATE DATABASE ([a-z0-9_]+).*/\\1/p' <<<"$ARGS") restored" >>"$dbs"
    lost_reply ;;
  *" stop web api "*) rm -f "$FAKE/app-running"; lost_reply ;;
  *" up -d "*) touch "$FAKE/app-running"; lost_reply ;;
  *" ps --services "*) [ -f "$FAKE/app-running" ] && printf 'api\\nweb\\n' ;;
  *" pg_dump "*) [ -n "\${FAKE_DUMP_FAIL:-}" ] && exit 1; touch "$FAKE/dumped"; cat "$FAKE/dump.bin" ;;
  *" --list "*) cat >/dev/null; cat "$FAKE/toc.txt" ;;
  *"rf:objects"*) cat "$FAKE/objects.txt" ;;
  *"rf:backup-migrations"*)
    if [ -f "$FAKE/dumped" ] && [ -n "\${FAKE_MIGRATIONS_AFTER:-}" ]; then echo "$FAKE_MIGRATIONS_AFTER"
    else echo "\${FAKE_MIGRATIONS:-10 0 20261205120000_add_password_reset_tokens -}"; fi ;;
  *"rf:databases"*) cut -d ' ' -f 1 "$dbs" | sort ;;
  *"rf:list"*) sed 's/ .*/ 8 MB/' "$dbs" | sort ;;
  *"rf:tables"*) echo "\${FAKE_TABLES:-10}" ;;
  *"rf:migrations"*) echo "\${FAKE_RESTORED_MIGRATIONS:-10 0 -}" ;;
  *"rf:sessions"*) echo "\${FAKE_SESSIONS:-0}" ;;
  *"rf:owner"*) echo "\${FAKE_OWNER:-receiveflow_owner 0}" ;;
  *"rf:connect"*) printf '%s\\n' \${FAKE_CONNECT:-receiveflow} ;;
  *"rf:privileges"*) echo "\${FAKE_PRIVILEGES:-true false false}" ;;
  *"rf:report"*) echo "migration 20261205120000_add_password_reset_tokens"; echo "Receiving 0" ;;
  *"/auth/login"*) echo "\${FAKE_LOGIN:-401}" ;;
  *'DELETE FROM "Receiving"'*) [ -n "\${FAKE_DENY_DELETE:-}" ] && exit 1 ;;
  *) lost_reply ;;
esac
exit 0
`;

const FAKE_CURL = `#!/bin/bash
{ printf '%s\\n' "$@"; echo ---; } >>"$FAKE/curl.log"
if [[ " $* " == *169.254.169.254* ]]; then
  echo '{"access_token":"${TOKEN}","expires_in":"86399","token_type":"Bearer"}'
  exit 0
fi
out=""; while [ $# -gt 1 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -H) [[ $2 == @* ]] && cp "\${2#@}" "$FAKE/put-headers"; shift 2 ;;
    -T) cp "$2" "$FAKE/uploaded"; shift 2 ;;
    *) shift ;;
  esac
done
echo "$1" >>"$FAKE/put-urls"
codes=($(cat "$FAKE/put-codes")); count=$(cat "$FAKE/put-urls" | wc -l)
code=\${codes[$((count - 1))]:-201}
echo '<Error><Code>Test</Code></Error>' >"$out"
printf '%s' "$code"
`;

type Fixture = ReturnType<typeof fixture>;

function fixture(t: { after(fn: () => void): void }, options: { putCodes?: string; objects?: string[]; withData?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "receiveflow-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, "fake");
  const bin = path.join(dir, "bin");
  const deploy = path.join(dir, "deploy");
  for (const folder of [fake, bin, path.join(deploy, "deploy", "host")]) mkdirSync(folder, { recursive: true });
  const tool = (file: string, body: string) => {
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  };
  tool(path.join(bin, "docker"), FAKE_DOCKER);
  tool(path.join(bin, "curl"), FAKE_CURL);
  tool(path.join(bin, "id"), "#!/bin/sh\necho 0\n");
  tool(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  writeFileSync(path.join(fake, "dump.bin"), DUMP);
  writeFileSync(path.join(fake, "objects.txt"), `${(options.objects ?? OBJECTS).join("\n")}\n`);
  writeFileSync(path.join(fake, "toc.txt"), tocFor(OBJECTS, options.withData ?? false));
  writeFileSync(path.join(fake, "put-codes"), options.putCodes ?? "201");
  writeFileSync(path.join(fake, "databases"), "receiveflow original\n");
  writeFileSync(path.join(fake, "app-running"), "");
  writeFileSync(path.join(deploy, ".env.production"), "POSTGRES_IMAGE=postgres:16.16-trixie@sha256:abc\n");
  // Stand-ins for the sibling scripts the restore calls.
  tool(path.join(deploy, "deploy/host/receiveflow-volumes.sh"), `#!/bin/sh\necho "volumes $*" >>"${fake}/order.log"\n`);
  tool(path.join(deploy, "deploy/host/receiveflow-backup.sh"), `#!/bin/sh\necho "backup $*" >>"${fake}/order.log"\n`);
  const backups = path.join(dir, "backups");
  const state = path.join(dir, "state");
  const config = path.join(dir, "backup.env");
  writeFileSync(
    config,
    [
      "# test settings",
      "AZURE_STORAGE_ACCOUNT=receiveflowbackups",
      "AZURE_STORAGE_CONTAINER=receiveflow-backups",
      "AZURE_CLIENT_ID=",
      `DEPLOY_DIR=${deploy}`,
      `BACKUP_DIR=${backups}`,
      "LOCAL_KEEP=2",
    ].join("\n"),
  );
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    FAKE: fake,
    RECEIVEFLOW_BACKUP_CONFIG: config,
    RECEIVEFLOW_BACKUP_STATE_DIR: state,
    RECEIVEFLOW_BACKUP_RETRY_DELAY: "0",
  };
  const run = (script: string, args: string[], input = "", extra: Record<string, string> = {}) => {
    const result = spawnSync("bash", [script, ...args], { env: { ...env, ...extra }, input, encoding: "utf8" });
    return { status: result.status, out: result.stdout + result.stderr };
  };
  const read = (file: string) => (existsSync(path.join(fake, file)) ? readFileSync(path.join(fake, file), "utf8") : "");
  const calls = () => read("docker.log").split("---\n").filter(Boolean).map((call) => call.trimEnd().split("\n"));
  const steps = () => calls().map((call) => call.join(" "));
  const setToc = (toc: string) => writeFileSync(path.join(fake, "toc.txt"), toc);
  // The model cluster: database name -> "original" or "restored".
  const databases = () =>
    Object.fromEntries(read("databases").trim().split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
  const appRunning = () => existsSync(path.join(fake, "app-running"));
  const restoreId = () => readdirSync(state).map((name) => /^restore-(\d{14})\.log$/.exec(name)?.[1]).find(Boolean)!;
  const journal = () => readFileSync(path.join(state, `restore-${restoreId()}.log`), "utf8");
  return { dir, fake, deploy, backups, state, config, run, read, calls, steps, setToc, databases, appRunning, restoreId, journal };
}

const neverDropped = (f: Fixture) =>
  assert.ok(!f.steps().some((step) => /DROP\s+DATABASE|dropdb|--clean/i.test(step)), "no database is ever dropped");

function requiredList(script: string, name: "TABLES" | "TYPES") {
  return new RegExp(`^REQUIRED_${name}=\\((.+)\\)$`, "m").exec(readFileSync(script, "utf8"))?.[1].split(" ") ?? [];
}

// --- Lists kept in step with the schema ----------------------------------------------------------

test("both scripts require exactly the manifest's tables and the Prisma schema's enum types", () => {
  assert.equal(ENUMS.length, 3);
  for (const script of [BACKUP, RESTORE]) {
    assert.deepEqual([...requiredList(script, "TABLES")].sort(), [...TABLES].sort(), path.basename(script));
    assert.deepEqual([...requiredList(script, "TYPES")].sort(), [...ENUMS].sort(), path.basename(script));
  }
});

// --- Backup validation -------------------------------------------------------------------------------

test("a database whose tables are all empty backs up successfully", (t) => {
  const f = fixture(t, { withData: false });
  const result = f.run(BACKUP, ["run"]);

  assert.equal(result.status, 0, result.out);
  assert.match(result.out, new RegExp(`all ${OBJECTS.length} schema objects present; migration history included`));
  assert.match(result.out, /backup complete/);
  assert.ok(existsSync(path.join(f.fake, "uploaded")));
});

test("a database with data backs up the same way, as a normal backup with its migration history", (t) => {
  const f = fixture(t, { withData: true });
  const result = f.run(BACKUP, ["run"]);
  assert.equal(result.status, 0, result.out);

  const dump = f.calls().find((call) => call.includes("pg_dump"))!;
  assert.deepEqual(dump.slice(dump.indexOf("exec")), [
    "exec", "-T", "-u", "postgres", "db", "pg_dump", "-U", "receiveflow_owner", "-d", "receiveflow", "--format=custom",
  ]);
  const headers = f.read("put-headers");
  assert.match(headers, /^x-ms-meta-migrations: 10$/m);
  assert.match(headers, /^x-ms-meta-latest_migration: 20261205120000_add_password_reset_tokens$/m);
  assert.match(headers, /^x-ms-meta-backup_kind: normal$/m);
  assert.match(headers, /^x-ms-meta-unfinished_migrations: -$/m);
  const last = readFileSync(path.join(f.state, "backup-last-success"), "utf8");
  assert.match(last, /^migrations=10$/m);
  assert.match(last, /^latest_migration=20261205120000_add_password_reset_tokens$/m);
});

test("the upload is one create-only Put Blob with checksums, and the token never reaches a command line", (t) => {
  const f = fixture(t);
  const result = f.run(BACKUP, ["run"]);
  assert.equal(result.status, 0, result.out);

  const url = f.read("put-urls").trim();
  assert.match(url, /^https:\/\/receiveflowbackups\.blob\.core\.windows\.net\/receiveflow-backups\/daily\/\d{4}\/\d{2}\/receiveflow-\d{8}T\d{6}Z\.dump$/);
  assert.deepEqual(readFileSync(path.join(f.fake, "uploaded")), DUMP);
  const headers = f.read("put-headers");
  assert.match(headers, new RegExp(`^Authorization: Bearer ${TOKEN}$`, "m"));
  assert.match(headers, /^If-None-Match: \*$/m);
  assert.match(headers, /^x-ms-blob-type: BlockBlob$/m);
  assert.ok(headers.includes(`Content-MD5: ${createHash("md5").update(DUMP).digest("base64")}\n`));
  assert.ok(headers.includes(`x-ms-meta-sha256: ${createHash("sha256").update(DUMP).digest("hex")}\n`));
  assert.ok(!f.read("curl.log").includes(TOKEN));
  assert.ok(!result.out.includes(TOKEN));
  const local = readdirSync(f.backups).sort();
  assert.equal(local.length, 2);
  assert.equal(local[1], `${local[0]}.sha256`);
});

function assertNotUploaded(f: Fixture) {
  assert.equal(f.read("put-urls"), "", "nothing uploaded");
  assert.ok(!existsSync(path.join(f.state, "backup-last-success")));
  assert.deepEqual(existsSync(f.backups) ? readdirSync(f.backups) : [], [], "no partial file left behind");
}

test("no applied migrations: refused before dumping", (t) => {
  const f = fixture(t);
  const result = f.run(BACKUP, ["run"], "", { FAKE_MIGRATIONS: "0 0 - -" });
  assert.equal(result.status, 1);
  assert.match(result.out, /no applied migrations; nothing was uploaded/);
  assert.ok(!f.steps().some((step) => step.includes("pg_dump")));
  assertNotUploaded(f);
});

test("only unfinished migrations count: the query ignores migrations marked rolled back", () => {
  const source = readFileSync(BACKUP, "utf8");
  assert.match(source, /count\(\*\) FILTER \(WHERE finished_at IS NULL AND rolled_back_at IS NULL\)/);
  assert.match(source, /FILTER \(WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL\)/);
});

function assertEmergency(f: Fixture, result: { status: number | null; out: string }, unfinished: string) {
  assert.equal(result.status, 3, result.out);
  assert.match(result.out, /EMERGENCY BACKUP uploaded: receiveflow-backups\/emergency\/\d{4}\/\d{2}\/receiveflow-\d{8}T\d{6}Z-unfinished-migration\.dump/);
  assert.match(result.out, /It is NOT a normal backup/);
  assert.match(f.read("put-urls"), /\/receiveflow-backups\/emergency\/.+-unfinished-migration\.dump$/m);
  const headers = f.read("put-headers");
  assert.match(headers, /^x-ms-meta-backup_kind: emergency$/m);
  assert.match(headers, new RegExp(`^x-ms-meta-unfinished_migrations: ${unfinished}$`, "m"));
  assert.ok(!existsSync(path.join(f.state, "backup-last-success")), "an emergency backup doesn't count as a success");
  assert.match(readFileSync(path.join(f.state, "backup-last-emergency"), "utf8"), /^blob=receiveflow-backups\/emergency\//m);
  assert.ok(readdirSync(f.backups).some((name) => name.endsWith("-unfinished-migration.dump")), "the local copy is kept");
}

test("an unfinished migration gives an EMERGENCY backup: uploaded apart, marked, and not counted as a success", (t) => {
  const f = fixture(t);
  const name = "20261218090000_add_supplier_notes";
  const result = f.run(BACKUP, ["run"], "", { FAKE_MIGRATIONS: `9 1 20261205120000_add_password_reset_tokens ${name}` });
  assertEmergency(f, result, name);
  assert.match(result.out, new RegExp(`1 migration\\(s\\) started but never finished: ${name}`));
});

test("a migration history that changes while the dump runs also gives an EMERGENCY backup", (t) => {
  const f = fixture(t);
  const result = f.run(BACKUP, ["run"], "", {
    FAKE_MIGRATIONS_AFTER: "10 1 20261205120000_add_password_reset_tokens 20261218090000_add_supplier_notes",
  });
  assertEmergency(f, result, "20261218090000_add_supplier_notes");
  assert.match(result.out, /the migration history changed while the dump ran/);
});

test("status fails while the newest backup is an emergency one", (t) => {
  const f = fixture(t);
  assert.equal(f.run(BACKUP, ["run"]).status, 0);
  assert.equal(f.run(BACKUP, ["status"]).status, 0);
  writeFileSync(path.join(f.state, "backup-last-emergency"), `time=${new Date(Date.now() + 60_000).toISOString().replace(/\.\d+Z$/, "Z")}\nreason=x\n`);
  const result = f.run(BACKUP, ["status"]);
  assert.equal(result.status, 1);
  assert.match(result.out, /the newest backup is an EMERGENCY backup/);
});

test("a dump missing any of the database's schema objects is refused", (t) => {
  for (const missing of [
    "TABLE Receiving",
    "TYPE UserRole",
    "CONSTRAINT User User_pkey",
    "FK CONSTRAINT Session Session_userId_fkey",
    "INDEX Session_expiresAt_idx",
  ]) {
    const f = fixture(t);
    f.setToc(tocFor(OBJECTS.filter((object) => object !== missing), false));
    const result = f.run(BACKUP, ["run"]);
    assert.equal(result.status, 1, missing);
    assert.ok(result.out.includes(`the dump lacks ${missing}, which the database has`), result.out);
    assertNotUploaded(f);
  }
});

test("a dump without the migration history's data is refused", (t) => {
  const f = fixture(t);
  f.setToc(tocFor(OBJECTS, false).replace(/^.*TABLE DATA public _prisma_migrations .*$/m, ""));
  assert.match(f.run(BACKUP, ["run"]).out, /lacks the migration history's data; nothing was uploaded/);
  assertNotUploaded(f);
});

test("a database lacking an application table or enum is refused, even if the dump matches it", (t) => {
  const withoutTable = fixture(t, { objects: OBJECTS.filter((object) => object !== "TABLE Receiving") });
  assert.match(withoutTable.run(BACKUP, ["run"]).out, /the database has no table Receiving/);
  assertNotUploaded(withoutTable);

  const withoutEnum = fixture(t, { objects: OBJECTS.filter((object) => object !== "TYPE UserRole") });
  assert.match(withoutEnum.run(BACKUP, ["run"]).out, /the database has no enum type UserRole/);
});

test("a failed or tiny dump is never uploaded", (t) => {
  const failing = fixture(t);
  assert.match(failing.run(BACKUP, ["run"], "", { FAKE_DUMP_FAIL: "1" }).out, /pg_dump failed; nothing was uploaded/);
  assertNotUploaded(failing);

  const tiny = fixture(t);
  writeFileSync(path.join(tiny.fake, "dump.bin"), "PGDMP");
  assert.match(tiny.run(BACKUP, ["run"]).out, /the dump is only 5 bytes/);
  assertNotUploaded(tiny);
});

test("a refused upload fails loudly; a server error is retried; an existing blob is never overwritten", (t) => {
  const refused = fixture(t, { putCodes: "403" });
  assert.match(refused.run(BACKUP, ["run"]).out, /upload refused: HTTP 403/);
  assert.ok(!existsSync(path.join(refused.state, "backup-last-success")));

  const flaky = fixture(t, { putCodes: "503 201" });
  assert.equal(flaky.run(BACKUP, ["run"]).status, 0);
  assert.equal(flaky.read("put-urls").trim().split("\n").length, 2);

  const exists = fixture(t, { putCodes: "409" });
  assert.match(exists.run(BACKUP, ["run"]).out, /already exists; nothing was overwritten/);
});

test("a user-assigned identity's client ID is sent; settings are validated, never executed", (t) => {
  const f = fixture(t);
  const clientId = "0b6c5f4e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
  writeFileSync(f.config, readFileSync(f.config, "utf8").replace("AZURE_CLIENT_ID=", `AZURE_CLIENT_ID=${clientId}`));
  const result = f.run(BACKUP, ["run"]);
  assert.equal(result.status, 0, result.out);
  const imds = f.read("curl.log").split("---\n")[0].split("\n");
  assert.ok(imds.some((arg) => arg.endsWith(`&client_id=${clientId}`)));

  writeFileSync(f.config, "AZURE_STORAGE_ACCOUNT=$(touch /tmp/receiveflow-pwned)\n");
  assert.match(f.run(BACKUP, ["run"]).out, /AZURE_STORAGE_ACCOUNT must be/);
  writeFileSync(f.config, "PATH=/evil\n");
  assert.match(f.run(BACKUP, ["run"]).out, /unknown setting 'PATH'/);
  assert.match(f.run(BACKUP, ["run", "weekly"]).out, /prefix must be daily, manual or pre-restore/);
});

test("local copies are pruned to LOCAL_KEEP", (t) => {
  const f = fixture(t);
  mkdirSync(f.backups, { recursive: true });
  for (const old of ["20261201T011500Z", "20261202T011500Z", "20261203T011500Z"]) {
    writeFileSync(path.join(f.backups, `receiveflow-${old}.dump`), "old");
    writeFileSync(path.join(f.backups, `receiveflow-${old}.dump.sha256`), "old");
    spawnSync("touch", ["-d", `${old.slice(0, 4)}-${old.slice(4, 6)}-${old.slice(6, 8)}`, path.join(f.backups, `receiveflow-${old}.dump`)]);
  }
  const result = f.run(BACKUP, ["run"]);
  assert.equal(result.status, 0, result.out);
  const dumps = readdirSync(f.backups).filter((file) => file.endsWith(".dump")).sort();
  assert.equal(dumps.length, 2);
  assert.equal(dumps[0], "receiveflow-20261203T011500Z.dump");
});

test("status reports the last success and fails once it is 26 hours old", (t) => {
  const f = fixture(t);
  assert.equal(f.run(BACKUP, ["status"]).status, 1);
  mkdirSync(f.state, { recursive: true });
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  writeFileSync(path.join(f.state, "backup-last-success"), `time=${at(3)}\nblob=x\n`);
  assert.match(f.run(BACKUP, ["status"]).out, /^age_hours=3$/m);
  writeFileSync(path.join(f.state, "backup-last-success"), `time=${at(27)}\nblob=x\n`);
  const stale = f.run(BACKUP, ["status"]);
  assert.equal(stale.status, 1);
  assert.match(stale.out, /27 hours old/);
});

// --- Restore: verify and rehearse ----------------------------------------------------------------------

function dumpFile(f: Fixture, name = "receiveflow-20261218T011500Z.dump") {
  const file = path.join(f.dir, name);
  writeFileSync(file, DUMP);
  return { file, sha256: createHash("sha256").update(DUMP).digest("hex") };
}

test("verify accepts a dump of empty tables, and checks tables, keys, enums and the migration history", (t) => {
  const f = fixture(t);
  const { file, sha256 } = dumpFile(f);
  const ok = f.run(RESTORE, ["verify", file, sha256]);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /10 tables, their primary keys and 3 enum types defined; migration history included/);
  for (const flag of ["--network", "none", "--read-only", "--cap-drop", "ALL", "--pull", "never"]) {
    assert.ok(f.calls()[0].includes(flag), flag);
  }

  for (const [missing, message] of [
    ["TABLE Receiving", /doesn't define table Receiving/],
    ["CONSTRAINT Receiving Receiving_pkey", /lacks the primary key of Receiving/],
    ["TYPE PurchaseOrderStatus", /doesn't define enum type PurchaseOrderStatus/],
  ] as const) {
    f.setToc(tocFor(OBJECTS.filter((object) => object !== missing), false));
    const result = f.run(RESTORE, ["verify", file, sha256]);
    assert.equal(result.status, 1, missing);
    assert.match(result.out, message);
  }
  f.setToc(tocFor(OBJECTS, false).replace(/^.*TABLE DATA public _prisma_migrations .*$/m, ""));
  assert.match(f.run(RESTORE, ["verify", file, sha256]).out, /lacks the migration history's data/);
  assert.match(f.run(RESTORE, ["verify", file, "0".repeat(64)]).out, /checksum mismatch/);
});

test("verify points out an emergency backup by its name", (t) => {
  const f = fixture(t);
  const { file, sha256 } = dumpFile(f, "receiveflow-20261218T011500Z-unfinished-migration.dump");
  const result = f.run(RESTORE, ["verify", file, sha256]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /WARNING: this is an EMERGENCY backup/);
});

test("rehearse passes on empty tables when permissions are right, and removes its container", (t) => {
  const f = fixture(t);
  const { file } = dumpFile(f);
  const result = f.run(RESTORE, ["rehearse", file], "", { FAKE_DENY_DELETE: "1" });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /^ {2}Receiving 0$/m);
  assert.match(result.out, /REHEARSAL PASSED/);
  const start = f.calls().find((call) => call[0] === "run" && call.includes("-d"))!;
  for (const flag of ["--network", "none", "--memory", "512m"]) assert.ok(start.includes(flag), flag);
  assert.ok(!start.some((arg) => /PASSWORD=/.test(arg)), "no password value on the command line");
  assert.deepEqual(f.calls().at(-1)!.slice(0, 3), ["rm", "-f", "-v"]);
});

test("rehearse fails on wrong grants, a missing table, no migrations or an unfinished one, and still removes its container", (t) => {
  for (const [extra, message] of [
    [{}, /receiveflow_app could delete receivings/],
    [{ FAKE_DENY_DELETE: "1", FAKE_TABLES: "9" }, /has 9 of the 10 application tables/],
    [{ FAKE_DENY_DELETE: "1", FAKE_RESTORED_MIGRATIONS: "0 0 -" }, /has no applied migrations/],
    [{ FAKE_DENY_DELETE: "1", FAKE_RESTORED_MIGRATIONS: "9 1 20261218090000_add_supplier_notes" }, /unfinished migration \(20261218090000_add_supplier_notes\): this is an EMERGENCY backup/],
  ] as const) {
    const f = fixture(t);
    const { file } = dumpFile(f);
    const result = f.run(RESTORE, ["rehearse", file], "", extra);
    assert.equal(result.status, 1);
    assert.match(result.out, message);
    assert.deepEqual(f.calls().at(-1)!.slice(0, 3), ["rm", "-f", "-v"]);
  }
});

// --- Restore: production ----------------------------------------------------------------------------------

const CONFIRM = "restore receiveflow\n";
const UNDO = "undo restore\n";

test("the restore script never deletes a database and never renames inside a transaction", () => {
  const source = readFileSync(RESTORE, "utf8");
  assert.doesNotMatch(source, /DROP\s+DATABASE|dropdb|--clean|pg_restore[^\n]*\s-c\s/i);
  for (const line of source.split("\n").filter((line) => line.includes("RENAME TO"))) {
    assert.doesNotMatch(line, /single-transaction|BEGIN/, line);
  }
  assert.match(source, /^critical\(\) \{ trap '' HUP INT TERM; \}$/m, "signals are ignored between the renames");
});

function restoreOk(f: Fixture) {
  const { file, sha256 } = dumpFile(f);
  const result = f.run(RESTORE, ["restore", file, sha256], CONFIRM);
  assert.equal(result.status, 0, result.out);
  return result;
}

test("restore without the typed confirmation changes nothing", (t) => {
  const f = fixture(t);
  const { file, sha256 } = dumpFile(f);
  const result = f.run(RESTORE, ["restore", file, sha256], "yes\n");
  assert.equal(result.status, 1);
  assert.match(result.out, /RESTORE STOPPED during: confirm\. No database was deleted\./);
  assert.match(result.out, /Nothing was changed/);
  assert.ok(!f.steps().some((step) => / cp | stop |CREATE|ALTER|REVOKE|DELETE| up /.test(step)));
  assert.doesNotMatch(f.read("order.log"), /backup/);
  assert.deepEqual(f.databases(), { receiveflow: "original" });
});

test("restore refuses to start unless receiveflow exists and none of its own names do", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.fake, "databases"), "receiveflow_before_restore_20261201000000 original\n");
  const { file, sha256 } = dumpFile(f);
  const result = f.run(RESTORE, ["restore", file, sha256], CONFIRM);
  assert.equal(result.status, 1);
  assert.match(result.out, /expected a database called receiveflow/);
  assert.match(result.out, /RESTORE STOPPED during: checks\. No database was deleted\.\nNothing was changed/);
});

test("restore: builds and checks the copy beside production, stops the app, locks it out, renames twice, then checks everything", (t) => {
  const f = fixture(t);
  const result = restoreOk(f);
  const id = f.restoreId();
  assert.match(f.read("order.log"), /^volumes check\nbackup run pre-restore\n$/);

  const steps = f.steps();
  const index = (pattern: RegExp) => {
    const at = steps.findIndex((step) => pattern.test(step));
    assert.ok(at >= 0, `missing step ${pattern}`);
    return at;
  };
  const order = [
    index(/ cp .+ db:\/tmp\/receiveflow-restore\.dump$/),
    index(new RegExp(`-c CREATE DATABASE receiveflow_restore_${id} OWNER receiveflow_owner TEMPLATE template0$`)),
    index(new RegExp(`run --rm db-roles psql .*-v dbname=receiveflow_restore_${id} -f /deploy/postgres/roles\\.sql`)),
    index(new RegExp(`pg_restore -U receiveflow_owner -d receiveflow_restore_${id} --exit-on-error --single-transaction`)),
    index(new RegExp(`-d receiveflow_restore_${id} -At -c /\\* rf:tables \\*/`)),
    index(new RegExp(`-d receiveflow_restore_${id} -At -c /\\* rf:migrations \\*/`)),
    index(new RegExp(`-d receiveflow_restore_${id} -c DELETE FROM "Session" -c DELETE FROM "PasswordResetToken"`)),
    index(/ stop web api$/),
    index(new RegExp(`-c REVOKE CONNECT ON DATABASE receiveflow FROM receiveflow_app -c REVOKE CONNECT ON DATABASE receiveflow_restore_${id} FROM receiveflow_app$`)),
    index(/rf:terminate/),
    index(/rf:sessions/),
    index(new RegExp(`-d postgres -c ALTER DATABASE receiveflow RENAME TO receiveflow_before_restore_${id}$`)),
    index(new RegExp(`-d postgres -c ALTER DATABASE receiveflow_restore_${id} RENAME TO receiveflow$`)),
    index(/ run --rm migrate$/),
    index(/ run --rm grants$/),
    index(new RegExp(`-c GRANT CONNECT ON DATABASE receiveflow TO receiveflow_app -c REVOKE CONNECT ON DATABASE receiveflow_before_restore_${id} FROM receiveflow_app$`)),
    index(/ up -d --wait --wait-timeout 180$/),
    index(/rf:owner/),
    index(/rf:connect/),
    index(/rf:privileges/),
    index(/-U receiveflow_owner -d receiveflow -At -c \/\* rf:migrations/),
    index(/exec -T api node -e fetch\('http:\/\/127\.0\.0\.1:3000\/auth\/login'/),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "steps run in this order");
  assert.ok(!steps.some((step) => step.includes("RENAME") && step.includes("single-transaction")));
  neverDropped(f);

  assert.deepEqual(f.databases(), { receiveflow: "restored", [`receiveflow_before_restore_${id}`]: "original" });
  assert.ok(f.appRunning());
  assert.match(result.out, /checked: ownership, permissions, 10 migrations \(none unfinished\), and the API's connection/);
  assert.match(result.out, /RESTORE COMPLETE\. Both databases are kept/);
  assert.match(result.out, new RegExp(`receiveflow-restore undo ${id}`));

  // Every operation is recorded, in order, once it has succeeded.
  const journal = f.journal();
  const entries = [
    "ok checks", "ok confirmed", "ok safety backup", "ok backup lock held", `ok created receiveflow_restore_${id}`,
    `ok roles.sql for receiveflow_restore_${id}`, `ok dump restored into receiveflow_restore_${id}`, "ok staging-checked applied=10",
    "ok sessions and reset links removed", "ok web and api stopped", "ok CONNECT withdrawn", "ok no sessions left",
    `ok renamed receiveflow -> receiveflow_before_restore_${id}`, `ok renamed receiveflow_restore_${id} -> receiveflow`,
    "ok migrations applied", "ok grants.sql applied", "ok CONNECT for receiveflow_app on receiveflow only",
    "ok app started and healthy", "ok ownership", "ok permissions", "ok migration history: 10 applied",
    "ok the API reads the database", "complete: restore finished",
  ];
  const positions = entries.map((entry) => journal.indexOf(entry));
  assert.ok(positions.every((at) => at >= 0), entries.filter((_, i) => positions[i] < 0).join(", "));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));

  const status = f.run(RESTORE, ["status", id]);
  assert.match(status.out, /in state: swapped/);
  assert.match(status.out, /The restore is complete and was checked/);
  assert.match(f.run(RESTORE, ["resume", id], CONFIRM).out, /already complete; nothing to resume/);
});

test("an emergency safety backup (exit 3) lets the restore go on; any other failure stops it before anything changes", (t) => {
  const emergency = fixture(t);
  writeFileSync(path.join(emergency.deploy, "deploy/host/receiveflow-backup.sh"), "#!/bin/sh\nexit 3\n");
  const result = restoreOk(emergency);
  assert.match(result.out, /safety backup is an EMERGENCY backup/);

  const f = fixture(t);
  writeFileSync(path.join(f.deploy, "deploy/host/receiveflow-backup.sh"), "#!/bin/sh\nexit 1\n");
  const { file, sha256 } = dumpFile(f);
  const failed = f.run(RESTORE, ["restore", file, sha256], CONFIRM);
  assert.equal(failed.status, 1);
  assert.match(failed.out, /RESTORE STOPPED during: safety-backup/);
  assert.ok(!f.steps().some((step) => / cp |CREATE|ALTER| stop /.test(step)));
});

// Every point where a restore can stop, the state it leaves, and whether the
// app is still running. From each, undo must end with the original as
// receiveflow, and resume with the restored copy as receiveflow; neither copy
// is ever lost.
type Scenario = {
  name: string;
  env: Record<string, string>;
  step: string;
  state: "original" | "staged" | "between" | "swapped";
  app: "running" | "stopped";
  says?: RegExp;
};

const RESTORE_FAILURES: Scenario[] = [
  { name: "creating the copy", env: { FAKE_FAIL_ON: "CREATE DATABASE" }, step: "staging", state: "original", app: "running" },
  { name: "roles.sql on the copy", env: { FAKE_FAIL_ON: "run --rm db-roles" }, step: "staging", state: "staged", app: "running" },
  { name: "pg_restore", env: { FAKE_FAIL_ON: "pg_restore -U receiveflow_owner -d receiveflow_restore_" }, step: "staging", state: "staged", app: "running" },
  { name: "a missing table", env: { FAKE_TABLES: "9" }, step: "staging-check", state: "staged", app: "running", says: /has 9 of the 10 application tables/ },
  {
    name: "an unfinished migration in the copy",
    env: { FAKE_RESTORED_MIGRATIONS: "9 1 20261218090000_add_supplier_notes" },
    step: "staging-check",
    state: "staged",
    app: "running",
    says: /EMERGENCY backup/,
  },
  { name: "removing sessions", env: { FAKE_FAIL_ON: 'DELETE FROM "Session"' }, step: "staging-check", state: "staged", app: "running" },
  { name: "stopping the app", env: { FAKE_FAIL_ON: "stop web api$" }, step: "stop", state: "staged", app: "running" },
  { name: "withdrawing access", env: { FAKE_FAIL_ON: "REVOKE CONNECT ON DATABASE receiveflow FROM" }, step: "lock-out", state: "staged", app: "stopped" },
  { name: "sessions that won't close", env: { FAKE_SESSIONS: "2" }, step: "lock-out", state: "staged", app: "stopped", says: /2 session\(s\) still connected/ },
  { name: "the first rename", env: { FAKE_FAIL_ON: "ALTER DATABASE receiveflow RENAME" }, step: "swap", state: "staged", app: "stopped" },
  {
    name: "the first rename, reply lost after it committed",
    env: { FAKE_FAIL_AFTER: "ALTER DATABASE receiveflow RENAME" },
    step: "swap",
    state: "between",
    app: "stopped",
    says: /No database is called receiveflow at the moment/,
  },
  {
    name: "the second rename (the first is reversed)",
    env: { FAKE_FAIL_ON: "ALTER DATABASE receiveflow_restore_[0-9]+ RENAME" },
    step: "swap",
    state: "staged",
    app: "stopped",
    says: /renaming receiveflow_before_restore_\d{14} back to receiveflow/,
  },
  {
    name: "the second rename and its reversal",
    env: { FAKE_FAIL_ON: "ALTER DATABASE receiveflow_(restore|before_restore)_[0-9]+ RENAME" },
    step: "swap",
    state: "between",
    app: "stopped",
  },
  {
    name: "the second rename, reply lost after it committed",
    env: { FAKE_FAIL_AFTER: "ALTER DATABASE receiveflow_restore_[0-9]+ RENAME" },
    step: "swap",
    state: "swapped",
    app: "stopped",
  },
  { name: "migrations", env: { FAKE_FAIL_ON: "run --rm migrate$" }, step: "migrate", state: "swapped", app: "stopped" },
  { name: "grants.sql", env: { FAKE_FAIL_ON: "run --rm grants$" }, step: "grants", state: "swapped", app: "stopped" },
  { name: "restoring access", env: { FAKE_FAIL_ON: "GRANT CONNECT ON DATABASE receiveflow TO" }, step: "access", state: "swapped", app: "stopped" },
  { name: "starting the app", env: { FAKE_FAIL_ON: "up -d --wait" }, step: "start", state: "swapped", app: "stopped" },
  { name: "the ownership check", env: { FAKE_OWNER: "postgres 0" }, step: "checks-after", state: "swapped", app: "running", says: /owned by 'postgres'/ },
  { name: "the permission check", env: { FAKE_PRIVILEGES: "true true false" }, step: "checks-after", state: "swapped", app: "running", says: /table rights are wrong/ },
  {
    name: "the access check",
    env: { FAKE_CONNECT: "receiveflow receiveflow_before_restore_20261218000000" },
    step: "checks-after",
    state: "swapped",
    app: "running",
    says: /may connect to: receiveflow receiveflow_before_restore_20261218000000 ; expected receiveflow only/,
  },
  { name: "the API's database check", env: { FAKE_LOGIN: "500" }, step: "checks-after", state: "swapped", app: "running", says: /answered '500', not 401/ },
];

function failRestore(t: { after(fn: () => void): void }, scenario: Scenario) {
  const f = fixture(t);
  const { file, sha256 } = dumpFile(f);
  const result = f.run(RESTORE, ["restore", file, sha256], CONFIRM, scenario.env);
  const id = f.restoreId();
  assert.equal(result.status, 1, result.out);
  assert.ok(result.out.includes(`RESTORE STOPPED during: ${scenario.step}. No database was deleted.`), result.out);
  assert.ok(result.out.includes(`restore ${id} is in state: ${scenario.state}`), result.out);
  if (scenario.says) assert.match(result.out, scenario.says);
  assert.match(result.out, new RegExp(`Progress log: .*restore-${id}\\.log`));
  assert.match(f.journal(), new RegExp(`FAILED during ${scenario.step}$`, "m"));
  assert.equal(f.appRunning() ? "running" : "stopped", scenario.app, "app state after the failure");
  neverDropped(f);
  const contents = Object.values(f.databases()).sort();
  assert.deepEqual(contents, scenario.state === "original" ? ["original"] : ["original", "restored"], "no data lost");
  assert.match(f.run(RESTORE, ["status", id]).out, new RegExp(`in state: ${scenario.state}`));
  return { f, id };
}

for (const scenario of RESTORE_FAILURES) {
  test(`restore failing at ${scenario.name}: stops in state ${scenario.state}; undo brings back the original`, (t) => {
    const { f, id } = failRestore(t, scenario);
    const undo = f.run(RESTORE, ["undo", id], UNDO);
    neverDropped(f);
    if (scenario.state === "original") {
      assert.equal(undo.status, 1);
      assert.match(undo.out, /nothing to undo/);
      assert.deepEqual(f.databases(), { receiveflow: "original" });
      return;
    }
    assert.equal(undo.status, 0, undo.out);
    const databases = f.databases();
    assert.equal(databases.receiveflow, "original");
    assert.deepEqual(Object.values(databases).sort(), ["original", "restored"], "the restored copy is kept");
    assert.ok(f.appRunning());
    assert.match(undo.out, /UNDONE: receiveflow is the original database; the restored copy is kept as receiveflow_(restore|undone_restore)_\d{14}/);
    assert.match(f.journal(), /complete: undo finished$/m);
  });

  test(`restore failing at ${scenario.name}: resume completes the restore`, (t) => {
    const { f, id } = failRestore(t, scenario);
    const before = f.steps().length;
    const resume = f.run(RESTORE, ["resume", id], CONFIRM);
    neverDropped(f);
    if (scenario.state === "original") {
      assert.equal(resume.status, 1);
      assert.match(resume.out, /nothing to resume/);
      assert.deepEqual(f.databases(), { receiveflow: "original" });
      return;
    }
    assert.equal(resume.status, 0, resume.out);
    assert.deepEqual(f.databases(), { receiveflow: "restored", [`receiveflow_before_restore_${id}`]: "original" });
    assert.ok(f.appRunning());
    assert.match(resume.out, /RESTORE COMPLETE/);
    if (scenario.state === "staged") {
      assert.ok(f.steps().slice(before).some((step) => step.includes("rf:tables")), "resume checks the copy again");
    }
  });
}

// Undo after a completed restore, failing at each point, then undo again or resume.
type UndoScenario = { name: string; env: Record<string, string>; step: string; state: "swapped" | "between" | "undone" };

const UNDO_FAILURES: UndoScenario[] = [
  { name: "stopping the app", env: { FAKE_FAIL_ON: "stop web api$" }, step: "stop", state: "swapped" },
  { name: "the first rename", env: { FAKE_FAIL_ON: "ALTER DATABASE receiveflow RENAME" }, step: "undo-swap", state: "swapped" },
  { name: "the first rename, reply lost", env: { FAKE_FAIL_AFTER: "ALTER DATABASE receiveflow RENAME" }, step: "undo-swap", state: "between" },
  { name: "the second rename (the first is reversed)", env: { FAKE_FAIL_ON: "ALTER DATABASE receiveflow_before_restore_[0-9]+ RENAME" }, step: "undo-swap", state: "swapped" },
  {
    name: "the second rename and its reversal",
    env: { FAKE_FAIL_ON: "ALTER DATABASE receiveflow_(before_restore|undone_restore)_[0-9]+ RENAME" },
    step: "undo-swap",
    state: "between",
  },
  { name: "the second rename, reply lost", env: { FAKE_FAIL_AFTER: "ALTER DATABASE receiveflow_before_restore_[0-9]+ RENAME" }, step: "undo-swap", state: "undone" },
  { name: "grants.sql", env: { FAKE_FAIL_ON: "run --rm grants$" }, step: "grants", state: "undone" },
  { name: "the API's database check", env: { FAKE_LOGIN: "500" }, step: "checks-after", state: "undone" },
];

function failUndo(t: { after(fn: () => void): void }, scenario: UndoScenario) {
  const f = fixture(t);
  restoreOk(f);
  const id = f.restoreId();
  const result = f.run(RESTORE, ["undo", id], UNDO, scenario.env);
  assert.equal(result.status, 1, result.out);
  assert.ok(result.out.includes(`UNDO STOPPED during: ${scenario.step}. No database was deleted.`), result.out);
  assert.ok(result.out.includes(`restore ${id} is in state: ${scenario.state}`), result.out);
  neverDropped(f);
  assert.deepEqual(Object.values(f.databases()).sort(), ["original", "restored"], "no data lost");
  return { f, id };
}

for (const scenario of UNDO_FAILURES) {
  test(`undo failing at ${scenario.name}: stops in state ${scenario.state}; running undo again finishes it`, (t) => {
    const { f, id } = failUndo(t, scenario);
    const again = f.run(RESTORE, ["undo", id], UNDO);
    assert.equal(again.status, 0, again.out);
    assert.deepEqual(f.databases(), { receiveflow: "original", [`receiveflow_undone_restore_${id}`]: "restored" });
    assert.ok(f.appRunning());
    neverDropped(f);
    assert.match(f.run(RESTORE, ["status", id]).out, /The restore was undone and that was checked/);
  });

  test(`undo failing at ${scenario.name}: resume ${scenario.state === "undone" ? "refuses" : "goes forward again"}`, (t) => {
    const { f, id } = failUndo(t, scenario);
    const resume = f.run(RESTORE, ["resume", id], CONFIRM);
    neverDropped(f);
    if (scenario.state === "undone") {
      assert.equal(resume.status, 1);
      assert.match(resume.out, /was undone\. Start a new restore/);
      assert.equal(f.databases().receiveflow, "original");
      return;
    }
    assert.equal(resume.status, 0, resume.out);
    assert.equal(f.databases().receiveflow, "restored");
    assert.equal(f.databases()[`receiveflow_before_restore_${id}`], "original");
  });
}

test("undo of a completed restore: two renames, then grants, access, start and checks", (t) => {
  const f = fixture(t);
  restoreOk(f);
  const id = f.restoreId();
  const before = f.steps().length;
  const result = f.run(RESTORE, ["undo", `receiveflow_before_restore_${id}`], UNDO);
  assert.equal(result.status, 0, result.out);

  const steps = f.steps().slice(before);
  const at = (pattern: RegExp) => steps.findIndex((step) => pattern.test(step));
  const order = [
    at(/ stop web api$/),
    at(/REVOKE CONNECT ON DATABASE receiveflow FROM receiveflow_app/),
    at(new RegExp(`-c ALTER DATABASE receiveflow RENAME TO receiveflow_undone_restore_${id}$`)),
    at(new RegExp(`-c ALTER DATABASE receiveflow_before_restore_${id} RENAME TO receiveflow$`)),
    at(/ run --rm grants$/),
    at(new RegExp(`-c GRANT CONNECT ON DATABASE receiveflow TO receiveflow_app -c REVOKE CONNECT ON DATABASE receiveflow_undone_restore_${id} FROM receiveflow_app$`)),
    at(/ up -d --wait/),
    at(/\/auth\/login/),
  ];
  assert.ok(order.every((index) => index >= 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(!steps.some((step) => / run --rm migrate$/.test(step)), "undo runs no migrations");
  assert.deepEqual(f.databases(), { receiveflow: "original", [`receiveflow_undone_restore_${id}`]: "restored" });
  neverDropped(f);
});

test("undo and resume refuse a malformed ID, an unknown state and a missing confirmation", (t) => {
  const f = fixture(t);
  assert.match(f.run(RESTORE, ["undo", "receiveflow"]).out, /give the restore's ID/);
  assert.match(f.run(RESTORE, ["resume", "2026"]).out, /give the restore's ID/);
  assert.match(f.run(RESTORE, ["undo", "20261218120000"]).out, /nothing to undo/);

  restoreOk(f);
  const id = f.restoreId();
  const unconfirmed = f.run(RESTORE, ["undo", id], "no\n");
  assert.match(unconfirmed.out, /not confirmed; nothing was changed/);

  // A combination the script never produces: both the original and the copy
  // gone from their names, say after manual changes.
  writeFileSync(path.join(f.fake, "databases"), `receiveflow restored\nreceiveflow_restore_${id} restored\nreceiveflow_before_restore_${id} original\n`);
  const before = f.steps().length;
  for (const command of ["undo", "resume"]) {
    const result = f.run(RESTORE, [command, id], command === "undo" ? UNDO : CONFIRM);
    assert.equal(result.status, 1);
    assert.match(result.out, /in state: unknown/);
    assert.match(result.out, /changes nothing automatically/);
  }
  assert.ok(!f.steps().slice(before).some((step) => /ALTER|REVOKE|GRANT| stop | up /.test(step)));
});

test("list shows the databases and the restore IDs", (t) => {
  const f = fixture(t);
  restoreOk(f);
  const result = f.run(RESTORE, ["list"]);
  assert.match(result.out, new RegExp(`^receiveflow_before_restore_${f.restoreId()} 8 MB$`, "m"));
  assert.match(result.out, new RegExp(`restore IDs with a progress log: ${f.restoreId()}`));
});
