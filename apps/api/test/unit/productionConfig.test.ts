// Static checks of the production deployment files: no Docker, no network.
// docker-compose.production.yml, the Caddyfile, Nginx's forwarded headers,
// .env.production.example and the metadata firewall are read as files and
// checked against the intended design (docs/production-deployment.md).
// Whether Docker, Caddy and Nginx accept them is checked in CI, where they run.
//
// The YAML parser is js-yaml 4 (YAML 1.2), a devDependency of apps/api.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import express from "express";
import { REPOSITORY_ROOT } from "../permissionManifest.ts";
import { request } from "./helpers.ts";

const read = (file: string) => readFileSync(path.join(REPOSITORY_ROOT, file), "utf8");
// From apps/api/node_modules: js-yaml is an exact devDependency of the API
// project. It has no bundled types, hence require and this one-method type.
const yaml = createRequire(import.meta.url)("js-yaml") as {
  load(text: string): unknown;
};

type Service = {
  image?: string;
  entrypoint?: string[];
  command?: string[];
  build?: unknown;
  ports?: string[];
  expose?: unknown;
  networks?: string[];
  environment?: Record<string, string>;
  volumes?: string[];
  restart?: string;
  profiles?: string[];
  logging?: { driver: string; options: Record<string, string> };
  security_opt?: string[];
  cap_drop?: string[];
  read_only?: boolean;
  privileged?: boolean;
  network_mode?: string;
  pid?: string;
  pids_limit?: number;
  deploy?: { resources?: { limits?: { cpus?: string; memory?: string; pids?: number } } };
};

type Compose = {
  name: string;
  services: Record<string, Service>;
  networks: Record<string, { name?: string; internal?: boolean }>;
  volumes: Record<string, { name?: string; external?: boolean }>;
};

const compose = yaml.load(read("docker-compose.production.yml")) as Compose;
const services = compose.services;
const LONG_RUNNING = ["caddy", "web", "api", "db"];
const ONE_OFF = ["db-roles", "migrate", "grants"];

// --- Shape -------------------------------------------------------------------------

test("the production stack has its own project name and builds nothing", () => {
  assert.equal(compose.name, "receiveflow-prod");
  assert.deepEqual(Object.keys(services).sort(), [...LONG_RUNNING, ...ONE_OFF].sort());

  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.build, undefined, `${name} must use a pulled image`);
  }
});

test("every image comes from .env.production, so it can be pinned by digest", () => {
  for (const [name, service] of Object.entries(services)) {
    assert.match(String(service.image), /^\$\{[A-Z_]+_IMAGE:\?[^}]+\}$/, name);
  }
});

// --- Ports and networks ------------------------------------------------------------

test("only caddy publishes ports: 80 and 443 over TCP", () => {
  assert.deepEqual(services.caddy.ports, ["80:80/tcp", "443:443/tcp"]);

  for (const [name, service] of Object.entries(services)) {
    if (name !== "caddy") {
      assert.equal(service.ports, undefined, `${name} publishes no port`);
    }
    assert.equal(service.expose, undefined, name);
    assert.equal(service.network_mode, undefined, `${name} uses its own networks, not the host's`);
    assert.equal(service.privileged, undefined, name);
    assert.equal(service.pid, undefined, name);
  }
});

test("each container joins only the networks it needs", () => {
  const membership = Object.fromEntries(
    Object.entries(services).map(([name, service]) => [name, [...(service.networks ?? [])].sort()]),
  );

  assert.deepEqual(membership, {
    caddy: ["edge", "proxy"],
    web: ["app", "proxy"],
    api: ["app", "data"],
    db: ["data"],
    "db-roles": ["data"],
    migrate: ["data"],
    grants: ["data"],
  });
});

test("only edge has a route out; proxy, app and data are internal", () => {
  assert.deepEqual(Object.keys(compose.networks).sort(), ["app", "data", "edge", "proxy"]);
  assert.notEqual(compose.networks.edge.internal, true);

  for (const network of ["proxy", "app", "data"]) {
    assert.equal(compose.networks[network].internal, true, network);
  }
});

test("Caddy can't reach the API or the database, and Nginx can't reach the database", () => {
  const shareNetwork = (a: string, b: string) =>
    (services[a].networks ?? []).some((network) => (services[b].networks ?? []).includes(network));

  assert.ok(shareNetwork("caddy", "web"));
  assert.ok(shareNetwork("web", "api"));
  assert.ok(shareNetwork("api", "db"));
  assert.ok(!shareNetwork("caddy", "api"));
  assert.ok(!shareNetwork("caddy", "db"));
  assert.ok(!shareNetwork("web", "db"));
});

