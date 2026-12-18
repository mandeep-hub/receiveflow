# Production deployment (Azure VM)

ReceiveFlow runs on one Ubuntu 24.04 VM with Docker Compose, from
[`docker-compose.production.yml`](../docker-compose.production.yml). The VM
builds nothing: it runs images built and tested by GitHub Actions and stored in
GitHub Container Registry (GHCR), pinned by digest.

Every Compose command in this document is written in full. Always pass the
production file and env file; the development `docker-compose.yml` is a
different stack.

```sh
docker compose -f docker-compose.production.yml --env-file .env.production <command>
```

Backups, restores and their monitoring are in
[`docs/backup-and-restore.md`](backup-and-restore.md).

## Traffic and networks

```
browser ──HTTPS──▶ caddy ──▶ web (Nginx) ──/api/──▶ api ──▶ db (PostgreSQL 16)
         :80 :443    │edge      proxy         app          data
                     ▼
               Let's Encrypt (ACME)
```

| Network | Members | Internet access |
|---|---|---|
| `edge` | caddy | Yes: Let's Encrypt only needs outbound HTTPS |
| `proxy` | caddy, web | No (`internal: true`) |
| `app` | web, api | No |
| `data` | api, db, migrate, grants, db-roles | No |

Caddy can't reach the API or the database, Nginx can't reach the database,
and the API and the database can't reach the internet.

**Client addresses.** Caddy is the first server clients reach. It discards any
`X-Forwarded-*` headers they send and sets its own; Nginx appends Caddy's
address to `X-Forwarded-For`. The API therefore trusts exactly two proxies
(`TRUST_PROXY=2`) and reads the real client address for its login and reset
limits. This only holds while Nginx and the API are unreachable from outside,
which is why nothing but Caddy publishes a port.

## Published ports

| Port | Service | Purpose |
|---|---|---|
| 80/tcp | caddy | Let's Encrypt HTTP challenges; everything else redirects to HTTPS |
| 443/tcp | caddy | The application |

Nothing else is published: not Nginx (80 in its container), the API (3000)
or PostgreSQL (5432). HTTP/3 (UDP 443) is turned off.

Docker's published ports bypass Ubuntu's `ufw`, so the Azure network security
group (NSG) is the real firewall. Allow inbound:

| Port | From |
|---|---|
| 80/tcp, 443/tcp | Internet |
| 22/tcp | Your own address only (or use Azure Bastion) |

and nothing else.

## Certificates

Caddy obtains and renews certificates for `receiveflow.dk` and
`www.receiveflow.dk` by itself, from the CA named by `ACME_CA`.

