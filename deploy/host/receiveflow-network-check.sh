#!/bin/sh
# Tests every connection the production design allows, and every one it
# blocks, from inside the running containers. Run as root on the VM, from the
# deployment directory, after `up -d` and after every reboot:
#
#   sudo deploy/host/receiveflow-network-check.sh
#
# Each probe runs a throwaway container in the network namespace of the
# container under test (--network container:<id>): same interfaces, routes,
# DNS and firewall rules as that container, without changing it or needing
# tools inside it. The probe image is POSTGRES_IMAGE (already on the VM; it has
# bash and timeout), run as nobody with no capabilities. A probe opens one TCP
# connection and sends nothing.
#
# Tests from outside the VM (which ports the internet can reach) can't run
# here; docs/production-deployment.md, "Network checks", lists them.
#
# Exit status 0 only if every check passes.

set -eu

COMPOSE_FILE=docker-compose.production.yml
ENV_FILE=.env.production
[ -f "$COMPOSE_FILE" ] && [ -f "$ENV_FILE" ] || {
  echo "run from the deployment directory (with $COMPOSE_FILE and $ENV_FILE)" >&2
  exit 2
}

compose() { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

PROBE_IMAGE=$(sed -n 's/^POSTGRES_IMAGE=//p' "$ENV_FILE")
ACME_HOST=acme-v02.api.letsencrypt.org
IMDS=169.254.169.254
WIRESERVER=168.63.129.16
failures=0

pass() { echo "PASS  $*"; }
failed() { echo "FAIL  $*"; failures=$((failures + 1)); }

container_of() {
  id=$(compose ps -q "$1")
  [ -n "$id" ] || { echo "service $1 is not running; start the stack first" >&2; exit 2; }
  echo "$id"
}

ip_on() { # service network
  docker inspect --format "{{(index .NetworkSettings.Networks \"receiveflow-prod-$2\").IPAddress}}" "$(container_of "$1")"
}

# probe service host port -> open | closed | error
probe() {
  status=0
  docker run --rm --pull never --network "container:$(container_of "$1")" \
    --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges --read-only \
    --log-driver none --entrypoint timeout "$PROBE_IMAGE" \
    3 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$2" "$3" >/dev/null 2>&1 || status=$?
  case "$status" in
    0) echo open ;;
    1 | 124) echo closed ;; # refused, unreachable, unresolvable, or timed out (dropped)
    *) echo "error($status)" ;;
  esac
}

expect() { # open|closed service host port description
  result=$(probe "$2" "$3" "$4")
  if [ "$result" = "$1" ]; then
    pass "$5 ($2 -> $3:$4 $result)"
  else
    failed "$5 ($2 -> $3:$4 is $result, expected $1)"
  fi
}

docker image inspect "$PROBE_IMAGE" >/dev/null 2>&1 || {
  echo "probe image $PROBE_IMAGE is not on this VM; pull the stack's images first" >&2
  exit 2
}

echo "== Networks"
for network in edge proxy app data; do
  internal=$(docker network inspect --format '{{.Internal}}' "receiveflow-prod-$network")
  want=true
  [ "$network" = edge ] && want=false
  if [ "$internal" = "$want" ]; then
    pass "receiveflow-prod-$network internal=$internal"
  else
    failed "receiveflow-prod-$network internal=$internal, expected $want"
  fi
done
for entry in caddy:edge,proxy web:app,proxy api:app,data db:data; do
  service=${entry%%:*}
  want=${entry#*:}
  got=$(docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$(container_of "$service")" |
    tr ' ' '\n' | sed -n 's/^receiveflow-prod-//p' | sort | paste -sd, -)
  if [ "$got" = "$want" ]; then pass "$service joins $got"; else failed "$service joins '$got', expected $want"; fi
done

echo "== Published ports"
for service in caddy web api db; do
  ports=$(docker inspect --format '{{range $port, $bindings := .NetworkSettings.Ports}}{{if $bindings}}{{$port}} {{end}}{{end}}' "$(container_of "$service")" | xargs)
  want=""
  [ "$service" = caddy ] && want="443/tcp 80/tcp"
  if [ "$ports" = "$want" ]; then pass "$service publishes: ${ports:-nothing}"; else failed "$service publishes '$ports', expected '${want:-nothing}'"; fi
done
# Listening TCP sockets on the VM other than loopback, SSH, 80 and 443.
unexpected=$(ss -Hltn | awk '{print $4}' | grep -vE '^(127\.[0-9.]+|\[::1\])(%[a-z0-9]+)?:[0-9]+$' | grep -vE ':(22|80|443)$' || true)
if [ -z "$unexpected" ]; then pass "the VM listens only on 22, 80 and 443 (besides loopback)"; else failed "the VM also listens on: $(echo "$unexpected" | xargs)"; fi

echo "== Permitted connections"
expect open caddy web 80 "Caddy reaches Nginx"
expect open web api 3000 "Nginx reaches the API"
expect open api db 5432 "the API reaches PostgreSQL"
expect open caddy "$ACME_HOST" 443 "Caddy reaches Let's Encrypt (public DNS works)"
expect open caddy "$WIRESERVER" 53 "Caddy reaches Azure DNS"
for job in grants db-roles; do
  if compose run --rm --no-deps --entrypoint pg_isready "$job" -h db -p 5432 -t 3 >/dev/null 2>&1; then
    pass "one-off job $job reaches PostgreSQL"
  else
    failed "one-off job $job can't reach PostgreSQL"
  fi
done
if compose run --rm --no-deps --entrypoint node migrate -e \
  "require('net').connect(5432,'db').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),3000)" \
  >/dev/null 2>&1; then
  pass "one-off job migrate reaches PostgreSQL"
else
  failed "one-off job migrate can't reach PostgreSQL"
fi

echo "== Blocked connections (by IP address, so missing DNS names don't hide a route)"
API_IP=$(ip_on api app)
DB_IP=$(ip_on db data)
OUTSIDE_IP=$(getent ahostsv4 "$ACME_HOST" | awk 'NR == 1 { print $1 }')
expect closed caddy "$API_IP" 3000 "Caddy can't reach the API"
expect closed caddy "$DB_IP" 5432 "Caddy can't reach PostgreSQL"
expect closed web "$DB_IP" 5432 "Nginx can't reach PostgreSQL"
for service in web api db; do
  expect closed "$service" "$OUTSIDE_IP" 443 "$service has no internet access"
done

echo "== Azure metadata service"
for service in caddy web api db; do
  expect closed "$service" "$IMDS" 80 "$service can't reach the metadata service"
  expect closed "$service" "$WIRESERVER" 80 "$service can't reach the Azure host endpoint"
done
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H 'Metadata: true' \
  "http://$IMDS/metadata/instance?api-version=2021-02-01" || true)
if [ "$code" = 200 ]; then pass "the VM itself reaches the metadata service (HTTP 200)"; else failed "the VM itself gets HTTP '$code' from the metadata service, expected 200"; fi
if /usr/local/sbin/receiveflow-metadata-firewall --check >/dev/null 2>&1; then pass "metadata firewall rules loaded"; else failed "metadata firewall rules NOT loaded"; fi

echo
if [ "$failures" = 0 ]; then
  echo "All network checks passed."
else
  echo "$failures network check(s) FAILED." >&2
  exit 1
fi
