#!/bin/sh
# Creates and checks ReceiveFlow's three production Docker volumes. Run as root
# on the VM. docs/production-deployment.md, "Persistent volumes", explains when.
#
#   receiveflow-volumes.sh create            first setup only: create all three
#   receiveflow-volumes.sh check             before every `up`, and after a reboot
#   receiveflow-volumes.sh arm-new-database  allow one new, EMPTY database
#   receiveflow-volumes.sh record            accept the volumes as they are now
#   receiveflow-volumes.sh recreate VOLUME   replace one lost volume (restore only)
#
# How an empty replacement database is prevented:
#   - create refuses if any of the volumes, or a record of an earlier create,
#     already exists. It labels each volume and records its creation time in
#     /etc/receiveflow/volumes.created, outside Docker's data directory.
#   - check fails if a volume is missing, unlabelled or not the recorded one
#     (a different creation time means it was deleted and created again), or
#     if the database volume is empty without the one-time marker.
#   - the db container itself (deploy/postgres/guarded-entrypoint.sh) refuses
#     to initialize an empty volume without the marker, even when nobody ran
#     check. create places the marker once; arm-new-database and recreate,
#     each after a typed confirmation, are the only other ways to place it.

set -eu

STATE_DIR=${RECEIVEFLOW_STATE_DIR:-/etc/receiveflow}
RECORD="$STATE_DIR/volumes.created"
LABEL=org.receiveflow.volume
MARKER=receiveflow-initialize-new-database
CONFIRMATION="create an empty database"

# role volume-name
VOLUMES="pgdata receiveflow-prod-pgdata
caddy-data receiveflow-prod-caddy-data
caddy-config receiveflow-prod-caddy-config"

say() { echo "receiveflow-volumes: $*"; }
fail() { echo "receiveflow-volumes: $*" >&2; exit 1; }

require_root() {
  [ "$(id -u)" = 0 ] || fail "run as root (sudo); it reads the volumes' directories"
}

exists() { docker volume inspect --format '{{.Name}}' "$1" >/dev/null 2>&1; }

# driver|mountpoint|created-at|label
describe() {
  docker volume inspect --format "{{.Driver}}|{{.Mountpoint}}|{{.CreatedAt}}|{{index .Labels \"$LABEL\"}}" "$1"
}

field() { printf '%s\n' "$1" | cut -d '|' -f "$2"; }

mountpoint_of() { field "$(describe "$1")" 2; }

recorded_creation() {
  [ -f "$RECORD" ] && awk -v name="$1" '$1 == name { print $2 }' "$RECORD"
}

write_record() {
  mkdir -p "$STATE_DIR"
  tmp="$RECORD.tmp"
  {
    echo "# Written by receiveflow-volumes.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ). Volume name, Docker creation time."
    echo "$VOLUMES" | while read -r _role name; do
      echo "$name $(field "$(describe "$name")" 3)"
    done
  } >"$tmp"
  chmod 0644 "$tmp"
  mv "$tmp" "$RECORD"
}

create() {
  require_root
  if [ -f "$RECORD" ]; then
    fail "REFUSED: volumes were already created ($RECORD). If one is missing now, its data is lost: restore from backup instead of creating new volumes."
  fi
  echo "$VOLUMES" | while read -r _role name; do
    if exists "$name"; then
      fail "REFUSED: volume $name already exists; nothing was created."
    fi
  done

  echo "$VOLUMES" | while read -r role name; do
    docker volume create --driver local --label "$LABEL=$role" "$name" >/dev/null
    say "created $name"
  done

  # The one-time permission for the db container to create the new database.
  marker="$(mountpoint_of receiveflow-prod-pgdata)/$MARKER"
  : >"$marker"
  chmod 0600 "$marker"

  write_record
  say "recorded in $RECORD"
  check
}

