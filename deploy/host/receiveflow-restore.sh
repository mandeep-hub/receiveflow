#!/bin/bash
# Checks, rehearses, performs, resumes and undoes restores of ReceiveFlow
# database backups. Run as root on the VM; docs/backup-and-restore.md.
#
#   receiveflow-restore verify   FILE [SHA256]   read the dump; change nothing
#   receiveflow-restore rehearse FILE [SHA256]   restore into a throwaway
#                                                container; production untouched
#   receiveflow-restore restore  FILE [SHA256] [--no-safety-backup]
#                                                replace the production database
#   receiveflow-restore status   ID              where restore ID stands
#   receiveflow-restore resume   ID              finish restore ID, from wherever it stopped
#   receiveflow-restore undo     ID              go back to the original database, from
#                                                wherever restore ID stopped
#   receiveflow-restore list                     the receiveflow* databases
#
# FILE is a dump made by receiveflow-backup. SHA256 is the checksum from the
# blob's metadata (x-ms-meta-sha256); a FILE.sha256 next to the file is also
# checked. ID is the restore's 14-digit time (UTC), printed when it starts;
# any of its database names is accepted too.
#
# How a restore works. The restored data is built in a new database,
# receiveflow_restore_ID, while the app keeps running, and checked. Then the
# app is stopped, its access withdrawn and remaining sessions closed, and two
# renames swap the databases:
#   1. receiveflow             -> receiveflow_before_restore_ID   (the original)
#   2. receiveflow_restore_ID  -> receiveflow                     (the restored copy)
# Each rename is its own committed statement: between them, no database is
# called receiveflow. Migrations, grants and access follow, then the app is
# started and checked.
#
# Every completed operation is appended to the progress log,
# /var/lib/receiveflow/restore-ID.log. But what resume, undo and status do is
# decided by which of the restore's databases actually exist, not by the log,
# so a step whose result was never recorded (a lost connection, a killed
# script) is still handled correctly:
#
#   state     receiveflow is        also present                      app
#   original  the original          none of this restore's databases   as before
#   staged    the original          receiveflow_restore_ID             running or stopped
#   between   (missing)             _before_restore_ID, and the copy   stopped
#                                   as _restore_ID or _undone_restore_ID
#   swapped   the restored copy     receiveflow_before_restore_ID      stopped, or not yet checked
#   undone    the original          receiveflow_undone_restore_ID      stopped, or not yet checked
#
# Any other combination is reported and left alone. This script never deletes
# a database: dropping one is always a separate, manual decision, after the
# result has been checked.

set -euo pipefail
umask 077

CONFIG=${RECEIVEFLOW_BACKUP_CONFIG:-/etc/receiveflow/backup.env}
STATE_DIR=${RECEIVEFLOW_BACKUP_STATE_DIR:-/var/lib/receiveflow}
REHEARSAL_MEMORY=512m
# Kept equal to the permission manifest and the Prisma schema's enums by a
# unit test. Every table must be defined; none needs rows except the
# migration history.
REQUIRED_TABLES=(_prisma_migrations PasswordResetToken Product PurchaseOrder PurchaseOrderItem Receiving ReceivingItem Session Supplier User)
REQUIRED_TYPES=(PurchaseOrderSource PurchaseOrderStatus UserRole)
CONFIRMATION="restore receiveflow"
UNDO_CONFIRMATION="undo restore"
CONTAINER_DUMP=/tmp/receiveflow-restore.dump
APP_PORT=3000

log() { echo "receiveflow-restore: $*"; }
fail() {
  echo "receiveflow-restore: ERROR: $*" >&2
  exit 1
}