// --- Volumes --------------------------------------------------------------------------

test("all three volumes are external, so Compose never creates them and `down -v` can't delete them", () => {
  assert.deepEqual(compose.volumes, {
    pgdata: { external: true, name: "receiveflow-prod-pgdata" },
    "caddy-data": { external: true, name: "receiveflow-prod-caddy-data" },
    "caddy-config": { external: true, name: "receiveflow-prod-caddy-config" },
  });
  assert.ok(services.db.volumes?.includes("pgdata:/var/lib/postgresql/data"));
  assert.ok(services.caddy.volumes?.includes("caddy-data:/data"));
  assert.ok(services.caddy.volumes?.includes("caddy-config:/config"));
  assert.ok(services.caddy.volumes?.includes("./deploy/caddy/Caddyfile:/etc/caddy/Caddyfile:ro"));
});

test("the db starts through the guard, which refuses to create a database in an unmarked, empty volume", () => {
  assert.deepEqual(services.db.entrypoint, ["sh", "/receiveflow/guarded-entrypoint.sh"]);
  assert.ok(services.db.volumes?.includes("./deploy/postgres/guarded-entrypoint.sh:/receiveflow/guarded-entrypoint.sh:ro"));
  // The database sits beside the marker, in a subdirectory of the volume.
  assert.equal(services.db.environment!.PGDATA, "/var/lib/postgresql/data/pgdata");
  assert.equal(services.db.command?.[0], "postgres", "the image's entrypoint must still see the postgres command");
});

test("the volume script and the guard agree on volume names, the marker and the data directory", () => {
  const script = read("deploy/host/receiveflow-volumes.sh");
  const guard = read("deploy/postgres/guarded-entrypoint.sh");

  for (const [role, volume] of Object.entries(compose.volumes)) {
    assert.match(script, new RegExp(`^(?:VOLUMES=")?${role} ${volume.name}"?$`, "m"), role);
  }
  assert.match(script, /^MARKER=receiveflow-initialize-new-database$/m);
  assert.match(guard, /^MARKER="\$VOLUME\/receiveflow-initialize-new-database"$/m);
  assert.match(script, /\$mountpoint\/pgdata\/PG_VERSION/);
});

// --- API settings and database logins -------------------------------------------------------

test("the API runs in production mode, behind two proxies, with email disabled, as receiveflow_app", () => {
  const env = services.api.environment!;

  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.TRUST_PROXY, "2");
  assert.equal(env.MAIL_TRANSPORT, "disabled");
  assert.match(env.FRONTEND_ORIGIN, /^https:\/\/\$\{APP_DOMAIN:\?[^}]+\}$/);
  assert.match(env.DATABASE_URL, /^postgresql:\/\/receiveflow_app:\$\{RECEIVEFLOW_APP_PASSWORD:\?[^}]+\}@db:5432\/receiveflow$/);
});

