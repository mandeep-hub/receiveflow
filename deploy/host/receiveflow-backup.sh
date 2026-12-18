#!/bin/bash
# Backs up the production database to Azure Blob Storage. Runs on the VM as
# root, daily, from receiveflow-backup.timer; docs/backup-and-restore.md.
#
#   receiveflow-backup run [PREFIX]   dump, check, upload (PREFIX: daily, the
#                                     default; manual; pre-restore)
#   receiveflow-backup status         when the last backup succeeded; exit 1
#                                     if that was more than 26 hours ago, or
#                                     if an emergency backup is newer
#
# Exit status of run: 0 normal backup uploaded; 3 EMERGENCY backup uploaded
# (below); 1 nothing uploaded.
#
# What a run does:
#   1. pg_dump (custom format) inside the db container, as receiveflow_owner,
#      which owns every table, through the container's local socket; the dump
#      streams to a root-only file on the VM. No database password is used.
#   2. Checks the dump, without requiring any table to hold rows (empty
#      tables are valid):
#      - the migration history in the database has at least one applied
#        migration (recorded with the backup), read before and after the
#        dump;
#      - the file is not tiny, and at most 5,000 MiB (one Put Blob's limit);
#      - pg_restore can read it;
#      - its table of contents has every schema object the database has
#        (tables, enum types, sequences, primary/unique/foreign keys,
#        indexes), read from the database's own catalog, and at least the
#        ten application tables and three enum types;
#      - it includes the data of _prisma_migrations.
#   3. Gets an access token for Azure Storage from the metadata service, with
#      the VM's managed identity. Only the VM itself can: containers are
#      blocked from the metadata service (receiveflow-metadata-firewall).
#   4. Uploads the file in one Put Blob request, with If-None-Match: * and
#      Content-MD5. The identity may only create new blobs (the custom role in
#      deploy/azure/backup-writer-role.json): it can't read, list, overwrite or
#      delete backups, so a compromised VM can't destroy earlier backups.
#   5. Records the success in /var/lib/receiveflow/backup-last-success and
#      keeps the newest LOCAL_KEEP dumps on the VM for quick restores.
#
# Normal and emergency backups. A Prisma migration that started but never
# finished (a row in _prisma_migrations with neither finished_at nor
# rolled_back_at) means the schema may be half-changed, and `prisma migrate
# deploy` refuses to run until someone resolves it. The data is still worth
# keeping, so such a database is backed up anyway, but as an EMERGENCY
# backup: under emergency/ instead of the requested prefix, with
# "-unfinished-migration" in the name and backup_kind=emergency metadata. It
# doesn't count as a successful backup: backup-last-success is not updated,
# the run exits 3 (the systemd unit shows as failed), `status` fails, and the
# "no daily backup" alert fires. The same applies when the migration history
# changed while the dump ran. The restore script refuses an emergency backup
# until the unfinished migration is resolved in the restored copy.
#
# The token never appears on a command line: curl reads it from a header file
# in a private temporary directory, deleted on exit. Settings come from
# /etc/receiveflow/backup.env (deploy/host/backup.env.example); it holds no
# secrets.

set -euo pipefail
umask 077

CONFIG=${RECEIVEFLOW_BACKUP_CONFIG:-/etc/receiveflow/backup.env}
STATE_DIR=${RECEIVEFLOW_BACKUP_STATE_DIR:-/var/lib/receiveflow}
RETRY_DELAY=${RECEIVEFLOW_BACKUP_RETRY_DELAY:-30}
LAST_SUCCESS="$STATE_DIR/backup-last-success"
LAST_EMERGENCY="$STATE_DIR/backup-last-emergency"
MAX_BYTES=$((5000 * 1024 * 1024))
MIN_BYTES=1024
MAX_AGE_HOURS=26
STORAGE_API_VERSION=2023-11-03
IMDS_TOKEN_URL="http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fstorage.azure.com%2F"