DEPLOY_DIR=/opt/receiveflow
read_config() {
  [ -f "$CONFIG" ] || return 0
  local key value
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    key=${line%%=*}
    value=${line#*=}
    [ "$key" = DEPLOY_DIR ] && DEPLOY_DIR=$value
  done <"$CONFIG"
  [[ $DEPLOY_DIR == /* ]] || fail "DEPLOY_DIR must be an absolute path"
}

compose() {
  docker compose -f "$DEPLOY_DIR/docker-compose.production.yml" --env-file "$DEPLOY_DIR/.env.production" \
    --project-directory "$DEPLOY_DIR" "$@"
}

# psql in the db container, through its local socket. Arguments: user, database, psql options.
db_psql() {
  local user=$1 database=$2
  shift 2
  compose exec -T db psql -X -q -v ON_ERROR_STOP=1 -U "$user" -d "$database" "$@"
}

postgres_image() {
  local image
  image=$(sed -n 's/^POSTGRES_IMAGE=//p' "$DEPLOY_DIR/.env.production")
  [ -n "$image" ] || fail "no POSTGRES_IMAGE in $DEPLOY_DIR/.env.production"
  echo "$image"
}

check_file() { # file [sha256]
  local file=$1 expected=${2:-} actual sidecar
  [ -f "$file" ] || fail "no such file: $file"
  actual=$(sha256sum "$file" | cut -d ' ' -f 1)
  if [ -n "$expected" ]; then
    [ "$actual" = "$expected" ] || fail "checksum mismatch: the file is $actual, expected $expected"
    log "checksum matches the one given"
  fi
  sidecar="$file.sha256"
  if [ -f "$sidecar" ]; then
    [ "$(cut -d ' ' -f 1 "$sidecar")" = "$actual" ] || fail "checksum mismatch with $sidecar"
    log "checksum matches $(basename "$sidecar")"
  fi
  [ -n "$expected" ] || [ -f "$sidecar" ] ||
    log "WARNING: no checksum given; compare $actual with the blob's sha256 metadata"
  case "$file" in
    *-unfinished-migration.dump)
      log "WARNING: this is an EMERGENCY backup, taken with an unfinished migration; restoring it needs that"
      log "WARNING: migration resolved first (docs/backup-and-restore.md, \"Emergency backups\")"
      ;;
  esac
}

toc_has() { # toc kind name...
  local toc=$1 kind=$2 pattern=""
  shift 2
  for part in "$@"; do pattern+=" \"?$part\"?"; done
  grep -Eq "^[0-9]+; [0-9]+ [0-9]+ $kind public$pattern " <<<"$toc"
}

# Reads the dump's table of contents with pg_restore, in a throwaway container
# without network, and checks the schema objects every dump must have. Empty
# tables are fine: only the migration history's data is required. A table of
# contents can't show whether a migration was unfinished: rehearse and
# restore check that once the data is restored.
verify_dump() { # file
  local toc table type
  toc=$(docker run --rm -i --pull never --network none --user 65534:65534 --read-only --cap-drop ALL \
    --security-opt no-new-privileges --memory 256m --log-driver none --entrypoint pg_restore \
    "$(postgres_image)" --list <"$1") || fail "pg_restore can't read $1"
  for table in "${REQUIRED_TABLES[@]}"; do
    toc_has "$toc" TABLE "$table" || fail "the dump doesn't define table $table"
    toc_has "$toc" CONSTRAINT "$table" "${table}_pkey" || fail "the dump lacks the primary key of $table"
  done
  for type in "${REQUIRED_TYPES[@]}"; do
    toc_has "$toc" TYPE "$type" || fail "the dump doesn't define enum type $type"
  done
  toc_has "$toc" "TABLE DATA" _prisma_migrations || fail "the dump lacks the migration history's data"
  log "dump readable: ${#REQUIRED_TABLES[@]} tables, their primary keys and ${#REQUIRED_TYPES[@]} enum types defined; migration history included; dumped $(sed -n 's/^;[[:space:]]*Archive created at //p' <<<"$toc" | head -1)"
}

# --- queries ---------------------------------------------------------------------------------------
# Each starts with a /* rf:<name> */ comment, which makes it recognisable in
# logs and in the unit tests' fake docker.

TABLES_SQL="/* rf:tables */ SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relname IN ($(printf "'%s'," "${REQUIRED_TABLES[@]}" | sed 's/,$//'))"
# "<applied> <unfinished> <unfinished names>", as in receiveflow-backup.
MIGRATIONS_SQL="/* rf:migrations */ SELECT count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) || ' ' ||
  count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) || ' ' ||
  coalesce(string_agg(migration_name, ',' ORDER BY migration_name) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL), '-')
  FROM _prisma_migrations"
DATABASES_SQL="/* rf:databases */ SELECT datname FROM pg_database WHERE datname LIKE 'receiveflow%' ORDER BY 1"
SESSIONS_SQL="/* rf:sessions */ SELECT count(*) FROM pg_stat_activity WHERE datname LIKE 'receiveflow%' AND pid <> pg_backend_pid()"
TERMINATE_SQL="/* rf:terminate */ SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname LIKE 'receiveflow%' AND pid <> pg_backend_pid()"
# "<database owner> <objects in public not owned by receiveflow_owner>", run in receiveflow.
OWNER_SQL="/* rf:owner */ SELECT pg_get_userbyid(d.datdba) || ' ' || (
    (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p', 'S', 'v', 'm') AND c.relowner <> 'receiveflow_owner'::regrole)
  + (SELECT count(*) FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace
      AND t.typtype = 'e' AND t.typowner <> 'receiveflow_owner'::regrole)
  + (SELECT count(*) FROM pg_namespace n WHERE n.nspname = 'public' AND n.nspowner <> 'receiveflow_owner'::regrole))
  FROM pg_database d WHERE d.datname = current_database()"
# The receiveflow* databases receiveflow_app may connect to: only receiveflow.
CONNECT_SQL="/* rf:connect */ SELECT datname FROM pg_database WHERE datname LIKE 'receiveflow%'
  AND has_database_privilege('receiveflow_app', datname, 'CONNECT') ORDER BY 1"
# Samples of the permission manifest, run in receiveflow: the app reads
# receivings, can't delete them, and never touches the migration history.
PRIVILEGES_SQL="/* rf:privileges */ SELECT has_table_privilege('receiveflow_app', 'public.\"Receiving\"', 'SELECT') || ' ' ||
  has_table_privilege('receiveflow_app', 'public.\"Receiving\"', 'DELETE') || ' ' ||
  has_table_privilege('receiveflow_app', 'public._prisma_migrations', 'SELECT')"
EXPECTED_PRIVILEGES="true false false"

# Row counts and the newest applied migration, for people to read.
REPORT_SQL="/* rf:report */ SELECT 'migration ' || coalesce((SELECT max(migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL), 'none')"
for table in "${REQUIRED_TABLES[@]}"; do
  [ "$table" = _prisma_migrations ] && continue
  REPORT_SQL+=" UNION ALL SELECT '$table ' || count(*) FROM \"$table\""
done

# A login for an address that can't exist, from inside the API container. 401
# means the API reached the database and looked the user up; a database
# problem gives 500. The attempt counts against the container's own address
# in the in-memory rate limiter, nothing else.
LOGIN_PROBE="fetch('http://127.0.0.1:$APP_PORT/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'restore-check@receiveflow.invalid', password: 'restore-check' }) })
  .then((r) => console.log(r.status), () => console.log('unreachable'))"

RESTORED_APPLIED=""

# A restored database must have every table, at least one applied migration
# and no unfinished one.
check_restored() { # where tables-count "applied unfinished names"
  local where=$1 tables=$2 applied unfinished names
  read -r applied unfinished names <<<"$3"
  [ "$tables" = "${#REQUIRED_TABLES[@]}" ] || fail "$where has $tables of the ${#REQUIRED_TABLES[@]} application tables"
  [[ $applied =~ ^[0-9]+$ ]] && ((applied >= 1)) || fail "$where has no applied migrations"
  [ "$unfinished" = 0 ] ||
    fail "$where has an unfinished migration ($names): this is an EMERGENCY backup. Resolve the migration in it, or choose an earlier normal backup (docs/backup-and-restore.md, \"Emergency backups\")"
  RESTORED_APPLIED=$applied
}

verify() {
  read_config
  check_file "$@"
  verify_dump "$1"
}

# --- rehearse --------------------------------------------------------------------------------------

REHEARSAL_CONTAINER=""

rehearse() {
  read_config
  [ -f "$1" ] || fail "no such file: $1"
  local file
  file=$(realpath "$1")
  check_file "$file" "${2:-}"
  verify_dump "$file"

  REHEARSAL_CONTAINER="receiveflow-restore-rehearsal-$$"
  local name=$REHEARSAL_CONTAINER
  POSTGRES_PASSWORD=$(openssl rand -hex 32)
  RECEIVEFLOW_OWNER_PASSWORD=$(openssl rand -hex 32)
  RECEIVEFLOW_APP_PASSWORD=$(openssl rand -hex 32)
  export POSTGRES_PASSWORD RECEIVEFLOW_OWNER_PASSWORD RECEIVEFLOW_APP_PASSWORD

  log "starting a throwaway PostgreSQL container (no network, $REHEARSAL_MEMORY memory)"
  # Passwords are passed by name (-e NAME), from this script's environment,
  # so they never appear on a command line.
  docker run -d --name "$name" --pull never --network none --memory "$REHEARSAL_MEMORY" \
    --log-driver none --label org.receiveflow.rehearsal=true \
    -e POSTGRES_PASSWORD -e POSTGRES_DB=receiveflow -e PGDATA=/var/lib/postgresql/data/pgdata \
    -v /var/lib/postgresql/data \
    -v "$DEPLOY_DIR/deploy/postgres:/deploy/postgres:ro" -v "$file:$CONTAINER_DUMP:ro" \
    "$(postgres_image)" >/dev/null

  # Over TCP: the image's temporary setup server listens only on its socket,
  # so this succeeds only once the real server runs.
  local tries=0
  until docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres; do
    ((++tries < 60)) || fail "the throwaway PostgreSQL didn't start"
    sleep 1
  done

  log "creating the roles (roles.sql)"
  docker exec -e RECEIVEFLOW_OWNER_PASSWORD -e RECEIVEFLOW_APP_PASSWORD "$name" \
    psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres -v dbname=receiveflow -f /deploy/postgres/roles.sql >/dev/null
  log "restoring the dump as receiveflow_owner"
  docker exec "$name" pg_restore -U receiveflow_owner -d receiveflow --exit-on-error --single-transaction "$CONTAINER_DUMP"
  log "applying grants.sql"
  docker exec "$name" psql -X -q -v ON_ERROR_STOP=1 -U receiveflow_owner -d receiveflow -f /deploy/postgres/grants.sql >/dev/null

  check_restored "the restored database" \
    "$(docker exec "$name" psql -X -At -v ON_ERROR_STOP=1 -U receiveflow_owner -d receiveflow -c "$TABLES_SQL")" \
    "$(docker exec "$name" psql -X -At -v ON_ERROR_STOP=1 -U receiveflow_owner -d receiveflow -c "$MIGRATIONS_SQL")"
  log "contents (empty tables are fine):"
  docker exec "$name" psql -X -At -v ON_ERROR_STOP=1 -U receiveflow_owner -d receiveflow -c "$REPORT_SQL" | sed 's/^/  /'

  log "checking receiveflow_app's permissions on the restored data"
  docker exec "$name" psql -X -q -At -v ON_ERROR_STOP=1 -U receiveflow_app -d receiveflow \
    -c 'SELECT count(*) FROM "Receiving"' >/dev/null || fail "receiveflow_app can't read Receiving"
  if docker exec "$name" psql -X -q -v ON_ERROR_STOP=1 -U receiveflow_app -d receiveflow \
    -c 'BEGIN' -c 'DELETE FROM "Receiving"' -c 'ROLLBACK' >/dev/null 2>&1; then
    fail "receiveflow_app could delete receivings: the grants are wrong"
  fi
  log "REHEARSAL PASSED: the dump restores, and the app role has its intended permissions"
}

# --- restore state ---------------------------------------------------------------------------------

ACTION=""        # RESTORE, RESUME or UNDO: names the failure report
STEP=""          # the step in progress; set means a failure is reported
STAMP=""
ORIGINAL=""      # receiveflow_before_restore_ID
STAGING=""       # receiveflow_restore_ID
UNDONE=""        # receiveflow_undone_restore_ID
JOURNAL=""
DUMP_COPIED=""
STATE=""         # see the table at the top
COPY=""          # where the restored copy is, in state between
DBS=""

set_id() { # ID or one of its database names
  [[ $1 =~ ^([0-9]{14}|receiveflow_(before_restore|restore|undone_restore)_[0-9]{14})$ ]] ||
    fail "give the restore's ID (14 digits) or one of its database names, such as receiveflow_before_restore_<ID> (see: receiveflow-restore list)"
  STAMP=${1: -14}
  ORIGINAL="receiveflow_before_restore_$STAMP"
  STAGING="receiveflow_restore_$STAMP"
  UNDONE="receiveflow_undone_restore_$STAMP"
  JOURNAL="$STATE_DIR/restore-$STAMP.log"
  mkdir -p "$STATE_DIR"
}

# Appends one line to the progress log.
record() {
  [ -n "$JOURNAL" ] && echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >>"$JOURNAL"
  return 0
}

step() {
  STEP=$1
  record "begin $STEP"
}

# Whether the progress log ends with "complete: <what>".
completed() { [ -f "$JOURNAL" ] && tail -n 1 "$JOURNAL" | grep -q "complete: $1"; }

# Works out the state from the databases that exist.
read_state() {
  STATE=unknown
  COPY=""
  DBS=$(db_psql postgres postgres -At -c "$DATABASES_SQL" 2>/dev/null) || {
    STATE=unreadable
    return 0
  }
  local r=0 o=0 s=0 u=0
  grep -qx receiveflow <<<"$DBS" && r=1
  grep -qx "$ORIGINAL" <<<"$DBS" && o=1
  grep -qx "$STAGING" <<<"$DBS" && s=1
  grep -qx "$UNDONE" <<<"$DBS" && u=1
  case "$r$o$s$u" in
    1000) STATE=original ;;
    1010) STATE=staged COPY=$STAGING ;;
    0110) STATE=between COPY=$STAGING ;;
    0101) STATE=between COPY=$UNDONE ;;
    1100) STATE=swapped ;;
    1001) STATE=undone COPY=$UNDONE ;;
  esac
  return 0
}