test("migrations and grants run as receiveflow_owner; only db-roles uses the superuser", () => {
  assert.match(
    services.migrate.environment!.DATABASE_URL,
    /^postgresql:\/\/receiveflow_owner:\$\{RECEIVEFLOW_OWNER_PASSWORD:\?[^}]+\}@db:5432\/receiveflow$/,
  );
  assert.match(services.grants.environment!.PGPASSWORD, /^\$\{RECEIVEFLOW_OWNER_PASSWORD:/);
  assert.match(services["db-roles"].environment!.PGPASSWORD, /^\$\{POSTGRES_SUPERUSER_PASSWORD:/);

  for (const [name, service] of Object.entries(services)) {
    if (!["db", "db-roles"].includes(name)) {
      assert.ok(!JSON.stringify(service).includes("POSTGRES_SUPERUSER_PASSWORD"), `${name} never gets the superuser password`);
    }
  }
});

test("one-off jobs never start with `up` and never restart", () => {
  assert.deepEqual(services["db-roles"].profiles, ["setup"]);
  assert.deepEqual(services.migrate.profiles, ["ops"]);
  assert.deepEqual(services.grants.profiles, ["ops"]);

  for (const name of ONE_OFF) {
    assert.equal(services[name].restart, "no", name);
  }
  for (const name of LONG_RUNNING) {
    assert.equal(services[name].restart, "unless-stopped", name);
    assert.equal(services[name].profiles, undefined, name);
  }
});

// --- Logging, limits and hardening ------------------------------------------------------------

test("every container's logs rotate: local driver, at most 5 × 10 MB", () => {
  for (const [name, service] of Object.entries(services)) {
    assert.deepEqual(service.logging, { driver: "local", options: { "max-size": "10m", "max-file": "5" } }, name);
  }
});

test("every container has CPU and memory limits, and no-new-privileges", () => {
  for (const [name, service] of Object.entries(services)) {
    const limits = service.deploy?.resources?.limits;

    assert.match(String(limits?.cpus), /^\d+\.\d+$/, name);
    assert.match(String(limits?.memory), /^\d+M$/, name);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"], name);
  }
});

const memoryOf = (name: string) => Number.parseInt(String(services[name].deploy?.resources?.limits?.memory), 10);

test("memory limits fit a 4 GiB VM, during a migration too (docs: Resource limits)", () => {
  const steady = LONG_RUNNING.reduce((sum, name) => sum + memoryOf(name), 0);
  const deploying = steady + memoryOf("migrate");

  assert.deepEqual(
    Object.fromEntries(Object.keys(services).map((name) => [name, memoryOf(name)])),
    { caddy: 256, web: 128, api: 512, db: 1024, "db-roles": 128, migrate: 512, grants: 128 },
  );
  assert.equal(steady, 1920);
  assert.equal(deploying, 2432);
  // The documented budget: about 3,800 MiB usable, 700 MiB for the OS and Docker.
  assert.ok(3800 - 700 - deploying >= 600, "at least 600 MiB to spare while migrating");

  const doc = read("docs/production-deployment.md");
  for (const [name, mib] of [["db", 1024], ["api", 512], ["caddy", 256], ["web", 128], ["migrate", 512]] as const) {
    assert.match(doc, new RegExp(`^\\| ${name} \\|[^|]*\\| ${mib} MiB \\|`, "m"), `the doc's budget lists ${name} at ${mib} MiB`);
  }
});

// Compose refuses pids_limit beside a deploy.resources.limits block whose pids
// differs (unset counts as 0), so the process limit lives with CPU and memory.
test("process limits are set in deploy.resources.limits.pids, never pids_limit", () => {
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.pids_limit, undefined, name);
  }

  assert.deepEqual(
    Object.fromEntries(LONG_RUNNING.map((name) => [name, services[name].deploy?.resources?.limits?.pids])),
    { caddy: 200, web: 100, api: 200, db: 300 },
  );
});

test("the API's V8 heap is capped below its container limit", () => {
  const heap = Number(/^--max-old-space-size=(\d+)$/.exec(services.api.environment!.NODE_OPTIONS)?.[1]);

  assert.ok(heap > 0 && heap <= memoryOf("api") * 0.7, `${heap} MiB heap in ${memoryOf("api")} MiB`);
});

test("PostgreSQL's connection limit covers both roles' limits plus the reserved superuser slots", () => {
  const roles = read("deploy/postgres/roles.sql");
  const limitOf = (role: string) =>
    Number(new RegExp(`ALTER ROLE ${role} WITH[^\\n]*CONNECTION LIMIT (\\d+)`).exec(roles)?.[1]);
  const command = services.db.command!;
  const setting = (name: string) => command.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

  const maxConnections = Number(setting("max_connections"));
  assert.equal(limitOf("receiveflow_app"), 25);
  assert.equal(limitOf("receiveflow_owner"), 10);
  assert.ok(maxConnections >= 25 + 10 + 3, `max_connections=${maxConnections}`);
  assert.equal(setting("shared_buffers"), "256MB");
});

test("all but PostgreSQL drop every Linux capability; caddy, web and api have read-only filesystems", () => {
  for (const [name, service] of Object.entries(services)) {
    if (name !== "db") {
      assert.deepEqual(service.cap_drop, ["ALL"], name);
    }
  }

  for (const name of ["caddy", "web", "api"]) {
    assert.equal(services[name].read_only, true, name);
  }
});

// --- .env.production.example ------------------------------------------------------------------

function envExample() {
  const values = new Map<string, string>();

  for (const line of read(".env.production.example").split("\n")) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (match) values.set(match[1], match[2]);
  }

  return values;
}

