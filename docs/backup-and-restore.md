# Backups and restores

ReceiveFlow's database is backed up daily to Azure Blob Storage, kept for 30
days, and restored with a checked, reversible procedure. This document covers
the design, the one-time Azure and VM setup, monitoring, and every restore
situation. The general deployment is in
[`production-deployment.md`](production-deployment.md).

Every Compose command is written in full, from the deployment directory
`/opt/receiveflow`. Azure commands (`az …`) are run by a person with Owner
rights on the resource group, from their own computer or Azure Cloud Shell;
nothing here runs them automatically.

## Design

```
            VM (root, systemd timer 01:15 UTC)                        Azure Storage account
 ┌───────────────────────────────────────────────┐            ┌────────────────────────────────┐
 │ receiveflow-backup                            │            │ container receiveflow-backups   │
 │  1 docker compose exec db pg_dump ──▶ file    │            │  daily/2026/12/receiveflow-…   │
 │  2 check: schema objects, migration history   │  HTTPS     │  manual/…  pre-restore/…       │
 │  3 token from 169.254.169.254 (VM identity) ──┼──────────▶ │  create-only, Content-MD5,     │
 │  4 one Put Blob, If-None-Match: *             │  Put Blob  │  sha256 in metadata            │
 │  5 keep 2 newest dumps in /var/backups/…      │            │  lifecycle: delete at 30 days  │
 └───────────────────────────────────────────────┘            │  soft delete 14 days, lock     │
   containers: blocked from 169.254.169.254                   └──────────────┬─────────────────┘
                                                                             │ logs
                                                                  Log Analytics ─▶ alerts (email)
```

| | |
|---|---|
| What | The `receiveflow` database: every table, sequence, permission and the migration history (`pg_dump` custom format, compressed) |
| When | Daily at 01:15 UTC; also before every deploy (`manual`) and before every restore (`pre-restore`) |
| Kept | 30 days in Azure (then deleted by a lifecycle rule; recoverable for 14 more days through soft delete), plus the 2 newest dumps on the VM |
| Recovery point | At most 24 hours of data lost, less if a manual backup is newer |
| Recovery time | About 30–60 minutes for a database of this size, most of it checks |

**Not in the backup**, and how each is recovered:

| Item | Where it is kept instead |
|---|---|
| `.env.production` (database passwords, image digests) | A password manager, updated whenever it changes. Without it, a new VM needs new passwords (that works: `db-roles` sets them) and the digests from the GitHub Actions run |
| `/etc/receiveflow/backup.env` | Rebuilt from `deploy/host/backup.env.example` (no secrets) |
| TLS certificates (`receiveflow-prod-caddy-data`) | Not needed: Caddy requests new ones |
| Container images | GHCR, by digest |

### Why the VM can't destroy its own backups

The VM's managed identity has one permission, on one container:
`Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action`
(the custom role [`deploy/azure/backup-writer-role.json`](../deploy/azure/backup-writer-role.json)).
That creates new blobs and nothing else. The built-in "Storage Blob Data
Contributor" role was rejected: it can also overwrite, delete and list.

Consequences, by design:

- **No overwrites.** Uploads carry `If-None-Match: *`, and the role couldn't
  overwrite anyway.
- **One request per backup.** Block uploads (Put Block, Put Block List) need
  the write permission the role lacks, so each backup is a single Put Blob,
  limited to 5,000 MiB. The script refuses larger dumps; today's database is
  far smaller. Before dumps approach 4 GB, the design needs revisiting.
- **The VM can't read or list backups.** Restores use a person's own Azure
  login with read access (below), never the VM's identity.
- **Integrity.** Azure checks each upload against its `Content-MD5` and
  rejects a corrupted transfer; the SHA-256 checksum is stored in the blob's
  metadata (`sha256`) and checked again before every restore.

Retention is enforced by Azure, not the VM: a lifecycle rule
([`deploy/azure/backup-lifecycle-policy.json`](../deploy/azure/backup-lifecycle-policy.json))
deletes blobs 30 days after creation (it runs once a day, so up to a day
later). Blob and container soft delete keep deleted data recoverable for 14
days, whoever deleted it. A `CanNotDelete` lock stops the storage account
itself from being deleted. Immutable (WORM) storage was considered and
rejected: Azure's lifecycle rules can't delete blobs under an immutability
policy, so 30-day retention would be impossible.

### What makes a backup valid

Empty tables are valid: a new installation, or one where a table simply has
no rows yet, backs up like any other. No table is required to contain data,
except the migration history. Before uploading, `receiveflow-backup` checks:

| Check | How | Fails when |
|---|---|---|
| The migration history is present | Queries `_prisma_migrations` before and after dumping, and requires its data entry in the dump | No applied migration, or the dump lacks that table's data. An unfinished migration doesn't fail the backup: it makes it an *emergency* backup (below) |
| Every schema object is in the dump | Reads the database's own catalog: tables, enum types, sequences, primary, unique and foreign keys, indexes. Each must have its entry in `pg_restore --list` | The dump lacks anything the database has |
| The expected application is there | The catalog must contain the ten application tables (the permission manifest's) and three enum types (the Prisma schema's); a unit test keeps those lists in step | A dump of the wrong, or an empty, database |
| The file is usable | Size between 1 KiB and 5,000 MiB; `pg_restore` reads it back | A truncated or unreadable dump |