app_state() {
  if compose ps --services --status running 2>/dev/null | grep -qx api; then echo running; else echo stopped; fi
}

# Where restore ID stands and what can be done; changes nothing.
describe_state() {
  read_state
  echo "receiveflow-restore: restore $STAMP is in state: $STATE"
  if [ "$STATE" != unreadable ]; then
    echo "receiveflow-restore: databases now:"
    sed 's/^/    /' <<<"$DBS"
  fi
  local app
  app=$(app_state)
  case "$STATE" in
    original)
      cat <<EOF
None of this restore's databases exist: production (receiveflow) is the
original, unchanged. The app is $app. Nothing to resume or undo.
EOF
      ;;
    staged)
      cat <<EOF
Production (receiveflow) is the original, unchanged. The restored copy is
$STAGING. The app is $app.
Next, either
  - sudo receiveflow-restore resume $STAMP
      check the copy again, then stop the app, swap and finish; or
  - sudo receiveflow-restore undo $STAMP
      keep the original: give the app its access back and start it
      ($STAGING is kept).
If the copy itself is broken (the step above that failed was creating or
filling it), start a new restore instead; drop the broken copy by hand later.
EOF
      ;;
    between)
      cat <<EOF
No database is called receiveflow at the moment. The original is
$ORIGINAL; the restored copy is $COPY.
The app is $app and can't work until one of them is renamed. Either
  - sudo receiveflow-restore undo $STAMP
      rename the original back to receiveflow and start the app; or
  - sudo receiveflow-restore resume $STAMP
      rename the copy to receiveflow and finish the restore.