test("every variable the Compose file uses is in .env.production.example, and nothing more", () => {
  const used = new Set(
    [...read("docker-compose.production.yml").matchAll(/\$\{([A-Z_]+)[:}]/g)].map((match) => match[1]),
  );

  assert.deepEqual([...used].sort(), [...envExample().keys()].sort());
});

test(".env.production.example contains no secrets and starts on Let's Encrypt staging", () => {
  const env = envExample();

  for (const secret of ["POSTGRES_SUPERUSER_PASSWORD", "RECEIVEFLOW_OWNER_PASSWORD", "RECEIVEFLOW_APP_PASSWORD", "ACME_EMAIL"]) {
    assert.equal(env.get(secret), "", `${secret} is left empty`);
  }

  assert.equal(env.get("APP_DOMAIN"), "receiveflow.dk");
  assert.equal(env.get("ACME_CA"), "https://acme-staging-v02.api.letsencrypt.org/directory");
  assert.equal(env.get("HSTS_MAX_AGE"), "300");
});

test("images in .env.production.example are pinned by digest", () => {
  const env = envExample();

  for (const name of ["API_IMAGE", "WEB_IMAGE", "MIGRATE_IMAGE"]) {
    assert.match(String(env.get(name)), /^ghcr\.io\/<github-owner>\/receiveflow-[a-z]+@sha256:<digest>$/, name);
  }

  assert.match(String(env.get("CADDY_IMAGE")), /^caddy:2\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/);
  assert.match(String(env.get("POSTGRES_IMAGE")), /^postgres:16\.\d+-[a-z]+@sha256:[0-9a-f]{64}$/);
});

test("git keeps .env.production.example and ignores .env.production", () => {
  const gitignore = read(".gitignore").split("\n");

  assert.ok(gitignore.includes(".env.*"));
  assert.ok(gitignore.includes("!.env.production.example"));
  assert.ok(!gitignore.includes("!.env.production"));
});

// --- Caddy -------------------------------------------------------------------------------------

const caddyfile = read("deploy/caddy/Caddyfile");
const caddyConfig = caddyfile
  .split("\n")
  .filter((line) => !line.trim().startsWith("#"))
  .join("\n");