# The minimum every dump must define, whatever the database says: catches a
# dump of the wrong or an empty database. Kept equal to the permission
# manifest (deploy/postgres/grants.sql) and the Prisma schema's enums by a
# unit test. Table *data* is only required for _prisma_migrations.
REQUIRED_TABLES=(_prisma_migrations PasswordResetToken Product PurchaseOrder PurchaseOrderItem Receiving ReceivingItem Session Supplier User)
REQUIRED_TYPES=(PurchaseOrderSource PurchaseOrderStatus UserRole)

# Every schema object in the database that pg_dump lists as its own entry, as
# "<kind> <name>" in pg_restore --list's terms. CHECK and NOT NULL
# constraints are part of their table's entry, so they aren't listed.
OBJECTS_SQL="/* rf:objects */ SELECT kind || ' ' || name FROM (
  SELECT 'TABLE' AS kind, c.relname AS name FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
  UNION ALL SELECT 'SEQUENCE', c.relname FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'S'
  UNION ALL SELECT 'TYPE', t.typname FROM pg_type t
    WHERE t.typnamespace = 'public'::regnamespace AND t.typtype = 'e'
  UNION ALL SELECT CASE con.contype WHEN 'f' THEN 'FK CONSTRAINT' ELSE 'CONSTRAINT' END, rel.relname || ' ' || con.conname
    FROM pg_constraint con JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE con.connamespace = 'public'::regnamespace AND con.contype IN ('p', 'u', 'f', 'x')
  UNION ALL SELECT 'INDEX', i.relname FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
    WHERE i.relnamespace = 'public'::regnamespace
      AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = x.indexrelid AND con.contype IN ('p', 'u', 'x'))
) objects ORDER BY 1"

# "<applied> <unfinished> <newest applied> <unfinished names, comma-separated>".
# Applied: finished and not rolled back. Unfinished: neither finished nor
# marked rolled back (failed, or still running). A migration marked rolled
# back (`prisma migrate resolve --rolled-back`) was resolved and is ignored.
MIGRATIONS_SQL="/* rf:backup-migrations */ SELECT count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) || ' ' ||
  count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) || ' ' ||
  coalesce(max(migration_name) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL), '-') || ' ' ||
  coalesce(string_agg(migration_name, ',' ORDER BY migration_name) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL), '-')
  FROM _prisma_migrations"

log() { echo "receiveflow-backup: $*"; }
fail() {
  echo "receiveflow-backup: ERROR: $*" >&2
  exit 1
}

AZURE_STORAGE_ACCOUNT=""
AZURE_STORAGE_CONTAINER=""
AZURE_CLIENT_ID=""
DEPLOY_DIR=/opt/receiveflow
BACKUP_DIR=/var/backups/receiveflow
LOCAL_KEEP=2