EOF
      ;;
    swapped)
      if completed "restore finished"; then
        cat <<EOF
The restore is complete and was checked: receiveflow is the restored copy,
and the original is kept as $ORIGINAL. The app is $app.
To go back: sudo receiveflow-restore undo $STAMP
EOF
        return 0
      fi
      cat <<EOF
receiveflow is the restored copy; the original is kept, unchanged, as
$ORIGINAL. The app is $app; the restore isn't complete until it is checked.
Fix the cause (see the messages above), then either
  - sudo receiveflow-restore resume $STAMP
      run the remaining steps: migrations, grants, access, start, checks
      (each is safe to repeat); or
  - sudo receiveflow-restore undo $STAMP
      put the original back.
EOF
      ;;
    undone)
      if completed "undo finished"; then
        cat <<EOF
The restore was undone and that was checked: receiveflow is the original
again, and the restored copy is kept as $UNDONE. The app is $app.
EOF
        return 0
      fi
      cat <<EOF
receiveflow is the original again; the restored copy is kept as $UNDONE.
The app is $app. If the undo didn't finish, run it again; it only repeats the
remaining steps: sudo receiveflow-restore undo $STAMP
EOF
      ;;
    unknown)
      cat <<EOF
This combination of databases is not one this script produces, so it
changes nothing automatically. Compare with the progress log and see
docs/backup-and-restore.md, "If a restore fails".
EOF
      ;;
    unreadable)
      cat <<EOF