Comparing with the live catalog means migrations that add, rename or drop
objects need no change to the backup script. CHECK and NOT NULL constraints
are part of their table's entry, so they are covered by it.

The number of applied migrations and the newest one's name are stored with
the blob (`migrations`, `latest_migration` metadata) and in
`/var/lib/receiveflow/backup-last-success`, which helps pick a backup that
matches a given release.

`receiveflow-restore verify` makes the same checks on a downloaded file,
without a database: the ten tables, their primary keys, the three enum types
and the migration history's data. `rehearse` and `restore` then also require
at least one applied migration, and no unfinished one, in the restored
database.

### Normal and emergency backups

Prisma records each migration in `_prisma_migrations`. A row with neither
`finished_at` nor `rolled_back_at` is an **unfinished migration**: it failed,
or it was still running. The schema may then be half-changed, and `prisma
migrate deploy` refuses to run until someone resolves it. A row with
`rolled_back_at` set was resolved (`prisma migrate resolve --rolled-back`) and
is ignored.

The backup reads the migration history before and after the dump. The dump's
snapshot lies between the two reads, so if they agree and show no unfinished
migration, the dump is consistent with them. Then it is a **normal backup**.
Otherwise it is an **emergency backup**:

| | Normal backup | Emergency backup |
|---|---|---|
| When | No unfinished migration, history unchanged during the dump | An unfinished migration, or the history changed during the dump |
| Blob | `daily/`, `manual/` or `pre-restore/…/receiveflow-<ID>.dump` | `emergency/…/receiveflow-<ID>-unfinished-migration.dump` |
| Metadata | `backup_kind=normal`, `unfinished_migrations=-` | `backup_kind=emergency`, `unfinished_migrations=<names>` |
| `receiveflow-backup run` exits with | 0 | 3 (the systemd unit shows as failed) |
| Counts as the day's backup | Yes: `backup-last-success` is updated | No: `backup-last-emergency` is written instead; `status` fails; the "no backup for 26 hours" alert fires if it continues |
| Restore | As usual | Refused at the staging check until the migration is resolved in the restored copy (below) |

An emergency backup is still uploaded, because a failed migration is exactly
when the data is most worth keeping. It just never passes for a normal one.

**Resolve the cause, not the backup.** In production, follow Prisma's
procedure for a failed migration: find what the migration changed, then
either finish it by hand and run `prisma migrate resolve --applied <name>`,
or undo its changes and run `prisma migrate resolve --rolled-back <name>`.
Then deploy again. The next backup is normal again.

**Restoring an emergency backup.** Prefer the newest *normal* backup from
before the migration. If the emergency backup is the one needed:

1. `sudo receiveflow-restore restore <file> <sha256>`. It stops at the
   staging check, with the copy kept as `receiveflow_restore_<ID>` and
   production untouched.
2. In that copy, resolve the migration as above: `docker compose … exec db
   psql -U receiveflow_owner -d receiveflow_restore_<ID>`. Marking it rolled
   back is
   `UPDATE "_prisma_migrations" SET rolled_back_at = now() WHERE migration_name = '<name>' AND finished_at IS NULL;`,
   after undoing whatever part of it was applied. The migration then runs
   again in the restore's migrate step.
3. `sudo receiveflow-restore resume <ID>`. It checks the copy again and
   continues only if nothing is unfinished.


## Security permissions

| Who | Scope | Can | Can't |
|---|---|---|---|
| VM managed identity | Backup container | Create new blobs | Read, list, overwrite or delete blobs; anything else in Azure (it has no other role) |
| Containers on the VM | — | — | Reach the metadata service, so they can't get the identity's token (`receiveflow-metadata-firewall`) |
| root on the VM | VM | Run backups and restores; read local dumps (`/var/backups/receiveflow`, mode 0700, files 0600) | Read or delete backups in Azure |
| `receiveflow_owner` (PostgreSQL) | Database | Read every table for `pg_dump`; restore into a new database | Create databases or roles; restores use the superuser for those two steps |
| A person restoring | Backup container | "Storage Blob Data Reader", granted for the restore and removed after | Write or delete |
| Subscription Owner | Everything | Everything, including deleting blobs | Avoid losing data unnoticed: soft delete keeps deletions for 14 days, the lock protects the account, and an alert reports deletions |
| Lifecycle management | Backup container | Delete blobs older than 30 days | — |

The backup connects to PostgreSQL through the db container's local socket,
where the PostgreSQL image trusts local connections; no database password is
used or stored for backups. Reaching that socket requires `docker exec`, which
requires root on the VM.