# KEY=VALUE lines, read as data: the file is never executed.
read_config() {
  [ -f "$CONFIG" ] || fail "no settings file $CONFIG (see deploy/host/backup.env.example)"
  local key value
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    key=${line%%=*}
    value=${line#*=}
    case "$key" in
      AZURE_STORAGE_ACCOUNT | AZURE_STORAGE_CONTAINER | AZURE_CLIENT_ID | DEPLOY_DIR | BACKUP_DIR | LOCAL_KEEP)
        printf -v "$key" '%s' "$value"
        ;;
      *) fail "unknown setting '$key' in $CONFIG" ;;
    esac
  done <"$CONFIG"

  [[ $AZURE_STORAGE_ACCOUNT =~ ^[a-z0-9]{3,24}$ ]] || fail "AZURE_STORAGE_ACCOUNT must be 3-24 lowercase letters and digits"
  [[ $AZURE_STORAGE_CONTAINER =~ ^[a-z0-9]([a-z0-9]|-[a-z0-9]){2,62}$ ]] || fail "AZURE_STORAGE_CONTAINER is not a valid container name"
  [[ -z $AZURE_CLIENT_ID || $AZURE_CLIENT_ID =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
    fail "AZURE_CLIENT_ID must be empty (system-assigned identity) or a client ID"
  [[ $DEPLOY_DIR == /* && $BACKUP_DIR == /* ]] || fail "DEPLOY_DIR and BACKUP_DIR must be absolute paths"
  [[ $LOCAL_KEEP =~ ^[0-9]$|^1[0-4]$ ]] || fail "LOCAL_KEEP must be 0-14"
}

compose() {
  docker compose -f "$DEPLOY_DIR/docker-compose.production.yml" --env-file "$DEPLOY_DIR/.env.production" \
    --project-directory "$DEPLOY_DIR" "$@"
}

work=""
partial=""
MIGRATIONS_APPLIED=""
LATEST_MIGRATION=""
BACKUP_KIND=normal
UNFINISHED_MIGRATIONS="-"
EMERGENCY_REASON=""
cleanup() {
  [ -n "$partial" ] && rm -f "$partial"
  [ -n "$work" ] && rm -rf "$work"
  return 0
}
trap cleanup EXIT

# One TOC line for an object: "<id>; <class> <oid> <KIND> public <NAME…> <owner>".
# Names may be quoted.
toc_has() { # toc kind name...
  local toc=$1 kind=$2 pattern=""
  shift 2
  for part in "$@"; do pattern+=" \"?$part\"?"; done
  grep -Eq "^[0-9]+; [0-9]+ [0-9]+ $kind public$pattern " <<<"$toc"
}

psql_owner() { # sql
  compose exec -T -u postgres db psql -X -At -v ON_ERROR_STOP=1 -U receiveflow_owner -d receiveflow -c "$1"
}

read_migrations() {
  local migrations
  migrations=$(psql_owner "$MIGRATIONS_SQL") || fail "can't read the migration history; nothing was uploaded"
  [[ $migrations =~ ^[0-9]+\ [0-9]+\ [^\ ]+\ [^\ ]+$ ]] || fail "unexpected migration history: '$migrations'; nothing was uploaded"
  echo "$migrations"
}

dump() {
  local before after applied unfinished latest names
  before=$(read_migrations)
  read -r applied unfinished latest names <<<"$before"
  ((applied >= 1)) || fail "the database has no applied migrations; nothing was uploaded"
  if ((unfinished > 0)); then
    BACKUP_KIND=emergency
    UNFINISHED_MIGRATIONS=$names
    EMERGENCY_REASON="$unfinished migration(s) started but never finished: $names"
    log "WARNING: $EMERGENCY_REASON; making an EMERGENCY backup"
  fi
  MIGRATIONS_APPLIED=$applied
  LATEST_MIGRATION=$latest

  local objects
  objects=$(psql_owner "$OBJECTS_SQL") || fail "can't read the database's schema objects; nothing was uploaded"

  log "dumping the database ($applied migrations, newest $latest)"
  compose exec -T -u postgres db pg_dump -U receiveflow_owner -d receiveflow --format=custom >"$partial" ||
    fail "pg_dump failed; nothing was uploaded"

  # The dump's snapshot lies between the two reads. If they agree, no
  # migration started or finished in between.
  after=$(read_migrations)
  if [ "$after" != "$before" ]; then
    BACKUP_KIND=emergency
    read -r _ _ _ names <<<"$after"
    [ "$names" != - ] && UNFINISHED_MIGRATIONS=$names
    EMERGENCY_REASON="the migration history changed while the dump ran ('$before' before, '$after' after)"
    log "WARNING: $EMERGENCY_REASON; making an EMERGENCY backup"
  fi

  local size
  size=$(stat -c %s "$partial")
  ((size >= MIN_BYTES)) || fail "the dump is only $size bytes; nothing was uploaded"
  ((size <= MAX_BYTES)) || fail "the dump is $size bytes, over the 5,000 MiB limit of one Put Blob; see docs/backup-and-restore.md"

  local toc table type line kind name count=0
  toc=$(compose exec -T -u postgres db pg_restore --list <"$partial") || fail "pg_restore can't read the dump back; nothing was uploaded"

  for table in "${REQUIRED_TABLES[@]}"; do
    grep -qx "TABLE $table" <<<"$objects" || fail "the database has no table $table; nothing was uploaded"
  done
  for type in "${REQUIRED_TYPES[@]}"; do
    grep -qx "TYPE $type" <<<"$objects" || fail "the database has no enum type $type; nothing was uploaded"
  done
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case "$line" in
      "FK CONSTRAINT "*) kind="FK CONSTRAINT" name=${line#FK CONSTRAINT } ;;
      *) kind=${line%% *} name=${line#* } ;;
    esac
    # shellcheck disable=SC2086 # constraint names are "<table> <constraint>"
    toc_has "$toc" "$kind" $name || fail "the dump lacks $kind $name, which the database has; nothing was uploaded"
    count=$((count + 1))
  done <<<"$objects"
  toc_has "$toc" "TABLE DATA" _prisma_migrations || fail "the dump lacks the migration history's data; nothing was uploaded"

  log "dump checked: $size bytes; all $count schema objects present; migration history included"
}

token() {
  local url=$IMDS_TOKEN_URL response
  [ -n "$AZURE_CLIENT_ID" ] && url="$url&client_id=$AZURE_CLIENT_ID"
  response=$(curl -sS --fail --max-time 10 --noproxy '*' -H 'Metadata: true' "$url") ||
    fail "no token from the metadata service (is a managed identity assigned to the VM?)"
  python3 -c 'import json, sys; print(json.load(sys.stdin)["access_token"])' <<<"$response" ||
    fail "the metadata service's reply holds no access token"
}

upload() { # file blob sha256 md5-base64
  local file=$1 blob=$2 sha256=$3 md5=$4 headers="$work/headers" response="$work/response" code attempt
  local url="https://$AZURE_STORAGE_ACCOUNT.blob.core.windows.net/$AZURE_STORAGE_CONTAINER/$blob"
  local access_token
  access_token=$(token)
  {
    printf 'Authorization: Bearer %s\n' "$access_token"
    printf 'x-ms-version: %s\n' "$STORAGE_API_VERSION"
    printf 'x-ms-blob-type: BlockBlob\n'
    printf 'If-None-Match: *\n'
    printf 'Content-Type: application/octet-stream\n'
    printf 'Content-MD5: %s\n' "$md5"
    printf 'x-ms-meta-sha256: %s\n' "$sha256"
    printf 'x-ms-meta-migrations: %s\n' "$MIGRATIONS_APPLIED"
    printf 'x-ms-meta-latest_migration: %s\n' "$LATEST_MIGRATION"
    printf 'x-ms-meta-backup_kind: %s\n' "$BACKUP_KIND"
    printf 'x-ms-meta-unfinished_migrations: %s\n' "$UNFINISHED_MIGRATIONS"
  } >"$headers"

  for attempt in 1 2 3; do
    code=$(curl -sS --max-time 3600 --noproxy '*' -o "$response" -w '%{http_code}' \
      -X PUT -H @"$headers" -T "$file" "$url") || code=000
    case "$code" in
      201)
        log "uploaded $blob"
        return 0
        ;;
      409)
        if ((attempt > 1)); then
          fail "HTTP 409 on retry: the previous attempt may have uploaded $blob after all; check the storage logs"
        fi
        fail "HTTP 409: $blob already exists; nothing was overwritten"
        ;;
      000 | 408 | 429 | 5??)
        log "upload attempt $attempt failed (HTTP $code); retrying"
        sleep $((attempt * RETRY_DELAY))
        ;;
      *)
        fail "upload refused: HTTP $code: $(head -c 400 "$response" 2>/dev/null | tr -d '\r')"
        ;;
    esac
  done
  fail "upload failed three times (last HTTP $code)"
}

prune_local() {
  local old
  { ls -1t "$BACKUP_DIR"/receiveflow-*.dump 2>/dev/null || true; } | tail -n +$((LOCAL_KEEP + 1)) | while read -r old; do
    rm -f -- "$old" "$old.sha256"
    log "removed local copy $(basename "$old")"
  done
}

run() {
  local prefix=${1:-daily}
  [[ $prefix =~ ^(daily|manual|pre-restore)$ ]] || fail "prefix must be daily, manual or pre-restore"
  [ "$(id -u)" = 0 ] || fail "run as root"
  read_config

  mkdir -p "$STATE_DIR" "$BACKUP_DIR"
  chmod 0700 "$STATE_DIR" "$BACKUP_DIR"
  exec 9>"$STATE_DIR/backup.lock"
  flock -n 9 || fail "another backup is running"
  work=$(mktemp -d)

  local stamp name file blob sha256 md5 size
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  partial="$BACKUP_DIR/receiveflow-$stamp.dump.partial"

  dump
  name="receiveflow-$stamp.dump"
  if [ "$BACKUP_KIND" = emergency ]; then
    name="receiveflow-$stamp-unfinished-migration.dump"
    prefix=emergency
  fi
  file="$BACKUP_DIR/$name"
  blob="$prefix/${stamp:0:4}/${stamp:4:2}/$name"
  sha256=$(sha256sum "$partial" | cut -d ' ' -f 1)
  md5=$(openssl dgst -md5 -binary "$partial" | base64)
  size=$(stat -c %s "$partial")
  mv "$partial" "$file"
  partial=""
  printf '%s  %s\n' "$sha256" "$name" >"$file.sha256"

  upload "$file" "$blob" "$sha256" "$md5"

  if [ "$BACKUP_KIND" = emergency ]; then
    {
      echo "time=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      echo "blob=$AZURE_STORAGE_CONTAINER/$blob"
      echo "sha256=$sha256"
      echo "reason=$EMERGENCY_REASON"
    } >"$LAST_EMERGENCY.tmp"
    mv "$LAST_EMERGENCY.tmp" "$LAST_EMERGENCY"
    echo "receiveflow-backup: EMERGENCY BACKUP uploaded: $AZURE_STORAGE_CONTAINER/$blob (sha256 $sha256)." >&2
    echo "receiveflow-backup: It is NOT a normal backup and doesn't count as one: $EMERGENCY_REASON." >&2
    echo "receiveflow-backup: Resolve the migration (docs/backup-and-restore.md, \"Emergency backups\")." >&2
    exit 3
  fi

  {
    echo "time=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "blob=$AZURE_STORAGE_CONTAINER/$blob"
    echo "bytes=$size"
    echo "sha256=$sha256"
    echo "migrations=$MIGRATIONS_APPLIED"
    echo "latest_migration=$LATEST_MIGRATION"
  } >"$LAST_SUCCESS.tmp"
  mv "$LAST_SUCCESS.tmp" "$LAST_SUCCESS"
  prune_local
  log "backup complete: $AZURE_STORAGE_CONTAINER/$blob ($size bytes, sha256 $sha256)"
}

status() {
  [ -f "$LAST_SUCCESS" ] || {
    echo "receiveflow-backup: no successful backup recorded" >&2
    exit 1
  }
  cat "$LAST_SUCCESS"
  local time age
  time=$(sed -n 's/^time=//p' "$LAST_SUCCESS")
  age=$((($(date -u +%s) - $(date -u -d "$time" +%s)) / 3600))
  if ((age >= MAX_AGE_HOURS)); then
    echo "receiveflow-backup: the last successful backup is $age hours old" >&2
    exit 1
  fi
  echo "age_hours=$age"
  # ISO times in UTC compare as text.
  if [ -f "$LAST_EMERGENCY" ] && [[ $(sed -n 's/^time=//p' "$LAST_EMERGENCY") > $time ]]; then
    echo "receiveflow-backup: the newest backup is an EMERGENCY backup:" >&2
    sed 's/^/  /' "$LAST_EMERGENCY" >&2
    exit 1
  fi
}

case "${1:-}" in
  run) run "${2:-daily}" ;;
  status) status ;;
  *)
    echo "usage: receiveflow-backup run [daily|manual|pre-restore] | status" >&2
    exit 2
    ;;
esac