The database list couldn't be read (is the db container running?). Once it
can be, run: sudo receiveflow-restore status $STAMP
EOF
      ;;
  esac
}

# Printed when a restore, resume or undo stops with an error. Changes nothing.
report_failure() {
  {
    echo
    echo "receiveflow-restore: $ACTION STOPPED during: $STEP. No database was deleted."
    record "FAILED during $STEP"
    case "$STEP" in
      checks | confirm | safety-backup) echo "Nothing was changed. Production runs as before." ;;
      *) describe_state ;;
    esac
    [ -n "$JOURNAL" ] && echo "Progress log: $JOURNAL"
  } >&2
}

on_exit() {
  local status=$?
  if [ -n "$REHEARSAL_CONTAINER" ]; then
    docker rm -f -v "$REHEARSAL_CONTAINER" >/dev/null 2>&1 || true
  fi
  if [ -n "$DUMP_COPIED" ]; then
    compose exec -T db rm -f "$CONTAINER_DUMP" >/dev/null 2>&1 || true
  fi
  if [ "$status" != 0 ] && [ -n "$STEP" ]; then
    report_failure
  fi
  return "$status"
}
trap on_exit EXIT

confirm() { # phrase
  printf 'Type "%s" to continue: ' "$1"
  local answer
  read -r answer || answer=
  [ "$answer" = "$1" ] || fail "not confirmed; nothing was changed"
}

hold_backup_lock() {
  # The daily backup can't start while databases are being swapped.
  exec 9>"$STATE_DIR/backup.lock"
  flock -w 600 9 || fail "a backup is still running after 10 minutes; nothing was changed"
  record "ok backup lock held"
}

# --- the operations; each records its success ------------------------------------------------------

stop_app() {
  step stop
  log "stopping the web and API containers"
  compose stop web api
  record "ok web and api stopped"
}

