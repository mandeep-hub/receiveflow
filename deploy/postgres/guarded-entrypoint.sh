#!/bin/sh
# Entrypoint for the production db service: refuses to create a new, empty
# database unless someone asked for one on purpose.
#
# The official PostgreSQL image creates a new database whenever its data
# directory is empty. In production that would hide a disaster: if the
# database volume were lost, or replaced by a new empty volume of the same
# name, the API would start against an empty database instead of failing.
#
# This script starts PostgreSQL (the image's own docker-entrypoint.sh) only when
#   - $PGDATA already holds a database (PG_VERSION exists), or
#   - the volume carries the one-time marker receiveflow-initialize-new-database,
#     which deploy/host/receiveflow-volumes.sh places in the volume it creates
#     (create) or, after a typed confirmation, in an empty one
#     (arm-new-database). The marker is removed as initialization starts, so
#     it works once.
# Otherwise it stops with an error, PostgreSQL never starts, and the API (which
# waits for a healthy database) doesn't either.
#
# PGDATA is a subdirectory of the volume (…/data/pgdata), so the marker can sit
# beside it: initdb needs an empty directory.

set -eu

VOLUME=${RECEIVEFLOW_DB_VOLUME:-/var/lib/postgresql/data}
MARKER="$VOLUME/receiveflow-initialize-new-database"
: "${PGDATA:?PGDATA must be set}"

case "$PGDATA" in
  "$VOLUME"/?*) ;;
  *)
    echo "receiveflow: PGDATA ($PGDATA) must be a subdirectory of $VOLUME" >&2
    exit 1
    ;;
esac

if [ -s "$PGDATA/PG_VERSION" ]; then
  exec docker-entrypoint.sh "$@"
fi

if [ -d "$PGDATA" ] && [ -n "$(ls -A "$PGDATA" 2>/dev/null)" ]; then
  echo "receiveflow: REFUSING TO START: $PGDATA is not empty but holds no PG_VERSION file." >&2
  echo "receiveflow: The data directory may be damaged. Don't delete anything; see" >&2
  echo "receiveflow: docs/production-deployment.md, \"Persistent volumes\"." >&2
  exit 1
fi

if [ -f "$MARKER" ]; then
  echo "receiveflow: $PGDATA holds no database, and $MARKER is present:"
  echo "receiveflow: creating a NEW, EMPTY database, as requested. The marker is now removed."
  rm -f "$MARKER"
  exec docker-entrypoint.sh "$@"
fi

echo "receiveflow: REFUSING TO START: the database volume holds no database." >&2
echo "receiveflow: If the production database volume was lost or replaced, restore" >&2
echo "receiveflow: from backup; don't create a new database. See" >&2
echo "receiveflow: docs/production-deployment.md, \"Persistent volumes\"." >&2
exit 1