Network: see "Storage networking" below. All traffic is HTTPS with TLS 1.2
or newer. Data is encrypted at rest by Azure with
Microsoft-managed keys; dumps aren't additionally encrypted by ReceiveFlow.
They contain users' email addresses and password hashes: treat read access to
the container, and every downloaded copy, as sensitive.

## Storage networking

Two different settings are easy to confuse:

| Setting | Value | Meaning |
|---|---|---|
| Anonymous blob access (`--allow-blob-public-access`) | `false` | No blob or container can ever be read without signing in. This is what "no public access" meant earlier in this document; it says nothing about networks. |
| Public network access (`--public-network-access`) | `Enabled`, with `--default-action Deny` | The account keeps its public endpoint (`<account>.blob.core.windows.net`), but its firewall rejects every request except from the networks listed. The portal calls this "Enabled from selected virtual networks and IP addresses". |

So this design uses **public network access restricted to selected networks**,
not a private endpoint:

- **The VM** reaches the account through a **service endpoint** on its subnet.
  Its traffic stays on Azure's network, and the account sees it as coming
  from that subnet, which a network rule allows. (An IP rule wouldn't work
  for the VM: Azure ignores IP rules for traffic from the same region.)
- **People restoring** are allowed by an IP rule for their own public address,
  added for the restore and removed afterwards, or kept for one fixed office
  address.
- **Nothing else**, including Azure's "trusted services" (`--bypass None`):
  lifecycle management and diagnostic logs don't need it.

Every request must also carry an Entra ID token (account keys are disabled),
and the VM's identity may only create blobs. The network rules are a second
layer, not the only one.

**Security.** The account's name resolves publicly, and requests from other
networks reach Azure's front end before being rejected; with a private
endpoint they wouldn't reach it at all. Service endpoints, without an
endpoint policy, allow the subnet to reach *any* storage account, not only
this one; that isn't a new risk, since the VM can reach the internet
anyway. Both are acceptable here because authentication is mandatory, keys
are off, and the only identity on the VM can't read, list or delete.