# Withdraws receiveflow_app's CONNECT on every receiveflow* database, so a
# restarted API couldn't get in, then closes the sessions left (also brief
# ones, such as the db healthcheck's). A rename fails while the database has
# any session.
lock_out() {
  step lock-out
  read_state
  [ -n "$DBS" ] || fail "can't read the database list"
  local db revokes=()
  for db in $DBS; do revokes+=(-c "REVOKE CONNECT ON DATABASE $db FROM receiveflow_app"); done
  db_psql postgres postgres "${revokes[@]}"
  record "ok CONNECT withdrawn from receiveflow_app on: $(echo $DBS)"

  local tries=0 sessions
  while :; do
    db_psql postgres postgres -At -c "$TERMINATE_SQL" >/dev/null
    sessions=$(db_psql postgres postgres -At -c "$SESSIONS_SQL")
    [ "$sessions" = 0 ] && break
    ((++tries < 10)) || fail "$sessions session(s) still connected to a receiveflow database after 10 seconds; nothing was renamed"
    sleep 1
  done
  record "ok no sessions left"
}

rename_db() { # from to
  db_psql postgres postgres -c "ALTER DATABASE $1 RENAME TO $2" || return 1
  record "ok renamed $1 -> $2"
}

# Signals are ignored between the two renames, so a closed SSH session or
# Ctrl-C can't stop the script there. (A stop is still handled, by state.)
critical() { trap '' HUP INT TERM; }
end_critical() { trap - HUP INT TERM; }

# From staged or between, to swapped.
swap_forward() {
  step swap
  critical
  local renamed_first=""
  if [ "$STATE" = staged ]; then
    log "renaming receiveflow -> $ORIGINAL"
    rename_db receiveflow "$ORIGINAL" || { end_critical; fail "renaming receiveflow to $ORIGINAL failed"; }
    renamed_first=yes
    COPY=$STAGING
  fi
  log "renaming $COPY -> receiveflow"
  if ! rename_db "$COPY" receiveflow; then
    if [ -n "$renamed_first" ]; then
      log "renaming the copy failed; renaming $ORIGINAL back to receiveflow"
      rename_db "$ORIGINAL" receiveflow && record "ok first rename reversed"
    fi
    end_critical
    fail "renaming $COPY to receiveflow failed"
  fi
  end_critical
}

# From swapped, to undone.
swap_back() {
  step undo-swap
  critical
  log "renaming receiveflow (the restored copy) -> $UNDONE"
  rename_db receiveflow "$UNDONE" || { end_critical; fail "renaming receiveflow to $UNDONE failed"; }
  log "renaming $ORIGINAL -> receiveflow"
  if ! rename_db "$ORIGINAL" receiveflow; then
    log "renaming the original failed; renaming $UNDONE back to receiveflow"
    rename_db "$UNDONE" receiveflow && record "ok first rename reversed"
    end_critical
    fail "renaming $ORIGINAL to receiveflow failed"
  fi
  end_critical
}

# receiveflow_app may connect to receiveflow and to no other receiveflow* database.
set_access() {
  step access
  read_state
  [ -n "$DBS" ] || fail "can't read the database list"
  local db args=(-c "GRANT CONNECT ON DATABASE receiveflow TO receiveflow_app")
  for db in $DBS; do
    [ "$db" = receiveflow ] || args+=(-c "REVOKE CONNECT ON DATABASE $db FROM receiveflow_app")
  done
  db_psql postgres postgres "${args[@]}"
  record "ok CONNECT for receiveflow_app on receiveflow only"
}

start_app() {
  step start
  log "starting everything; waiting until every container is healthy (at most 3 minutes)"
  compose up -d --wait --wait-timeout 180
  record "ok app started and healthy"
}

# Before success is declared: ownership, permissions, migration history and
# the app's own connection.
check_production() { # minimum applied migrations
  step checks-after
  local owner objects result applied unfinished names
  result=$(db_psql postgres receiveflow -At -c "$OWNER_SQL")
  read -r owner objects <<<"$result"
  [ "$owner" = receiveflow_owner ] || fail "receiveflow is owned by '$owner', not receiveflow_owner"
  [ "$objects" = 0 ] || fail "$objects object(s) in receiveflow aren't owned by receiveflow_owner"
  record "ok ownership"

  result=$(db_psql postgres postgres -At -c "$CONNECT_SQL" | tr '\n' ' ')
  [ "$result" = "receiveflow " ] || fail "receiveflow_app may connect to: ${result:-nothing}; expected receiveflow only"
  result=$(db_psql postgres receiveflow -At -c "$PRIVILEGES_SQL")
  [ "$result" = "$EXPECTED_PRIVILEGES" ] ||
    fail "receiveflow_app's table rights are wrong (read receivings, delete receivings, read migrations: $result; expected $EXPECTED_PRIVILEGES)"
  record "ok permissions"

  result=$(db_psql receiveflow_owner receiveflow -At -c "$MIGRATIONS_SQL")
  read -r applied unfinished names <<<"$result"
  [[ $applied =~ ^[0-9]+$ ]] && ((applied >= $1)) ||
    fail "receiveflow has ${applied:-no} applied migrations; expected at least $1"
  [ "$unfinished" = 0 ] || fail "receiveflow has an unfinished migration: $names"
  record "ok migration history: $applied applied, none unfinished"

  result=$(compose exec -T api node -e "$LOGIN_PROBE")
  [ "$result" = 401 ] ||
    fail "the API's test login answered '$result', not 401: the API can't use the database (see: docker compose logs api)"
  record "ok the API reads the database"
  log "checked: ownership, permissions, $applied migrations (none unfinished), and the API's connection"
}