test("Caddy serves the domain over HTTPS, redirects www, and proxies only to web:80", () => {
  assert.match(caddyConfig, /^www\.\{\$APP_DOMAIN\} \{\n\timport access_log\n\tredir https:\/\/\{\$APP_DOMAIN\}\{uri\} permanent\n\}$/m);
  assert.match(caddyConfig, /^\{\$APP_DOMAIN\} \{$/m);
  assert.deepEqual([...caddyConfig.matchAll(/reverse_proxy\s+(\S+)/g)].map((match) => match[1]), ["web:80"]);
  assert.match(caddyConfig, /^\tacme_ca \{\$ACME_CA\}$/m);
  assert.match(caddyConfig, /^\temail \{\$ACME_EMAIL\}$/m);
});

test("Caddy trusts no forwarded headers from clients, has no admin API and speaks no HTTP/3", () => {
  assert.doesNotMatch(caddyConfig, /trusted_proxies/);
  assert.match(caddyConfig, /^\tadmin off$/m);
  assert.match(caddyConfig, /^\t\tprotocols h1 h2$/m);
});

test("Caddy sends HSTS without subdomains or preload, and logs no headers", () => {
  assert.match(caddyConfig, /Strict-Transport-Security "max-age=\{\$HSTS_MAX_AGE\}"/);
  assert.doesNotMatch(caddyConfig, /includeSubDomains|preload/);
  assert.match(caddyConfig, /format filter \{\n\t\t\trequest>headers delete\n\t\t\tresp_headers delete\n\t\t\}/);
  assert.equal(caddyConfig.match(/import access_log/g)?.length, 2, "both sites log through the filter");
});

// --- Nginx and the proxy chain ---------------------------------------------------------------------

const nginx = read("apps/web/nginx.conf");

test("Nginx appends to X-Forwarded-For and passes on only https as the forwarded protocol", () => {
  assert.match(nginx, /proxy_set_header X-Forwarded-For\s+\$proxy_add_x_forwarded_for;/);
  assert.match(nginx, /proxy_set_header X-Forwarded-Proto \$forwarded_proto;/);
  assert.match(nginx, /map \$http_x_forwarded_proto \$forwarded_proto \{\n\s+default \$scheme;\n\s+https\s+https;\n\}/);
  assert.match(nginx, /set \$api_upstream http:\/\/api:3000;/);
});

test("TRUST_PROXY=2 finds the client behind Caddy and Nginx, and ignores what the client forges", async (t) => {
  const app = express();
  app.set("trust proxy", Number(services.api.environment!.TRUST_PROXY));
  app.get("/ip", (req, res) => res.json({ ip: req.ip }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = (server.address() as AddressInfo).port;

  // What arrives at the API: Caddy replaced the client's header with the
  // client address, Nginx appended Caddy's address. The test's own connection
  // stands in for Nginx.
  const ipFor = async (forwardedFor: string) =>
    (await request(port, "/ip", { headers: { "X-Forwarded-For": forwardedFor } })).body.ip;

  assert.equal(await ipFor("203.0.113.9, 172.20.0.5"), "203.0.113.9");
  // Had Caddy appended instead of replacing, a forged first entry would still be ignored.
  assert.equal(await ipFor("6.6.6.6, 203.0.113.9, 172.20.0.5"), "203.0.113.9");
});

// --- The metadata firewall -----------------------------------------------------------------------------

test("the firewall is its own nftables table on the forward hook only, independent of Docker", () => {
  const script = read("deploy/host/receiveflow-metadata-firewall.sh");
  const code = script
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");

  assert.match(script, /^IMDS=169\.254\.169\.254$/m);
  assert.match(script, /^\t\ttype filter hook forward priority -10; policy accept;$/m);
  assert.match(script, /^\t\tip daddr \$IMDS counter drop$/m);
  assert.match(script, /^\t\tip daddr \$WIRESERVER counter drop$/m);
  assert.doesNotMatch(script, /hook (output|input|prerouting|postrouting)/, "the VM's own traffic is untouched");
  assert.doesNotMatch(code, /DOCKER|iptables|flush ruleset/);
  assert.match(script, /^set -eu$/m);
});

test("Docker can't start, and so no container can, before the firewall has loaded", () => {
  const unit = read("deploy/host/receiveflow-metadata-firewall.service");
  const dropIn = read("deploy/host/docker.service.d/10-receiveflow-metadata-firewall.conf");

  // The firewall unit runs first and never waits for Docker.
  assert.match(unit, /^Before=docker\.service containerd\.service$/m);
  assert.doesNotMatch(unit, /^(After|Requires|PartOf|BindsTo)=.*docker/m);
  assert.match(unit, /^Type=oneshot$/m);
  assert.match(unit, /^RemainAfterExit=yes$/m);
  assert.match(unit, /^ExecStop=\/usr\/local\/sbin\/receiveflow-metadata-firewall --remove$/m);
  assert.match(unit, /^RequiredBy=docker\.service$/m);
  // Docker requires it and waits for it, even if the unit was never enabled.
  assert.match(dropIn, /^\[Unit\]\nRequires=receiveflow-metadata-firewall\.service\nAfter=receiveflow-metadata-firewall\.service$/m);
});

// --- The network check ------------------------------------------------------------------------------

test("the network check expects exactly the Compose file's networks and tests every boundary", () => {
  const script = read("deploy/host/receiveflow-network-check.sh");
  const expected = /^for entry in (.+); do$/m.exec(script)?.[1].split(" ") ?? [];

  assert.deepEqual(
    Object.fromEntries(expected.map((entry) => entry.split(":"))),
    Object.fromEntries(LONG_RUNNING.map((name) => [name, [...(services[name].networks ?? [])].sort().join(",")])),
  );
  for (const line of [
    'expect open caddy web 80',
    'expect open web api 3000',
    'expect open api db 5432',
    'expect closed caddy "$API_IP" 3000',
    'expect closed caddy "$DB_IP" 5432',
    'expect closed web "$DB_IP" 5432',
  ]) {
    assert.ok(script.includes(line), line);
  }
  assert.match(script, /^for service in web api db; do\n  expect closed "\$service" "\$OUTSIDE_IP" 443/m);
  assert.match(script, /^for service in caddy web api db; do\n  expect closed "\$service" "\$IMDS" 80/m);
});

// --- Backups -----------------------------------------------------------------------------------------

test("the VM's backup role can only create blobs: no read, list, overwrite or delete", () => {
  const role = JSON.parse(read("deploy/azure/backup-writer-role.json"));

  assert.deepEqual(role.DataActions, ["Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action"]);
  assert.deepEqual(role.Actions, []);
  assert.deepEqual(role.NotActions, []);
  assert.deepEqual(role.NotDataActions, []);
  assert.equal(role.IsCustom, true);
});

test("Azure deletes backups 30 days after creation, in the backup container only", () => {
  const policy = JSON.parse(read("deploy/azure/backup-lifecycle-policy.json"));
  const container = /^AZURE_STORAGE_CONTAINER=(.+)$/m.exec(read("deploy/host/backup.env.example"))?.[1];

  assert.equal(policy.rules.length, 1);
  const [rule] = policy.rules;
  assert.equal(rule.enabled, true);
  assert.deepEqual(rule.definition.filters, { blobTypes: ["blockBlob"], prefixMatch: [`${container}/`] });
  assert.deepEqual(rule.definition.actions, { baseBlob: { delete: { daysAfterCreationGreaterThan: 30 } } });
});

test("the daily timer runs at a fixed time inside the alert window, and catches up after downtime", () => {
  const timer = read("deploy/host/receiveflow-backup.timer");
  const service = read("deploy/host/receiveflow-backup.service");
  const doc = read("docs/backup-and-restore.md");
  const script = read("deploy/host/receiveflow-backup.sh");

  assert.match(timer, /^OnCalendar=\*-\*-\* 01:15:00 UTC$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.doesNotMatch(timer, /RandomizedDelaySec/);
  assert.match(service, /^ExecStart=\/usr\/local\/sbin\/receiveflow-backup run daily$/m);
  assert.match(service, /^Requires=docker\.service$/m);
  assert.match(doc, /install -m 0755 deploy\/host\/receiveflow-backup\.sh \/usr\/local\/sbin\/receiveflow-backup$/m);
  // The same 26 hours in the script's status check and the Azure alert.
  assert.match(script, /^MAX_AGE_HOURS=26$/m);
  assert.match(doc, /lookback: 26 hours/);
  assert.match(doc, /ObjectKey has "\/receiveflow-backups\/daily\/"/);
});

test("backup.env.example holds exactly the settings the backup script accepts, and no secrets", () => {
  const example = read("deploy/host/backup.env.example");
  const keys = [...example.matchAll(/^([A-Z_]+)=/gm)].map((match) => match[1]).sort();
  const accepted = /^\s+(AZURE_STORAGE_ACCOUNT \| .+)\)$/m.exec(read("deploy/host/receiveflow-backup.sh"))?.[1].split(" | ").sort();

  assert.deepEqual(keys, accepted);
  const settings = example.split("\n").filter((line) => /^[A-Z_]+=/.test(line)).join("\n");
  assert.doesNotMatch(settings, /KEY|SECRET|PASSWORD|TOKEN/);
});

test("the backup service runs as root without capabilities, writing only its two directories", () => {
  const unit = read("deploy/host/receiveflow-backup.service");

  for (const line of [
    "ProtectSystem=strict",
    "StateDirectory=receiveflow",
    "ReadWritePaths=/var/backups/receiveflow",
    "ProtectHome=read-only",
    "PrivateTmp=yes",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
    "UMask=0077",
  ]) {
    assert.ok(unit.split("\n").includes(line), line);
  }
  assert.doesNotMatch(unit, /^(User|Group|DynamicUser|SupplementaryGroups)=/m, "root, never a docker-group user");
  assert.match(
    read("deploy/host/backup.env.example"),
    /^BACKUP_DIR=\/var\/backups\/receiveflow$/m,
    "the default backup directory is the one the unit can write",
  );
});

test("no container can reach the Docker socket", () => {
  assert.ok(!read("docker-compose.production.yml").includes("docker.sock"));
});

test("the storage account's documented network setup: selected networks, no keys, no anonymous access", () => {
  const doc = read("docs/backup-and-restore.md");
  const create = /az storage account create[\s\S]*?\n\n/.exec(doc)?.[0] ?? "";

  for (const flag of [
    "--allow-blob-public-access false",
    "--allow-shared-key-access false",
    "--public-network-access Enabled",
    "--default-action Deny",
    "--bypass None",
    "--min-tls-version TLS1_2",
  ]) {
    assert.ok(create.includes(flag), flag);
  }
  assert.match(doc, /--service-endpoints Microsoft\.Storage/);
});