**Cost.** Service endpoints and network rules are free. A private endpoint
costs roughly USD 7–8 a month, plus about USD 0.01 per GB processed and a
private DNS zone (about USD 0.50 a month; check Azure's current prices). It
would also mean downloads for restores must come from inside the virtual
network (a VPN, Azure Bastion with a jump host, or temporarily re-enabling
public access), which adds parts that must work on the worst day.

**When to move to a private endpoint:** if policy requires no public endpoint
at all, or once there is a VPN to the virtual network anyway. Then: create a
private endpoint for the `blob` sub-resource in the VM's virtual network,
link the `privatelink.blob.core.windows.net` private DNS zone to that network,
check from the VM that the account's name resolves to a private address, and
only then set `--public-network-access Disabled`. The scripts need no
change; they use the account's normal name.

## One-time Azure setup

Placeholders: `<resource-group>`, `<region>` (the VM's), `<storage-account>`
(3–24 lowercase letters and digits, globally unique), `<vm>`, `<vnet>`,
`<subnet>` (the VM's), `<your-ip>`, `<your-email>`.

```sh
RG=<resource-group>; LOCATION=<region>; ACCOUNT=<storage-account>; VM=<vm>
SUB=$(az account show --query id -o tsv)

# 1. A storage account only for backups: Entra ID sign-in only (no account
#    keys), no anonymous blob access, and a public endpoint that rejects
#    every network not added in step 2 ("Storage networking").
az storage account create -g "$RG" -n "$ACCOUNT" -l "$LOCATION" \
  --kind StorageV2 --sku Standard_ZRS --access-tier Hot \
  --https-only true --min-tls-version TLS1_2 \
  --allow-blob-public-access false --allow-shared-key-access false \
  --public-network-access Enabled --default-action Deny --bypass None
ACCOUNT_ID=$(az storage account show -g "$RG" -n "$ACCOUNT" --query id -o tsv)

# 2. Network: the VM's subnet through a service endpoint (enabling it can
#    briefly interrupt the subnet's open connections), plus your own address.
az network vnet subnet update -g "$RG" --vnet-name <vnet> -n <subnet> --service-endpoints Microsoft.Storage
az storage account network-rule add -g "$RG" --account-name "$ACCOUNT" --vnet-name <vnet> --subnet <subnet>
az storage account network-rule add -g "$RG" --account-name "$ACCOUNT" --ip-address <your-ip>

# 3. Soft delete for blobs and containers, 14 days; no versioning.
az storage account blob-service-properties update -g "$RG" --account-name "$ACCOUNT" \
  --enable-delete-retention true --delete-retention-days 14 \
  --enable-container-delete-retention true --container-delete-retention-days 14 \
  --enable-versioning false

# 4. The private container, and the 30-day lifecycle rule.
az storage container-rm create -g "$RG" --storage-account "$ACCOUNT" -n receiveflow-backups --public-access off
az storage account management-policy create -g "$RG" --account-name "$ACCOUNT" \
  --policy @deploy/azure/backup-lifecycle-policy.json
CONTAINER_ID="$ACCOUNT_ID/blobServices/default/containers/receiveflow-backups"

# 5. The create-only role, and the VM's identity with only that role.
sed -e "s/<subscription-id>/$SUB/" -e "s/<resource-group>/$RG/" \
  deploy/azure/backup-writer-role.json >backup-writer-role.json
az role definition create --role-definition @backup-writer-role.json
PRINCIPAL=$(az vm identity assign -g "$RG" -n "$VM" --query systemAssignedIdentity -o tsv)
az role assignment create --assignee-object-id "$PRINCIPAL" --assignee-principal-type ServicePrincipal \
  --role "ReceiveFlow Backup Writer" --scope "$CONTAINER_ID"
az role assignment list --assignee "$PRINCIPAL" --all -o table   # exactly one line: that role, on that container

# 6. Protect the account from deletion.
az lock create -n receiveflow-backups-no-delete -t CanNotDelete -g "$RG" \
  --resource "$ACCOUNT" --resource-type Microsoft.Storage/storageAccounts

# 7. Storage logs to Log Analytics, for the alerts below and as an audit trail.
az monitor log-analytics workspace create -g "$RG" -n receiveflow-logs -l "$LOCATION"
WORKSPACE_ID=$(az monitor log-analytics workspace show -g "$RG" -n receiveflow-logs --query id -o tsv)
az monitor diagnostic-settings create -n receiveflow-backup-audit \
  --resource "$ACCOUNT_ID/blobServices/default" --workspace "$WORKSPACE_ID" \
  --logs '[{"category":"StorageRead","enabled":true},{"category":"StorageWrite","enabled":true},{"category":"StorageDelete","enabled":true}]'
az monitor action-group create -g "$RG" -n receiveflow-ops --short-name rfops \
  --action email admin <your-email>
```

Standard_ZRS keeps three copies in different zones of the region. Choose
Standard_GRS instead to also keep a copy in the paired region, if the region
has one and the data may be stored there.

## Monitoring

### Alerts in Azure

Create four log search alert rules on the `receiveflow-logs` workspace
(Azure portal → Monitor → Alerts → Create → Alert rule → scope: the
workspace → condition "Custom log search"), each sending to the
`receiveflow-ops` action group. They watch the storage account itself, so
they fire even if the VM is gone.

**1. No backup for 26 hours** (severity 1). Measure: table rows; operator:
less than 1; frequency: 1 hour; lookback: 26 hours.

```kusto
StorageBlobLogs
| where AccountName == "<storage-account>"
| where OperationName == "PutBlob" and StatusCode == 201
| where ObjectKey has "/receiveflow-backups/daily/"
```

The timer starts at a fixed time with no random delay, so one missed day
alerts within about two hours of the next expected upload.

**2. Backup upload rejected** (severity 2). Rows greater than 0; frequency
and lookback 1 hour. Catches a broken role assignment or network rule
before the 26 hours run out.

```kusto
StorageBlobLogs
| where AccountName == "<storage-account>"
| where OperationName == "PutBlob" and StatusCode >= 400
```

**3. Backups deleted** (severity 1). Rows greater than 0; frequency and
lookback 1 hour.

```kusto
StorageBlobLogs
| where AccountName == "<storage-account>"
| where OperationName in ("DeleteBlob", "DeleteContainer", "SetBlobServiceProperties", "SetBlobTier")
| project TimeGenerated, OperationName, ObjectKey, StatusCode, AuthenticationType, RequesterObjectId, CallerIpAddress
```

If expirations by the lifecycle rule turn out to appear here too, check the
first alert's caller columns and exclude exactly that caller; every other
deletion needs an explanation. A soft-deleted blob can be brought back within
14 days (below).

**4. Emergency backup** (severity 2). Rows greater than 0; frequency and
lookback 1 hour. A backup was taken while a migration was unfinished
("Normal and emergency backups").

```kusto
StorageBlobLogs
| where AccountName == "<storage-account>"
| where OperationName == "PutBlob" and StatusCode == 201
| where ObjectKey has "/receiveflow-backups/emergency/"
```

Log data for these four rules is a few kilobytes a day.

### On the VM

```sh
sudo receiveflow-backup status                    # last success, and its age; exit 1 after 26 hours,
                                                  # or if an emergency backup is newer
systemctl list-timers receiveflow-backup.timer    # next run
journalctl -u receiveflow-backup --since -2d      # what the last runs did
```

### Restore drills

A backup that has never been restored is a hope, not a backup. Once a month,
and after every PostgreSQL image update, take the newest backup from Azure
(as in "Get a backup from Azure") and rehearse it ("Rehearse a restore").
Record the date, the blob name and the result.

## Set up the VM

After the Azure setup, as root on the VM, from `/opt/receiveflow`:

```sh
sudo install -m 0755 deploy/host/receiveflow-backup.sh /usr/local/sbin/receiveflow-backup
sudo install -m 0755 deploy/host/receiveflow-restore.sh /usr/local/sbin/receiveflow-restore
sudo install -d -m 0700 /etc/receiveflow
sudo install -d -m 0700 /var/backups/receiveflow   # must exist: the service may write only here
sudo install -m 0600 deploy/host/backup.env.example /etc/receiveflow/backup.env
sudoedit /etc/receiveflow/backup.env               # set AZURE_STORAGE_ACCOUNT
sudo install -m 0644 deploy/host/receiveflow-backup.service deploy/host/receiveflow-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload

# First backup by hand: watch it succeed before enabling the timer.
sudo systemctl start receiveflow-backup.service
journalctl -u receiveflow-backup -n 20 --no-pager   # ends with "backup complete: …"
sudo receiveflow-backup status
sudo systemctl enable --now receiveflow-backup.timer
```

The backup needs `curl`, `openssl`, `python3` and `flock`, all part of Ubuntu
24.04. It needs the database to contain the application's tables, so set it
up after the first `migrate`.

Within the hour, alert 1 must stay quiet and the workspace must show the
upload:

```kusto
StorageBlobLogs | where OperationName == "PutBlob" | project TimeGenerated, StatusCode, ObjectKey
```

## The backup service: privileges and hardening

**Why it runs as root.** The backup runs `docker compose exec` against the
Docker API socket, `/run/docker.sock` (owner root, group `docker`, mode 0660).
Anyone who can use that socket can start a privileged container and so
control the whole VM: membership of the `docker` group is equivalent to root.
A separate backup user in that group would therefore not reduce the risk; it
would add a second root-equivalent account. So the service runs as root, and
these rules apply:

- Nobody is added to the `docker` group on this VM; administrators use `sudo`.
- The socket is never exposed over TCP, and never mounted into a container (a
  unit test checks the Compose file for it).
- The VM's managed identity can be used by any process on the VM, root or
  not; only containers are blocked from it. Give VM logins only to
  administrators.

**What the unit allows** ([`receiveflow-backup.service`](../deploy/host/receiveflow-backup.service)):

| Setting | Effect |
|---|---|
| `CapabilityBoundingSet=` (empty), `AmbientCapabilities=` | Root without any Linux capability. It needs none: it owns the Docker socket, its directories and its files. |
| `ProtectSystem=strict`, `StateDirectory=receiveflow`, `ReadWritePaths=/var/backups/receiveflow` | The whole file system is read-only except `/var/lib/receiveflow` (state, lock) and `/var/backups/receiveflow` (dumps). Connecting to the Docker socket doesn't write to the file system. |
| `ProtectHome=read-only` | The Docker CLI can read `/root/.docker` but change nothing there. |
| `PrivateTmp=yes`, `UMask=0077` | A private `/tmp` for the token's header file; everything it creates is root-only. |
| `NoNewPrivileges=yes`, `RestrictSUIDSGID=yes` | No privilege gains through set-user-ID programs. |
| `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK` | The Docker socket, HTTPS and the metadata service, and the netlink that address lookups use. Nothing else. |
| `ProtectKernel*`, `ProtectControlGroups`, `ProtectClock`, `ProtectHostname`, `RestrictNamespaces`, `RestrictRealtime`, `LockPersonality`, `SystemCallArchitectures=native` | No changes to the kernel, cgroups, clock or host name; no new namespaces. |

Not used, deliberately: `DynamicUser` and `User=` (the Docker socket needs
root, above); a `SystemCallFilter` (the Docker CLI's needs aren't
documented, and a wrong filter would fail every night).

These settings were checked with `systemd-analyze verify`, not on a real VM.
The first manual run in "Set up the VM" is the real test. If a setting
blocks it, the journal says which, for example `Read-only file system`. Relax
only that setting, and record why. `systemd-analyze security
receiveflow-backup.service` scores the result.

The restore script isn't run by systemd: an administrator runs it with `sudo`.

## Get a backup from Azure

The VM can't read backups, so a person downloads one, on their own computer
(with an address in the storage account's network rules) or in Cloud Shell
(add its address first).

```sh
ACCOUNT=<storage-account>; CONTAINER_ID=<the container's resource ID, as in the setup>
# Read access for this restore (remove it afterwards, below):
az role assignment create --assignee <your-email> --role "Storage Blob Data Reader" --scope "$CONTAINER_ID"

az storage blob list --account-name "$ACCOUNT" -c receiveflow-backups --prefix daily/ --auth-mode login \
  --query "[].{name:name, created:properties.creationTime, bytes:properties.contentLength}" -o table
BLOB=daily/2026/12/receiveflow-20261218T011500Z.dump        # the one you need
az storage blob show --account-name "$ACCOUNT" -c receiveflow-backups -n "$BLOB" --auth-mode login \
  --query metadata.sha256 -o tsv                            # note this checksum
az storage blob download --account-name "$ACCOUNT" -c receiveflow-backups -n "$BLOB" \
  -f "$(basename "$BLOB")" --auth-mode login
sha256sum "$(basename "$BLOB")"                              # must equal the checksum above

scp "$(basename "$BLOB")" <admin>@<vm>:/tmp/
# On the VM:
sudo install -d -m 0700 /var/backups/receiveflow/incoming
sudo mv /tmp/receiveflow-*.dump /var/backups/receiveflow/incoming/
sudo chmod 0600 /var/backups/receiveflow/incoming/*.dump
```

Afterwards, delete the downloaded copy from your computer and remove the
role assignment:

```sh
az role assignment delete --assignee <your-email> --role "Storage Blob Data Reader" --scope "$CONTAINER_ID"
```

If the backup on the VM itself (`/var/backups/receiveflow/receiveflow-….dump`,
with its `.sha256`) is the one you need, no download is necessary.

A blob deleted within the last 14 days can be brought back. This needs write
access, so grant yourself "Storage Blob Data Contributor" for it, and remove
it afterwards:

```sh
az storage blob list --account-name "$ACCOUNT" -c receiveflow-backups --include d --auth-mode login \
  --query "[?deleted].name" -o tsv
az storage blob undelete --account-name "$ACCOUNT" -c receiveflow-backups -n "$BLOB" --auth-mode login
```

## Check and rehearse a backup

Neither touches production.

```sh
sudo receiveflow-restore verify /var/backups/receiveflow/incoming/<file>.dump <sha256>
```

checks the checksum and reads the dump with `pg_restore --list` in a
throwaway container without network. It confirms that the ten tables, their
primary keys and the three enum types are defined and that the migration
history is included. Empty tables are fine ("What makes a backup valid").

```sh
sudo receiveflow-restore rehearse /var/backups/receiveflow/incoming/<file>.dump <sha256>
```

restores the dump into a throwaway PostgreSQL container (no network, 512 MiB
of memory, random passwords, removed afterwards): it creates the roles with
`roles.sql`, restores as `receiveflow_owner`, applies `grants.sql`, prints row
counts (zero is fine) and the newest migration, requires at least one
applied migration and all ten tables, and checks that `receiveflow_app` can read
receivings but can't delete them. It ends with `REHEARSAL PASSED`. Run it
outside deploys (see "Resource limits" in the deployment guide), or on any
other machine with Docker and the deployment bundle.

## Restore production

Every restore uses `receiveflow-restore restore`. It prints a **restore ID**,
its start time in UTC (14 digits), which names its databases and its progress
log:

| Name | What it is |
|---|---|
| `receiveflow_restore_<ID>` | The restored copy, while it is built and checked |
| `receiveflow_before_restore_<ID>` | The original production database, once replaced |
| `receiveflow_undone_restore_<ID>` | The restored copy, if the restore is undone |
| `/var/lib/receiveflow/restore-<ID>.log` | The progress log: one line per completed operation |

### What a restore does

Database creation, connection control and database renaming during recovery
are performed by the PostgreSQL `postgres` superuser through a maintenance
connection to the `postgres` database. The application and migration roles
do not receive superuser privileges.

1. **checks:** the checksum and the dump, the volumes check, that the db
   service is ready, and that `receiveflow` exists and none of this restore's
   names do;
2. **confirm:** you type `restore receiveflow`;
3. **safety-backup:** a backup of the current database (`pre-restore/…` in
   Azure; an emergency backup is accepted here), then the backup lock, so the
   daily backup can't start during the restore;
4. **staging:** creates `receiveflow_restore_<ID>`, sets its ownership and
   access (`roles.sql`) and restores the dump into it (`pg_restore` in one
   transaction). The app keeps running against production throughout;
5. **staging-check:** all ten tables, at least one applied migration and no
   unfinished one; then removes all sessions and password reset links from
   the copy (they could revive access revoked since the backup; everyone
   logs in again);
6. **stop:** stops the API and Nginx;
7. **lock-out:** withdraws `receiveflow_app`'s right to connect to every
   `receiveflow*` database, so a restarted API couldn't get in, then closes
   all remaining sessions on them, including brief ones such as the db
   healthcheck's. It waits up to 10 seconds for none to be left, and stops
   if any remain;
8. **swap:** two renames, each its own statement:
   `receiveflow` → `receiveflow_before_restore_<ID>`, then
   `receiveflow_restore_<ID>` → `receiveflow`. If the second fails, the
   script immediately renames the original back;
9. **migrate**, **grants:** migrations newer than the backup, then
   `grants.sql`;
10. **access:** `receiveflow_app` may connect to `receiveflow` and to no other
    `receiveflow*` database;
11. **start:** starts everything and waits until every container is healthy
    (at most 3 minutes);
12. **checks-after:** before success is declared:
    - `receiveflow` and every table, sequence, enum type and the `public`
      schema belong to `receiveflow_owner`;
    - `receiveflow_app` may connect to `receiveflow` only; it can read
      receivings, can't delete them, and can't read the migration history
      (samples of the permission manifest; `grants.sql` itself checks the
      rest);
    - at least as many applied migrations as the copy had, none unfinished;
    - the API's own database connection works: a login attempt for an address
      that can't exist (`restore-check@receiveflow.invalid`) must be refused
      with 401, which the API can only answer after looking the user up in
      the database. A database problem gives 500.

Only then does it print `RESTORE COMPLETE`.

### Renaming a database is not part of a transaction here

The two renames are separate, committed steps, so between them, for well
under a second normally, **no database is called `receiveflow`**. The script
doesn't try to make the pair atomic. (PostgreSQL 16 does accept `ALTER
DATABASE … RENAME` inside a transaction block, but the design doesn't depend
on it.) A rename can fail on its own: PostgreSQL refuses it while the
database has any other session. And the script can be stopped between any
two steps, by a lost SSH connection, a Docker error or a reboot. So:

- Every completed operation is appended to the progress log *after* it
  succeeds.
- `status`, `resume` and `undo` don't trust the log to decide anything. They
  work out where things stand from **which of the restore's databases
  exist**. If a rename committed but its reply was lost, the log lacks it,
  and the databases still tell the truth.
- `HUP`, `INT` and `TERM` are ignored between the two renames, so a closed
  terminal or Ctrl-C can't stop the script there. Still, run restores in
  `tmux` or `screen`.

### The restore states

| State | `receiveflow` is | Also present | App |
|---|---|---|---|
| original | the original | none of this restore's databases | as before |
| staged | the original | `receiveflow_restore_<ID>` | running, or stopped |
| between | (missing) | `receiveflow_before_restore_<ID>`, and the copy as `receiveflow_restore_<ID>` or `receiveflow_undone_restore_<ID>` | stopped |
| swapped | the restored copy | `receiveflow_before_restore_<ID>` | stopped; running once complete |
| undone | the original | `receiveflow_undone_restore_<ID>` | stopped; running once complete |

```
Forward (restore, resume):
  original ──staging──▶ staged ──1st rename──▶ between ──2nd rename──▶ swapped ──steps 9–12──▶ complete
                          ▲                       │
                          └── 2nd rename failed: ─┘
                              1st one reversed

Back (undo):
  swapped ──copy renamed──▶ between ──original renamed──▶ undone ──access, grants, start, checks──▶ complete
  between ──original renamed──▶ staged ──access, grants, start, checks──▶ complete (copy kept)
```

Any other combination of databases (after manual changes, say) is reported
as `unknown`, and the script changes nothing.

### Status, resume and undo

```sh
sudo receiveflow-restore status <ID>     # the state, the databases, what to do, the log's last lines
sudo receiveflow-restore resume <ID>     # go forward: finish the restore
sudo receiveflow-restore undo <ID>       # go back: the original becomes receiveflow again
sudo receiveflow-restore list            # receiveflow* databases with sizes, and restore IDs
```

`<ID>` may also be given as any of the restore's database names. Both
`resume` and `undo` print the state first and ask for confirmation. They take
the backup lock and repeat only the steps still needed; each is safe to run
again.

| From state | `resume` does | `undo` does |
|---|---|---|
| original | refuses: nothing to resume | refuses: nothing to undo |
| staged | checks the copy again (step 5), then steps 6–12 | access, grants, start, checks; the copy is kept |
| between | stop, lock-out, renames the copy to `receiveflow`, steps 9–12 | stop, lock-out, renames the original back to `receiveflow`, then as from staged |
| swapped | stops the app, steps 9–12; refuses if the restore already completed | stop, lock-out, two renames (copy → `_undone_restore_<ID>`, original → `receiveflow`; the first is reversed if the second fails), then as from staged |
| undone | refuses: the restore was undone | access, grants, start, checks (finishes an interrupted undo) |

### If a restore fails

The script stops at the first error and prints `RESTORE STOPPED during:
<step>. No database was deleted.` (or `UNDO STOPPED`, `RESUME STOPPED`). It
then prints the state worked out from the databases, the databases, whether
the app is running, the exact `resume` and `undo` commands, and the progress
log's path. **It never restarts the app after a failure**, except as part of
`resume` or `undo`, which you start.

| Fails during | Leaves state | App | Notes |
|---|---|---|---|
| checks, confirm, safety-backup | original | running | Nothing changed |
| staging: creating the copy | original | running | Nothing to resume or undo; rerun |
| staging: `roles.sql`, `pg_restore` | staged | running | The copy is incomplete. Start a new restore (resume would re-check the copy and stop at the same point). Drop the broken copy later |
| staging-check: tables, migrations, unfinished migration, removing sessions | staged | running | Unfinished migration: see "Restoring an emergency backup" |
| stop | staged | running or partly stopped | `resume`, or `undo` to restart it on the original |
| lock-out (withdrawing access, sessions that won't close) | staged | stopped | Find what is still connected (`SELECT datname, usename, application_name FROM pg_stat_activity WHERE datname LIKE 'receiveflow%'`, as `postgres`), then `resume` or `undo` |
| swap: first rename | staged | stopped | Nothing renamed |
| swap: first rename committed, reply lost | between | stopped | `undo` or `resume` |
| swap: second rename | staged | stopped | The first rename was reversed automatically |
| swap: second rename *and* the reversal | between | stopped | `undo` or `resume` |
| swap: second rename committed, reply lost | swapped | stopped | The reversal attempt fails harmlessly (`receiveflow` exists) |
| migrate, grants, access, start | swapped | stopped | Fix the cause, then `resume`, or `undo` |
| checks-after | swapped | running, not confirmed | Fix the cause, then `resume`, or `undo` |

`undo` fails in the same places and reports the same way. Its failures leave
swapped, between or undone; running `undo` again finishes it, and `resume`
from swapped or between goes forward instead. A unit test drives every row
of both tables against a model of the database cluster: each failure, then
`undo`, then (separately) `resume`. In every case it checks which data ends
up as `receiveflow` and that neither the original nor the copy is lost.

### Dropping a database

The script never deletes a database: no `DROP DATABASE`, and no `pg_restore
--clean` (unit tests check the source for both). After a successful restore
both exist, `receiveflow` (restored) and `receiveflow_before_restore_<ID>`
(original); after an undo, the copy is kept as
`receiveflow_undone_restore_<ID>`.

Drop one only when the result has been checked, users have worked with it,
and a normal daily backup of it has succeeded:

```sh
sudo receiveflow-restore list
docker compose -f docker-compose.production.yml --env-file .env.production exec db \
  psql -U postgres -d postgres -c 'DROP DATABASE "receiveflow_before_restore_<ID>"'
```

Never drop `receiveflow` itself. Each kept database takes disk space roughly
equal to the production database, so check `df -h /var/lib/docker` before a
restore if several are kept.

### After a data mistake (the volumes are fine)

1. Choose the backup from before the mistake; get it ("Get a backup from
   Azure").
2. `sudo receiveflow-restore verify <file> <sha256>`; ideally also `rehearse`.
3. Tell users ReceiveFlow will be briefly unavailable and that work entered
   since the backup will have to be entered again.
4. `sudo receiveflow-restore restore <file> <sha256>`.
5. `sudo deploy/host/receiveflow-network-check.sh`, log in, check recent
   receivings, and redo what was lost. Users deactivated since the backup are
   active again: deactivate them again first.

### After the database volume was lost

`receiveflow-volumes.sh check` reports the database volume missing or
replaced, and the db container refuses to start.

1. Don't create anything by hand. If the volume exists but is damaged, keep a
   copy before anything else:
   ```sh
   MOUNT=$(docker volume inspect -f '{{.Mountpoint}}' receiveflow-prod-pgdata)
   sudo tar -C "$MOUNT" -czf /var/backups/receiveflow/damaged-pgdata-$(date -u +%Y%m%d).tgz .
   docker compose -f docker-compose.production.yml --env-file .env.production down
   docker volume rm receiveflow-prod-pgdata
   ```
2. Recreate it (it gets the marker, so PostgreSQL may create a new, empty
   database), start PostgreSQL and recreate the roles:
   ```sh
   sudo deploy/host/receiveflow-volumes.sh recreate receiveflow-prod-pgdata
   docker compose -f docker-compose.production.yml --env-file .env.production up -d db
   docker compose -f docker-compose.production.yml --env-file .env.production logs db | grep receiveflow:
   docker compose -f docker-compose.production.yml --env-file .env.production run --rm db-roles
   sudo deploy/host/receiveflow-volumes.sh check
   ```
3. Get the newest backup and restore it. There is nothing to protect in the
   new, empty database, and it can't be dumped, so skip the safety backup:
   ```sh
   sudo receiveflow-restore restore <file> <sha256> --no-safety-backup
   ```
4. Check as above. The old `receiveflow_before_restore_<ID>` is the
   empty database PostgreSQL created; once you've checked the restore, drop
   it ("Dropping a database").

### After the VM was lost

1. Build a new VM with the deployment guide's "First-time setup", steps 1–7,
   with `.env.production` from the password manager. Step 5 (`create`) works,
   because the new VM has no record of earlier volumes. Skip `migrate` and
   `grants` in step 7; the restore runs them.
2. In Azure, give the new VM's identity the backup role (setup step 5) and
   remove the old VM's assignment; add the new subnet to the storage
   account's network rules if it changed.
3. Set up backups on the VM ("Set up the VM"), but don't start the first
   backup yet.
4. Restore the newest backup with `--no-safety-backup`, then start the
   timer, run the first backup by hand, and continue with "First-time setup"
   from step 9 (but no new administrator: the users are restored).

### After a restore

Both databases are kept. Check the result (network check, logins, recent
receivings), redo work entered after the backup, and only then consider
"Dropping a database". To go back instead, see "Status, resume and undo".

## Backups while the identity is removed

If the managed identity has been removed from the VM (the exception in the
deployment guide's "If the firewall unit fails"), uploads fail and alert 1
fires. `sudo receiveflow-backup run manual` still makes and checks the dump,
then fails at the upload and leaves the dump in `/var/backups/receiveflow/`.
Copy it off the VM daily (`scp`), keep it encrypted, and upload it once
access is restored, or simply let the daily backups resume.

## Before every deploy

The deployment guide's deploy step starts with a backup:

```sh
sudo receiveflow-backup run manual
```

Avoid deploying at 01:15 UTC, when the daily backup runs.