# Checks the copy, still beside production, and clears its sessions.
check_staging() {
  step staging-check
  check_restored "$STAGING" \
    "$(db_psql receiveflow_owner "$STAGING" -At -c "$TABLES_SQL")" \
    "$(db_psql receiveflow_owner "$STAGING" -At -c "$MIGRATIONS_SQL")"
  record "ok staging-checked applied=$RESTORED_APPLIED"
  # Sessions and reset links from the backup could revive access revoked
  # since: everyone logs in again.
  db_psql receiveflow_owner "$STAGING" -c 'DELETE FROM "Session"' -c 'DELETE FROM "PasswordResetToken"'
  record "ok sessions and reset links removed from $STAGING"
}

# From swapped: migrations, grants, access, start, checks.
finish_restore() {
  local minimum
  minimum=$(sed -n 's/.* ok staging-checked applied=\([0-9]*\)$/\1/p' "$JOURNAL" 2>/dev/null | tail -1)
  step migrate
  log "applying migrations newer than the backup"
  compose run --rm migrate
  record "ok migrations applied"
  step grants
  compose run --rm grants
  record "ok grants.sql applied"
  set_access
  start_app
  check_production "${minimum:-1}"
  STEP=""
  record "complete: restore finished"
  log "contents of the restored database (empty tables are fine):"
  db_psql receiveflow_owner receiveflow -At -c "$REPORT_SQL" | sed 's/^/  /'
  cat <<EOF

receiveflow-restore: RESTORE COMPLETE. Both databases are kept:
  receiveflow    the restored data, in use
  $ORIGINAL    the database as it was before
Next:
  - sudo $DEPLOY_DIR/deploy/host/receiveflow-network-check.sh
  - log in and check recent receivings
  - redo changes made after the backup (users deactivated since then are active again)
  - to go back: sudo receiveflow-restore undo $STAMP
  - only once you are sure: drop $ORIGINAL by hand (docs/backup-and-restore.md)
EOF
}

# From staged or undone (receiveflow is the original): grants, access, start, checks.
finish_undo() {
  step grants
  compose run --rm grants
  record "ok grants.sql applied"
  set_access
  start_app
  check_production 1
  STEP=""
  record "complete: undo finished"
  read_state
  log "UNDONE: receiveflow is the original database; the restored copy is kept as ${COPY:-(none)}"
}

# --- commands ----------------------------------------------------------------------------------------

restore() {
  [ "$(id -u)" = 0 ] || fail "run as root"
  read_config
  local file=$1 expected=${2:-} safety=${3:-}
  if [ "$expected" = --no-safety-backup ]; then
    safety=$expected
    expected=""
  fi

  ACTION=RESTORE
  set_id "$(date -u +%Y%m%d%H%M%S)"
  echo "file=$file" >"$JOURNAL"
  log "restore ID $STAMP; progress log $JOURNAL"

  step checks
  [ -f "$file" ] || fail "no such file: $file"
  file=$(realpath "$file")
  check_file "$file" "$expected"
  verify_dump "$file"
  "$DEPLOY_DIR/deploy/host/receiveflow-volumes.sh" check || fail "the volume check failed; fix that first"
  compose exec -T db pg_isready -q -h 127.0.0.1 -U postgres || fail "the db service isn't running and ready"
  read_state
  [ "$STATE" = original ] ||
    fail "expected a database called receiveflow and none of this restore's names; found: $(echo $DBS)"
  log "existing receiveflow databases: $(echo $DBS)"
  record "ok checks"

  step confirm
  cat <<EOF

This replaces the production database with the contents of
  $file
It is restored into $STAGING first, while the app keeps running.
Then the app is stopped, the current database is renamed $ORIGINAL
(kept, not deleted) and the restored one becomes receiveflow. Users will have
to log in again. Changes made after the backup are lost.

EOF
  confirm "$CONFIRMATION"
  record "ok confirmed"

  step safety-backup
  if [ "$safety" = --no-safety-backup ]; then
    log "WARNING: skipping the safety backup of the current database, as requested"
  else
    log "safety backup of the current database first"
    local backup_status=0
    "$DEPLOY_DIR/deploy/host/receiveflow-backup.sh" run pre-restore || backup_status=$?
    case "$backup_status" in
      0) ;;
      3) log "WARNING: the current database has an unfinished migration; its safety backup is an EMERGENCY backup (emergency/ in Azure)" ;;
      *) fail "the safety backup failed. Use --no-safety-backup only if the current database can't be dumped." ;;
    esac
  fi
  record "ok safety backup"
  hold_backup_lock

  step staging
  compose cp "$file" "db:$CONTAINER_DUMP"
  DUMP_COPIED=yes
  log "restoring into $STAGING (the app keeps running)"
  db_psql postgres postgres -c "CREATE DATABASE $STAGING OWNER receiveflow_owner TEMPLATE template0"
  record "ok created $STAGING"
  compose run --rm db-roles psql -X -q -v ON_ERROR_STOP=1 -h db -U postgres -d postgres \
    -v dbname="$STAGING" -f /deploy/postgres/roles.sql >/dev/null
  record "ok roles.sql for $STAGING"
  compose exec -T db pg_restore -U receiveflow_owner -d "$STAGING" --exit-on-error --single-transaction "$CONTAINER_DUMP"
  record "ok dump restored into $STAGING"

  STATE=staged
  check_staging
  stop_app
  lock_out
  swap_forward
  finish_restore
}