1. **Staging first.** `.env.production.example` starts with Let's Encrypt
   staging. Browsers will warn (the staging CA isn't trusted); check that
   both names got a certificate:
   `curl -skv https://receiveflow.dk/ 2>&1 | grep -i 'issuer'` shows a
   "(STAGING)" issuer.
2. **Then production.** Set
   `ACME_CA=https://acme-v02.api.letsencrypt.org/directory`, and restart:
   `docker compose … up -d --force-recreate caddy`. Caddy then requests
   trusted certificates.
3. **HSTS.** Starts at 300 seconds. After a few weeks without HTTPS problems,
   raise `HSTS_MAX_AGE` to `31536000` and recreate caddy. Subdomains and
   browser preload lists are deliberately not included.

Both DNS records (`receiveflow.dk` and `www.receiveflow.dk`) must point at the
VM's static public IP before Caddy starts, and port 80 must be open, or the
challenges fail. Don't add an AAAA (IPv6) record: Docker would make every IPv6
visitor appear as one address to the login limits.

Let's Encrypt no longer sends expiry warning emails, so watch expiry yourself.
Caddy renews about 30 days before expiry; this shows the current certificate's
end date, which should never be less than 30 days away:

```sh
echo | openssl s_client -connect receiveflow.dk:443 -servername receiveflow.dk 2>/dev/null |
  openssl x509 -noout -enddate
```

## Persistent volumes

| Volume | Holds | If lost |
|---|---|---|
| `receiveflow-prod-pgdata` | The database (in its `pgdata/` subdirectory) | Restore from backup |
| `receiveflow-prod-caddy-data` | Certificates, private keys, ACME account | Caddy requests new certificates; repeated loss can hit Let's Encrypt's rate limits |
| `receiveflow-prod-caddy-config` | Caddy's saved configuration | Nothing; Caddy rewrites it |

All three are **external**: Compose never creates them, refuses to start if one
is missing, and `docker compose down -v` can't delete them. They live in
`/var/lib/docker/volumes` on the VM's OS disk, which survives reboots and
deallocation. Never move Docker's data directory to the temporary resource
disk (`/mnt`); Azure wipes that disk.

### Why an empty replacement database is dangerous

The PostgreSQL image creates a new, empty database whenever its data directory
is empty. If the database volume were deleted and then created again (by hand,
after following an old instruction, or after Docker was reinstalled), the
stack would start normally against an empty database: no error, every
receiving gone from view, and new data mixing with nothing.

Three safeguards prevent that:

1. **The db container refuses.**
   [`deploy/postgres/guarded-entrypoint.sh`](../deploy/postgres/guarded-entrypoint.sh)
   starts PostgreSQL only if the volume already holds a database, or carries the
   one-time marker file `receiveflow-initialize-new-database`. Otherwise the db
   container exits with `REFUSING TO START`, and the API, which waits for a
   healthy database, never starts. This holds however the stack was started,
   including after a reboot.
2. **Volumes are created only by a script, once.**
   [`deploy/host/receiveflow-volumes.sh`](../deploy/host/receiveflow-volumes.sh)
   `create` refuses if any volume, or a record of an earlier `create`, exists.
   It labels each volume (`org.receiveflow.volume`), places the marker in the
   new database volume, and records each volume's creation time in
   `/etc/receiveflow/volumes.created`, outside Docker's data directory.
3. **Every start is preceded by a check.** `receiveflow-volumes.sh check`
   fails if a volume is missing, lacks the label (it was created by hand), or
   has a different creation time from the record (it was deleted and replaced),
   or if the database volume is empty without the marker.

### First-time creation (once, on a new VM)

Run as root from the deployment directory (`/opt/receiveflow`):

```sh
cd /opt/receiveflow
sudo deploy/host/receiveflow-volumes.sh create
```

Expected output:

```
receiveflow-volumes: created receiveflow-prod-pgdata
receiveflow-volumes: created receiveflow-prod-caddy-data
receiveflow-volumes: created receiveflow-prod-caddy-config
receiveflow-volumes: recorded in /etc/receiveflow/volumes.created
NEW   receiveflow-prod-pgdata: empty; db will create a NEW, EMPTY database on its next start
NEW   receiveflow-prod-caddy-data: no certificates yet; Caddy will request them
OK    receiveflow-prod-caddy-config
receiveflow-volumes: check passed
```

Then verify:

```sh
docker volume ls --filter label=org.receiveflow.volume        # exactly the three volumes
sudo cat /etc/receiveflow/volumes.created                     # the three names and creation times
docker volume inspect --format '{{.Name}} {{.Driver}} {{.Labels}}' \
  receiveflow-prod-pgdata receiveflow-prod-caddy-data receiveflow-prod-caddy-config
```

On the first `up -d db`, the db log shows that the new database was requested:

```sh
docker compose -f docker-compose.production.yml --env-file .env.production logs db | grep receiveflow:
# receiveflow: creating a NEW, EMPTY database, as requested. The marker is now removed.
```

After that, `sudo deploy/host/receiveflow-volumes.sh check` must show
`OK    receiveflow-prod-pgdata: database present (PostgreSQL 16)`, and once
Caddy has its certificates, `OK    receiveflow-prod-caddy-data: certificates present`.

### Before every start, and after every reboot

```sh
sudo deploy/host/receiveflow-volumes.sh check
```

Start the stack only if it ends with `check passed`. If it reports `FAIL`:

- **Don't** run `docker volume create`, `receiveflow-volumes.sh create` or
  `arm-new-database`, and don't delete anything.
- Look at what exists: `docker volume ls`, `sudo ls -la /var/lib/docker/volumes`.
- A missing or replaced database volume means its data is gone from this VM:
  restore from the latest backup ([`docs/backup-and-restore.md`](backup-and-restore.md),
  "Restore after the database volume was lost").

Three more commands exist for those situations, each after a typed
confirmation, and for nothing else:

- `recreate VOLUME` creates one volume that is gone, records it, and for the
  database volume places the marker. It refuses if the volume exists.
- `arm-new-database` places the marker in an empty database volume.
- `record` accepts the current volumes as the production ones.

Never run `docker volume rm`, `docker volume prune` or
`docker system prune --volumes` on this VM. The certificate private keys in
`receiveflow-prod-caddy-data` are readable by root only.

### How the guarded entrypoint handles PostgreSQL 16

The db service's entrypoint is
[`deploy/postgres/guarded-entrypoint.sh`](../deploy/postgres/guarded-entrypoint.sh).
It runs as root inside the container, makes one decision, and then either
hands over to the PostgreSQL image's own `docker-entrypoint.sh` with the same
arguments (`exec`, so PostgreSQL becomes the container's main process) or
stops. It never runs `initdb` itself and never deletes anything except its
own marker. `PGDATA` is `/var/lib/postgresql/data/pgdata`: a subdirectory of
the volume, so the marker can sit beside it (`initdb` needs an empty
directory).

| State of the volume when the container starts | Guard | What follows |
|---|---|---|
| `pgdata/PG_VERSION` exists (a database is there) | Hands over at once | The image's entrypoint sees an existing database and skips all initialization: `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` and `/docker-entrypoint-initdb.d` are ignored. PostgreSQL 16 starts on the existing files; after an unclean stop it replays its write-ahead log first (normal crash recovery). |
| `pgdata/` has files but no `PG_VERSION` | **Refuses**, even if the marker is present | Nothing runs. A damaged or half-copied directory is never initialized over. |
| Empty, marker present | Removes the marker, hands over | **PostgreSQL 16 initialization**: the image's entrypoint creates `pgdata/` (owned by `postgres`, mode 0700), runs `initdb` (which writes `PG_VERSION` = `16`), sets the `postgres` superuser's password from `POSTGRES_PASSWORD`, creates the `receiveflow` database, stops its temporary setup server and starts PostgreSQL. The log shows `creating a NEW, EMPTY database, as requested`. |
| Empty, no marker | **Refuses** | Nothing runs; the log shows `REFUSING TO START`. |

**Normal restarts** (`docker compose restart db`, `up -d` recreating the
container, a new 16.x image, Docker restarts, VM reboots) all hit the first
row: the guard sees `PG_VERSION` and steps aside; the data is untouched.
Changing a `POSTGRES_*` setting later has no effect on an existing database;
passwords change through `db-roles` ("Passwords and administrator recovery").

**A database directory from another major version** (for example one whose
`PG_VERSION` says `15` or `17`) also hits the first row. PostgreSQL 16 then
refuses to start with "database files are incompatible with server": nothing
is initialized or overwritten. Major upgrades need a dump and restore.

**Why no second cluster can appear:**

- A second cluster would need an empty data directory to initialize, and an
  empty directory without the marker is refused. That covers every way one
  can appear: a lost volume recreated by hand, a volume renamed in the
  Compose file, a changed `PGDATA` path, or a removed volume mount (Docker
  would then supply an anonymous, empty volume, because the image declares
  one).
- The marker exists only where `receiveflow-volumes.sh` put it (`create`,
  `arm-new-database`, `recreate`), each of which refuses a volume that isn't
  empty, and it is removed as initialization starts, so it allows exactly
  one.
- The guard refuses a `PGDATA` outside the volume, and unit tests pin
  `PGDATA`, the entrypoint, the mount and the marker name.
- A restore (docs/backup-and-restore.md) creates a second *database*
  (`receiveflow_restore_<ID>`) inside the same cluster, never a second cluster.

**If the first initialization fails part-way** (for example the container is
killed during setup): if `initdb` itself failed, it removes what it wrote,
the directory is empty again, and the next start is refused because the
marker is gone; place it again with `arm-new-database`. If it failed after
`initdb`, `PG_VERSION` exists, PostgreSQL starts, and `db-roles` then fails
because the `receiveflow` database is missing. On a first setup there is no
data yet, so start that volume over: `docker compose … down`,
`docker volume rm receiveflow-prod-pgdata`, then
`sudo deploy/host/receiveflow-volumes.sh recreate receiveflow-prod-pgdata`.
Never do that once real data exists.

## Images by digest

A tag such as `:latest` or `:main` can point to a different image tomorrow; a
digest (`@sha256:…`) can't. Production runs only the exact images that
passed CI.

1. **Publish.** In GitHub: Actions → Publish images → Run workflow, on
   `main`, typing `publish`. It runs all of CI, builds `receiveflow-api`,
   `receiveflow-web` (with `VITE_API_URL=https://receiveflow.dk/api`) and
   `receiveflow-migrate` for `linux/amd64`, pushes them to `ghcr.io/<owner>/…`
   tagged `sha-<commit>`, scans the pushed digests, and prints the three
   `.env.production` lines in the run summary (also kept as the artifact
   `image-digests-<commit>`). Use them only if the run's "Record the digests"
   job succeeded. Details, permissions and the one-time GHCR settings:
   [ci-cd.md](ci-cd.md).
2. **Record.** Put the three lines in `.env.production`:
   ```sh
   API_IMAGE=ghcr.io/<owner>/receiveflow-api@sha256:<digest>
   WEB_IMAGE=ghcr.io/<owner>/receiveflow-web@sha256:<digest>
   MIGRATE_IMAGE=ghcr.io/<owner>/receiveflow-migrate@sha256:<digest>
   ```
   Keep the previous three lines (commented out) for rollback, and note the
   commit and date.
3. **Pull, logging in only for the pull.** The packages are private. Log in
   with a token from your password manager, pull, log out, so no registry
   credential stays on the VM:
   ```sh
   docker login ghcr.io -u <github-user> --password-stdin   # paste the token, then Ctrl+D
   docker compose -f docker-compose.production.yml --env-file .env.production --profile ops pull
   docker logout ghcr.io
   ```
   The token is a classic personal access token with only `read:packages`,
   an expiry of 90 days at most, ideally from a separate GitHub account that
   can read only these three packages. GHCR doesn't accept fine-grained
   tokens. Running containers and reboots need no registry access.
4. **Check.** `docker image inspect --format '{{index .RepoDigests 0}}' <image>`
   must show the digest from step 2.
5. **Deploy.** Back up, check the volumes, run the migrations and grants,
   start the new version, then run the network check:
   ```sh
   sudo receiveflow-backup run manual
   sudo deploy/host/receiveflow-volumes.sh check
   docker compose -f docker-compose.production.yml --env-file .env.production run --rm migrate
   docker compose -f docker-compose.production.yml --env-file .env.production run --rm grants
   docker compose -f docker-compose.production.yml --env-file .env.production up -d
   sudo deploy/host/receiveflow-network-check.sh
   ```
6. **Roll back** by putting the previous digests back and running `up -d`.
   That is only safe when the release added no migration; otherwise restore
   the backup taken in step 5.

Caddy and PostgreSQL are pinned the same way (`CADDY_IMAGE`,
`POSTGRES_IMAGE`), by version and digest. Update them deliberately, one at a
time, and only PostgreSQL 16 minor versions without a dump and restore.

## Managed identity: containers are blocked from it

The VM's managed identity (for uploading backups to Blob Storage) gets its
tokens from the Azure metadata service at `169.254.169.254`. Any process
that can reach that address can get a token, so containers must not reach
it, from the moment they start.

### The rules

[`deploy/host/receiveflow-metadata-firewall.sh`](../deploy/host/receiveflow-metadata-firewall.sh)
loads one nftables table of its own, `inet receiveflow_metadata`, with a chain
on the **forward** hook that drops traffic to `169.254.169.254`, and to
Azure's host endpoint `168.63.129.16` except DNS (port 53, which Docker's DNS
uses for Caddy's lookups). Traffic from containers to the outside world is
forwarded traffic; the VM's own processes send through the output hook, which
the table doesn't touch. So the backup service, which runs on the VM as root
and not in a container, still gets its token.

The table doesn't use or depend on any Docker chain, so it can be loaded
before Docker starts, works with either of Docker's firewall backends, and
Docker never changes or removes it.

### Boot ordering: Docker can't start without it

Two systemd files tie Docker to the firewall:

| File | Installed as | Says |
|---|---|---|
| [`receiveflow-metadata-firewall.service`](../deploy/host/receiveflow-metadata-firewall.service) | `/etc/systemd/system/receiveflow-metadata-firewall.service` | Oneshot that loads and checks the rules; `Before=docker.service containerd.service`; `RequiredBy=docker.service` |
| [`docker.service.d/10-receiveflow-metadata-firewall.conf`](../deploy/host/docker.service.d/10-receiveflow-metadata-firewall.conf) | `/etc/systemd/system/docker.service.d/10-receiveflow-metadata-firewall.conf` | Drop-in for Docker: `Requires=` and `After=receiveflow-metadata-firewall.service` |

`Requires=` makes every start of Docker (at boot, by hand, or through
`docker.socket`) start the firewall unit too, and Docker doesn't start if it
fails. `After=` makes Docker wait until the rules are loaded and checked.
Containers are only ever started by Docker (restart policies at boot, or
Compose), so no container can run before the rules are in place. The drop-in
is what enforces this; it keeps working even if someone disables the firewall
unit.

| Event | What happens |
|---|---|
| VM boot | The firewall unit loads and checks the rules. Only then does Docker start and restart the containers. If the firewall unit fails, Docker reports `Dependency failed` and stays down, with every container. |
| `systemctl restart docker` (or a Docker upgrade) | The rules stay in place throughout; they don't belong to Docker. The firewall unit is already active, so nothing reruns. |
| `systemctl reload receiveflow-metadata-firewall` | Reloads the rules in one atomic step. Docker is untouched. Use this after editing the script. |
| `systemctl stop` / `restart receiveflow-metadata-firewall` | systemd stops Docker, and with it every container, first; then it removes the rules. `restart` loads them again before starting Docker. Avoid it on a running system: use `reload`. |
| Someone runs `nft flush ruleset` | The rules are gone (and so are Docker's). `--check` fails; run `systemctl reload receiveflow-metadata-firewall` and `systemctl restart docker`. |

Don't enable Ubuntu's `nftables.service`: its `/etc/nftables.conf` starts with
`flush ruleset`. Ubuntu's `ufw` isn't used on this VM (Docker's published
ports bypass it; the NSG is the firewall).

### Install (before the first container starts)

```sh
cd /opt/receiveflow
sudo apt-get install -y nftables            # the nft command; doesn't enable nftables.service
sudo install -m 0755 deploy/host/receiveflow-metadata-firewall.sh /usr/local/sbin/receiveflow-metadata-firewall
sudo install -m 0644 deploy/host/receiveflow-metadata-firewall.service /etc/systemd/system/
sudo install -d -m 0755 /etc/systemd/system/docker.service.d
sudo install -m 0644 deploy/host/docker.service.d/10-receiveflow-metadata-firewall.conf /etc/systemd/system/docker.service.d/
sudo systemctl daemon-reload
sudo systemctl enable receiveflow-metadata-firewall.service
sudo systemctl restart docker               # stops Docker, loads the rules, starts Docker
```

### Verify, after installing and after every reboot

```sh
sudo receiveflow-metadata-firewall --check
# receiveflow-metadata-firewall: rules loaded
systemctl is-active receiveflow-metadata-firewall docker
# active
# active
systemctl show docker -p Requires -p After | grep -o receiveflow-metadata-firewall.service
# receiveflow-metadata-firewall.service   (twice: in Requires and in After)
journalctl -b -o short-monotonic -u receiveflow-metadata-firewall -u docker | head
# the firewall's "... is dropped, except DNS" line comes before Docker's "Starting"
sudo nft list table inet receiveflow_metadata
```

The network check below then tests the block from inside every container.

Before go-live, rehearse a failure once: `sudo chmod -x
/usr/local/sbin/receiveflow-metadata-firewall && sudo systemctl restart
receiveflow-metadata-firewall`. Docker must stop and
`systemctl status docker` show `Dependency failed`. Then `sudo chmod +x
/usr/local/sbin/receiveflow-metadata-firewall && sudo systemctl start docker`.

### If the firewall unit fails and Docker can't start

This is the design working as intended: rather than run containers that
could reach the managed identity, Docker stays down, and so does
ReceiveFlow. Data is safe: the volumes are untouched, and PostgreSQL either
stopped cleanly with Docker or recovers from its log on the next start.

**The recovery is to repair the firewall, not to start Docker without it.**
Don't remove or rename the Docker drop-in, mask or disable the firewall unit,
edit the unit to `ExecStart=/bin/true`, start `dockerd` by hand, or run
`systemctl start docker --job-mode=ignore-dependencies`. Each of these would
start every container with access to the identity's tokens.

1. **Get in.** SSH doesn't depend on Docker. If SSH is unavailable too, use
   the Azure portal's Serial Console for the VM (it needs the VM's boot
   diagnostics enabled; a local password-based admin account is required for
   the serial login).
2. **See why it failed.**
   ```sh
   systemctl status receiveflow-metadata-firewall docker --no-pager
   journalctl -b -u receiveflow-metadata-firewall --no-pager
   sudo /usr/local/sbin/receiveflow-metadata-firewall; echo "exit $?"
   ```
3. **Fix the cause.** The usual ones:

   | Message | Cause | Fix |
   |---|---|---|
   | `nft not found` | The `nftables` package was removed | `sudo apt-get install -y nftables` |
   | `No such file or directory` / `Permission denied` for `/usr/local/sbin/receiveflow-metadata-firewall` | Script missing or not executable | Reinstall it from the bundle: `sudo install -m 0755 /opt/receiveflow/deploy/host/receiveflow-metadata-firewall.sh /usr/local/sbin/receiveflow-metadata-firewall` |
   | An `nft` syntax error | The script was edited | Reinstall the reviewed version from the bundle (as above), or from Git at the deployed commit |
   | `Could not process rule: No such file or directory` / `Operation not supported` | The kernel lacks nftables support (rare; after a kernel change) | `sudo modprobe nf_tables`; if that fails, boot the previous kernel from the GRUB menu in the Serial Console, then investigate the kernel update |
   | `Read-only file system`, or a full disk | Disk problems | `df -h`, `findmnt /`; free space or repair the disk first |

4. **Start it again, in order,** and check:
   ```sh
   sudo systemctl start receiveflow-metadata-firewall
   sudo receiveflow-metadata-firewall --check     # must print: rules loaded
   sudo systemctl start docker                   # the containers come back with their restart policies
   sudo deploy/host/receiveflow-volumes.sh check
   sudo deploy/host/receiveflow-network-check.sh  # includes the metadata block from every container
   ```
5. **Record it:** what failed, why, and when the stack was down.

**The one exception**, when the firewall can't be repaired soon and the
outage can't wait: remove the thing the firewall protects instead of the
firewall. Only the owner of the Azure subscription should decide this, and it
should be recorded:

1. In Azure, remove the managed identity from the VM (or its role assignment
   on the backup container). Then no process on the VM can obtain a storage
   token, so nothing is left for containers to steal.
2. Only then let Docker start without the firewall unit, for as short a time
   as possible, e.g. by moving the drop-in aside and running `systemctl
   daemon-reload && systemctl start docker`.
3. Daily backups now fail (they need the identity) and the "no backup" alert
   fires: take manual backups instead (docs/backup-and-restore.md, "Backups
   while the identity is removed").
4. When the firewall works again: put the drop-in back, `daemon-reload`,
   `systemctl restart docker`, run the checks in step 4 above, and only then
   restore the identity and its role assignment.

## Network checks

[`deploy/host/receiveflow-network-check.sh`](../deploy/host/receiveflow-network-check.sh)
tests every connection the design allows and every one it blocks. Run it as
root from the deployment directory after the first `up -d`, after every
deploy and after every reboot:

```sh
cd /opt/receiveflow
sudo deploy/host/receiveflow-network-check.sh
```

Each probe runs a throwaway container inside the network namespace of the
container under test (`docker run --network container:<id>`), so it sees
exactly that container's networks, DNS and firewall rules without needing
tools in it. The probe uses the PostgreSQL image already on the VM, runs as
`nobody` without capabilities, and opens one TCP connection without sending
anything. Blocked connections are tested by IP address as well as by name, so
a missing DNS name can't hide an open route. It ends with
`All network checks passed.` or exits with an error.

| # | From | To | Expected | Why |
|---|---|---|---|---|
| 1 | networks | `edge` not internal; `proxy`, `app`, `data` internal | as stated | Only `edge` has a route out |
| 2 | each container | its networks: caddy `edge,proxy`; web `app,proxy`; api `app,data`; db `data` | exactly those | Membership is the isolation |
| 3 | containers | published ports | caddy `80/tcp 443/tcp`; others none | Only Caddy is reachable from outside |
| 4 | VM | listening TCP sockets | only 22, 80, 443 besides loopback | Nothing else listens publicly |
| 5 | caddy | `web:80` | open | Caddy → Nginx |
| 6 | web | `api:3000` | open | Nginx → API |
| 7 | api | `db:5432` | open | API → PostgreSQL |
| 8 | caddy | `acme-v02.api.letsencrypt.org:443` | open | Certificates (also tests public DNS) |
| 9 | caddy | `168.63.129.16:53` | open | Azure DNS, the firewall's one exception |
| 10 | grants, db-roles, migrate | `db:5432` | open | One-off jobs reach the database |
| 11 | caddy | API's IP `:3000` | blocked | Caddy only talks to Nginx |
| 12 | caddy | db's IP `:5432` | blocked | |
| 13 | web | db's IP `:5432` | blocked | Nginx only talks to the API |
| 14 | web, api, db | a public IP `:443` | blocked | No internet access |
| 15 | caddy, web, api, db | `169.254.169.254:80` | blocked | Metadata service (managed identity) |
| 16 | caddy, web, api, db | `168.63.129.16:80` | blocked | Azure host endpoint |
| 17 | VM itself | `http://169.254.169.254/metadata/instance` | HTTP 200 | The backup service still gets tokens |
| 18 | VM | `receiveflow-metadata-firewall --check` | rules loaded | |

Line 15 for caddy is the decisive metadata test: caddy is the only container
with a route out, so only the firewall stops it. To see it by hand:

```sh
# From Caddy: must fail after 3 seconds ("download timed out"), never print JSON.
docker compose -f docker-compose.production.yml --env-file .env.production exec caddy \
  wget -q -T 3 -O /dev/null --header 'Metadata: true' \
  'http://169.254.169.254/metadata/instance?api-version=2021-02-01'; echo "exit $?"

# From the VM itself: must print 200. (-o /dev/null: the reply isn't needed.)
curl -s -o /dev/null -w '%{http_code}\n' --max-time 5 -H 'Metadata: true' \
  'http://169.254.169.254/metadata/instance?api-version=2021-02-01'

# The firewall's counter rises with each blocked attempt:
sudo nft list chain inet receiveflow_metadata forward
```

**From outside the VM** (your own computer, not the VM), after DNS points to
it:

```sh
nc -zv -w 5 receiveflow.dk 80                    # must connect
nc -zv -w 5 receiveflow.dk 443                   # must connect
for port in 3000 5432 8080 2019; do nc -zv -w 5 receiveflow.dk $port; done   # each must fail
nc -zv -w 5 receiveflow.dk 22                    # connects only from your allowed address
curl -sI http://receiveflow.dk/ | head -3        # 308 redirect to https://receiveflow.dk/
curl -skI https://www.receiveflow.dk/ | head -3  # 301 redirect to https://receiveflow.dk/
curl -skI https://receiveflow.dk/ | grep -i strict-transport-security
```

(`-k` only while on Let's Encrypt staging.) Port 2019 is Caddy's admin API,
which is turned off; 8080 stands for anything else.

## First-time setup

1. VM: Ubuntu 24.04, 2 vCPUs and 4 GiB of memory (see "Resource limits"),
   static public IP, NSG as above. Install Docker Engine and the Compose
   plugin; don't start any containers yet. Check the architecture: `uname -m`
   must print `x86_64`, because the published images are `linux/amd64` only
   (an Azure size with a `p` in its name, such as `Standard_B2pls_v2`, is Arm
   and prints `aarch64`; see [ci-cd.md](ci-cd.md), "Limits").
2. Copy the deployment bundle to `/opt/receiveflow`:
   `docker-compose.production.yml`, `.env.production.example`, `deploy/` and
   `docs/`. No source code is needed. Every command below runs from there.
3. Install the metadata firewall and its Docker drop-in, and verify it
   ("Managed identity").
4. `sudo install -m 0600 .env.production.example .env.production`, then fill
   it in. The three passwords must differ; generate each with
   `openssl rand -hex 32`.
5. Create and check the three volumes, once:
   `sudo deploy/host/receiveflow-volumes.sh create` ("Persistent volumes").
6. Pull the images ("Images by digest").
7. Start the database (its log must show `creating a NEW, EMPTY database, as
   requested`), create the roles, apply the migrations and grants:
   ```sh
   docker compose -f docker-compose.production.yml --env-file .env.production up -d db
   docker compose -f docker-compose.production.yml --env-file .env.production run --rm db-roles
   docker compose -f docker-compose.production.yml --env-file .env.production run --rm migrate
   docker compose -f docker-compose.production.yml --env-file .env.production run --rm grants
   ```
8. `sudo deploy/host/receiveflow-volumes.sh check` must now show the database
   as present. Start everything, with Let's Encrypt staging:
   `docker compose -f docker-compose.production.yml --env-file .env.production up -d`
9. `sudo deploy/host/receiveflow-network-check.sh`, then the checks from
   outside ("Network checks").
10. Create the first administrator:
    ```sh
    docker compose -f docker-compose.production.yml --env-file .env.production exec api node dist/scripts/create-admin.js
    ```
11. Set up backups and their alerts
    ([`backup-and-restore.md`](backup-and-restore.md)), and rehearse a restore
    of the first backup, before entering real data.
12. Validate HTTPS, the redirects, login and the client-address limits; reboot
    the VM once and repeat the firewall, volume and network checks; then
    switch to the production CA.

## Passwords and administrator recovery

Email is disabled (`MAIL_TRANSPORT=disabled`), so the Forgot Password page
tells users to contact an administrator. An administrator resets warehouse
users on the Users page. If no administrator can log in:

```sh
docker compose -f docker-compose.production.yml --env-file .env.production exec api node dist/scripts/recover-admin-password.js
```

To rotate a database password: change it in `.env.production`, run
`run --rm db-roles`, then recreate the services that use it
(`up -d --force-recreate api` for the app password).

## Logs

Every container logs to Docker's `local` driver, which rotates and compresses:
at most 5 × 10 MB per container. Caddy writes one JSON line per request
without request or response headers. View with
`docker compose … logs -f caddy` (or `api`, `web`, `db`).

## Resource limits

The VM has 4 GiB. The kernel reports a little less as usable (about
3,800 MiB; check with `free -m`), and Azure's Ubuntu images have no swap, so
memory is a hard ceiling.

Container limits are ceilings, not reservations: memory a container doesn't
use stays available to others and to the page cache. A container that
reaches its limit is killed and restarted on its own (`restart:
unless-stopped`) without affecting the others. The real danger is the *sum*:
if the containers together, plus the OS, use more than the VM has, the
kernel's out-of-memory killer picks a victim anywhere, possibly PostgreSQL or
Docker itself. So the limits are chosen to add up to less than the VM, with
room to spare even while a migration runs.

| Service | CPUs | Memory | Typical use | Why this limit |
|---|---|---|---|---|
| db | 1.5 | 1024 MiB | 300–500 MiB | `shared_buffers=256MB`; at most 50 connections (the app role may use 25, but its pool opens at most 10; owner 10; superuser 3), each 5–10 MiB plus `work_mem` (4 MB) per sort; index builds in migrations use `maintenance_work_mem` (64 MB). The rest is its share of the file cache, reclaimed under pressure. Backups (`pg_dump` via `exec`) run inside this container and count here. |
| api | 1.0 | 512 MiB | 100–200 MiB | Node.js with its heap capped at 320 MiB (`NODE_OPTIONS=--max-old-space-size=320`), so V8 collects garbage instead of hitting the limit. Excel imports are read in the browser; the API receives at most 256 KB of JSON (500 rows) per import. |
| caddy | 0.5 | 256 MiB | 30–60 MiB | Certificate renewals briefly need more. |
| web | 0.5 | 128 MiB | 10–20 MiB | Nginx serving static files and proxying. |
| migrate | 1.0 | 512 MiB | 150–300 MiB | One-off: Prisma's CLI and schema engine, during deploys only. |
| grants, db-roles | 0.5 | 128 MiB each | < 30 MiB | One-off `psql`, run one at a time, after migrate. |

The memory budget, assuming the OS, Docker, the Azure agent, SSH and the
journal use about 700 MiB (measure with `free -m` on the VM before the first
start):

| | Normal running | During a deploy (migrate running) |
|---|---|---|
| OS, Docker, Azure agent | ~700 MiB | ~700 MiB |
| db + api + caddy + web limits | 1,920 MiB | 1,920 MiB |
| migrate limit | — | 512 MiB |
| **Worst case, all at their limits** | **~2,620 MiB** | **~3,130 MiB** |
| **Left, of ~3,800 MiB** | **~1,180 MiB** | **~670 MiB** |

The earlier limits (db 1,536 MiB, api 768 MiB) added up to 2,688 MiB, and
with migrate and the OS to about 3,900 MiB: more than the VM has, with nothing
to spare. They were lowered to the figures above.

**Temporary workloads.** Migrations (`migrate`, then `grants`) fit in the
deploy budget above. Purchase order imports aren't a separate workload: they
are ordinary API requests within the API's limit. Anything bigger doesn't
belong on this VM while the stack runs. The exception is the restore
rehearsal (`receiveflow-restore rehearse`, docs/backup-and-restore.md): one
throwaway PostgreSQL container capped at 512 MiB and without network, which
fits in the ~1,180 MiB left in normal running. Never run it during a deploy,
and never run a second copy of the stack here. The same rehearsal can run on
any other machine with Docker instead.

**CPU.** The CPU limits add up to more than the VM's 2 vCPUs. That's
intended: a CPU limit only caps one container's share, nothing is reserved,
and the services are rarely busy at the same time. On a burstable B-series VM,
sustained load uses up CPU credits; watch the "CPU Credits Remaining" metric.

**Watching it.** `docker stats --no-stream` shows each container's use against
its limit; `free -m` shows the VM's. A container restarting with exit code 137
was killed at its limit: `docker inspect --format '{{.State.OOMKilled}}'
<container>`. If PostgreSQL regularly runs near 1 GiB, move to an 8 GiB VM
and raise its limit and `shared_buffers` together.

Every service also has `no-new-privileges`, and all but PostgreSQL drop Linux
capabilities; Caddy, Nginx and the API run with a read-only root filesystem.