check() {
  require_root
  problems=0
  [ -f "$RECORD" ] || { echo "FAIL  no record of creation ($RECORD): run create, first setup only" >&2; problems=1; }

  for entry in $(echo "$VOLUMES" | tr ' ' ':'); do
    role=${entry%%:*}
    name=${entry#*:}
    if ! exists "$name"; then
      echo "FAIL  $name is missing. Don't create it by hand: see \"Persistent volumes\"." >&2
      problems=1
      continue
    fi
    info=$(describe "$name")
    driver=$(field "$info" 1)
    mountpoint=$(field "$info" 2)
    created=$(field "$info" 3)
    label=$(field "$info" 4)
    expected=$(recorded_creation "$name" || true)

    if [ "$label" != "$role" ]; then
      echo "FAIL  $name was not created by receiveflow-volumes.sh (label $LABEL is '$label', expected '$role')" >&2
      problems=1
    elif [ "$driver" != local ]; then
      echo "FAIL  $name uses driver '$driver', expected local" >&2
      problems=1
    elif [ -n "$expected" ] && [ "$created" != "$expected" ]; then
      echo "FAIL  $name was created $created, but the recorded volume was created $expected: it was deleted and replaced" >&2
      problems=1
    elif [ -f "$RECORD" ] && [ -z "$expected" ]; then
      echo "FAIL  $name is not in $RECORD" >&2
      problems=1
    fi

    case "$role" in
      pgdata)
        if [ -s "$mountpoint/pgdata/PG_VERSION" ]; then
          echo "OK    $name: database present (PostgreSQL $(cat "$mountpoint/pgdata/PG_VERSION"))"
        elif [ -f "$mountpoint/$MARKER" ]; then
          echo "NEW   $name: empty; db will create a NEW, EMPTY database on its next start"
        else
          echo "FAIL  $name: holds no database and no marker; db will refuse to start. Restore from backup." >&2
          problems=1
        fi
        ;;
      caddy-data)
        if [ -d "$mountpoint/caddy/certificates" ]; then
          echo "OK    $name: certificates present"
        else
          echo "NEW   $name: no certificates yet; Caddy will request them"
        fi
        ;;
      caddy-config)
        echo "OK    $name"
        ;;
    esac
  done

  [ "$problems" = 0 ] || fail "check FAILED: don't start the stack"
  say "check passed"
}

arm_new_database() {
  require_root
  name=receiveflow-prod-pgdata
  exists "$name" || fail "$name is missing"
  [ "$(field "$(describe "$name")" 4)" = pgdata ] || fail "$name was not created by receiveflow-volumes.sh"
  mountpoint=$(mountpoint_of "$name")
  if [ -e "$mountpoint/pgdata" ] && [ -n "$(ls -A "$mountpoint/pgdata" 2>/dev/null)" ]; then
    fail "REFUSED: $name is not empty"
  fi

  echo "This lets the db container create a NEW, EMPTY database in $name on its next start."
  echo "Only do this for a first setup that failed, or to restore a backup into it."
  printf 'Type "%s" to continue: ' "$CONFIRMATION"
  read -r answer || answer=
  [ "$answer" = "$CONFIRMATION" ] || fail "not confirmed; nothing was changed"

  : >"$mountpoint/$MARKER"
  chmod 0600 "$mountpoint/$MARKER"
  say "marker placed; the next db start creates an empty database"
}

record() {
  require_root
  echo "$VOLUMES" | while read -r _role name; do
    exists "$name" || fail "$name is missing; nothing was recorded"
  done
  echo "This accepts the three volumes as they are now as the production volumes."
  printf 'Type "record" to continue: '
  read -r answer || answer=
  [ "$answer" = record ] || fail "not confirmed; nothing was changed"
  write_record
  say "recorded in $RECORD"
}

# Replaces one volume that no longer exists, e.g. after the database volume
# was lost; docs/backup-and-restore.md. The new database volume gets the
# marker: the db container creates an empty database, and the restore fills it.
recreate() {
  require_root
  name=${1:-}
  role=$(echo "$VOLUMES" | awk -v name="$name" '$2 == name { print $1 }')
  [ -n "$role" ] || fail "usage: recreate receiveflow-prod-pgdata | receiveflow-prod-caddy-data | receiveflow-prod-caddy-config"
  [ -f "$RECORD" ] || fail "no record of creation ($RECORD); on a new VM, use create"
  if exists "$name"; then
    fail "REFUSED: $name exists; nothing was changed. Only a volume that is gone can be recreated."
  fi

  echo "This creates a new, EMPTY $name and records it as the production volume."
  [ "$role" = pgdata ] && echo "The db container will create an empty database in it; restore a backup next."
  printf 'Type "recreate %s" to continue: ' "$name"
  read -r answer || answer=
  [ "$answer" = "recreate $name" ] || fail "not confirmed; nothing was changed"

  docker volume create --driver local --label "$LABEL=$role" "$name" >/dev/null
  if [ "$role" = pgdata ]; then
    : >"$(mountpoint_of "$name")/$MARKER"
    chmod 0600 "$(mountpoint_of "$name")/$MARKER"
  fi
  tmp="$RECORD.tmp"
  {
    awk -v name="$name" '$1 != name' "$RECORD"
    echo "$name $(field "$(describe "$name")" 3)"
  } >"$tmp"
  chmod 0644 "$tmp"
  mv "$tmp" "$RECORD"
  say "recreated $name and recorded it in $RECORD"
}

case "${1:-}" in
  create) create ;;
  check) check ;;
  arm-new-database) arm_new_database ;;
  record) record ;;
  recreate) recreate "${2:-}" ;;
  *)
    echo "usage: receiveflow-volumes.sh create | check | arm-new-database | record | recreate VOLUME" >&2
    exit 2
    ;;
esac