resume() {
  [ "$(id -u)" = 0 ] || fail "run as root"
  read_config
  set_id "$1"
  ACTION=RESUME
  describe_state
  case "$STATE" in
    original) fail "nothing to resume: restore $STAMP made no database, or it was removed. Start a new restore." ;;
    undone) fail "restore $STAMP was undone. Start a new restore to try again." ;;
    swapped) ! completed "restore finished" || fail "restore $STAMP is already complete; nothing to resume" ;;
    unknown | unreadable) fail "nothing was changed" ;;
  esac
  echo
  confirm "$CONFIRMATION"
  hold_backup_lock
  record "resume from state $STATE"

  case "$STATE" in
    staged)
      check_staging
      stop_app
      lock_out
      swap_forward
      ;;
    between)
      stop_app
      lock_out
      swap_forward
      ;;
    swapped)
      stop_app
      ;;
  esac
  finish_restore
}

undo() {
  [ "$(id -u)" = 0 ] || fail "run as root"
  read_config
  set_id "$1"
  ACTION=UNDO
  describe_state
  case "$STATE" in
    original) fail "nothing to undo: none of restore $STAMP's databases exist; production is unchanged" ;;
    unknown | unreadable) fail "nothing was changed" ;;
  esac
  echo
  confirm "$UNDO_CONFIRMATION"
  hold_backup_lock
  record "undo from state $STATE"

  case "$STATE" in
    between)
      stop_app
      lock_out
      step undo-swap
      critical
      log "renaming $ORIGINAL -> receiveflow"
      rename_db "$ORIGINAL" receiveflow || { end_critical; fail "renaming $ORIGINAL to receiveflow failed"; }
      end_critical
      ;;
    swapped)
      stop_app
      lock_out
      swap_back
      ;;
    staged | undone) ;; # receiveflow is already the original
  esac
  finish_undo
}

status() {
  read_config
  set_id "$1"
  describe_state
  if [ -f "$JOURNAL" ]; then
    echo "Progress log ($JOURNAL), last entries:"
    tail -n 12 "$JOURNAL" | sed 's/^/  /'
  fi
}

list() {
  read_config
  db_psql postgres postgres -At -F ' ' -c "/* rf:list */ SELECT datname, pg_size_pretty(pg_database_size(datname))
    FROM pg_database WHERE datname LIKE 'receiveflow%' ORDER BY 1"
  log "restore IDs with a progress log: $(ls "$STATE_DIR" 2>/dev/null | sed -n 's/^restore-\([0-9]\{14\}\)\.log$/\1/p' | tr '\n' ' ')"
}

case "${1:-}" in
  verify) [ $# -ge 2 ] || fail "usage: verify FILE [SHA256]"; verify "$2" "${3:-}" ;;
  rehearse) [ $# -ge 2 ] || fail "usage: rehearse FILE [SHA256]"; rehearse "$2" "${3:-}" ;;
  restore) [ $# -ge 2 ] || fail "usage: restore FILE [SHA256] [--no-safety-backup]"; restore "$2" "${3:-}" "${4:-}" ;;
  status) [ $# -ge 2 ] || fail "usage: status ID"; status "$2" ;;
  resume) [ $# -ge 2 ] || fail "usage: resume ID"; resume "$2" ;;
  undo) [ $# -ge 2 ] || fail "usage: undo ID"; undo "$2" ;;
  list) list ;;
  *)
    echo "usage: receiveflow-restore verify|rehearse|restore FILE [SHA256] | status|resume|undo ID | list" >&2
    exit 2
    ;;
esac
