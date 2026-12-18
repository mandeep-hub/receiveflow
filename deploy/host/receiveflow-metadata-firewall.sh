#!/bin/sh
# Keeps every Docker container away from the Azure Instance Metadata Service
# (IMDS, 169.254.169.254), where the VM's managed identity hands out access
# tokens, and from the Azure host endpoint (168.63.129.16), except for DNS on
# port 53, which Docker's embedded DNS uses to resolve public names for
# containers (Caddy, for Let's Encrypt).
#
# How: one nftables table of our own, inet receiveflow_metadata, with a chain
# on the forward hook. Container traffic leaving the VM is forwarded traffic;
# the VM's own processes send through the output hook, which this table
# doesn't touch. So the backup service, which runs on the VM itself, can still
# get its token from IMDS, while no container can, even a compromised one.
#
# The table doesn't depend on Docker: no Docker chain is used, it can be loaded
# before Docker starts (receiveflow-metadata-firewall.service does that), and
# Docker never changes or removes it, whichever firewall backend it uses.
# Only `nft flush ruleset` would remove it (see docs/production-deployment.md).
#
# Installed as /usr/local/sbin/receiveflow-metadata-firewall.
#
#   receiveflow-metadata-firewall          load the rules (atomic; idempotent)
#   receiveflow-metadata-firewall --check  exit 0 only if they are loaded
#   receiveflow-metadata-firewall --remove remove them (the unit's ExecStop)

set -eu

TABLE=receiveflow_metadata
IMDS=169.254.169.254
WIRESERVER=168.63.129.16

if ! command -v nft >/dev/null 2>&1; then
  echo "receiveflow-metadata-firewall: nft not found (apt-get install nftables)" >&2
  exit 1
fi

check() {
  rules=$(nft list chain inet "$TABLE" forward 2>/dev/null) || return 1
  printf '%s\n' "$rules" | grep -q "type filter hook forward priority" &&
    printf '%s\n' "$rules" | grep -q "ip daddr $IMDS counter packets [0-9]* bytes [0-9]* drop" &&
    printf '%s\n' "$rules" | grep -q "ip daddr $WIRESERVER counter packets [0-9]* bytes [0-9]* drop"
}

case "${1:-}" in
  --check)
    if check; then
      echo "receiveflow-metadata-firewall: rules loaded"
      exit 0
    fi
    echo "receiveflow-metadata-firewall: rules NOT loaded" >&2
    exit 1
    ;;
  --remove)
    nft delete table inet "$TABLE" 2>/dev/null || true
    echo "receiveflow-metadata-firewall: rules removed"
    exit 0
    ;;
  "") ;;
  *)
    echo "usage: receiveflow-metadata-firewall [--check | --remove]" >&2
    exit 2
    ;;
esac

# One transaction: create the table if missing, delete it, define it again.
# Either the complete new table is in place afterwards, or nothing changed.
# Priority -10 runs it before the filter chains (Docker's included); a drop
# in any chain on the hook is final.
nft -f - <<EOF
table inet $TABLE
delete table inet $TABLE
table inet $TABLE {
	chain forward {
		type filter hook forward priority -10; policy accept;
		ip daddr $IMDS counter drop
		ip daddr $WIRESERVER udp dport 53 accept
		ip daddr $WIRESERVER tcp dport 53 accept
		ip daddr $WIRESERVER counter drop
	}
}
EOF

check
echo "receiveflow-metadata-firewall: forwarded (container) traffic to $IMDS and $WIRESERVER is dropped, except DNS"
