# Shared by install.sh and rollback.sh. Sourced, not run.
#
# Every path that install.sh adds is listed here, so rollback.sh removes exactly that set.
# --root DIR prefixes every path (tests and recorded runs); production is --root /.

set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_DIR="$(dirname "$DEPLOY_DIR")"

UNIT_NAME="pib-live-gateway.service"
HOST_SUFFIX="live.partnersinbiz.online"
MARK_GLOBAL_BEGIN="	# BEGIN pib-live-gateway on_demand_tls (deploy/rollback.sh removes this block)"
MARK_GLOBAL_END="	# END pib-live-gateway on_demand_tls"
MARK_IMPORT_BEGIN="# BEGIN pib-live-gateway import (deploy/rollback.sh removes this block)"
MARK_IMPORT_END="# END pib-live-gateway import"
# What install.sh copies into the app dir (the gateway needs no build and no node_modules).
APP_ITEMS=(package.json README.md src client profiles fixtures)

APPLY=0
ROOT="/"
ORIGIN_IP=""
# The unit's ExecStart node. Override only for tests (LIVE_DEPLOY_NODE_BIN).
NODE_BIN="${LIVE_DEPLOY_NODE_BIN:-/opt/node24/bin/node}"
RUN_USER="paperclip"
DNS_CHECK=1

usage() {
  cat <<EOF
Usage: $(basename "$0") [--dry-run | --apply] [--root DIR] [--origin-ip IP] [--no-dns-check]

  --dry-run      default. Print every step, change nothing. Still renders the new
                 Caddyfile to a temp copy and runs 'caddy validate' on it.
  --apply        make the changes (root only when --root is /).
  --root DIR     prefix for every path (tests, recorded runs). Default /.
  --origin-ip IP the host's public IPv4 for the DNS-only check. Default: first address of
                 'hostname -I'.
  --no-dns-check skip the dig (tests, offline hosts).
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) APPLY=0 ;;
      --apply) APPLY=1 ;;
      --root) ROOT="${2:?--root needs a directory}"; shift ;;
      --origin-ip) ORIGIN_IP="${2:?--origin-ip needs an address}"; shift ;;
      --no-dns-check) DNS_CHECK=0 ;;
      -h|--help) usage; exit 0 ;;
      *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
  done
  case "$ROOT" in /*) ;; *) die "--root must be an absolute path" ;; esac
  ROOT="${ROOT%/}"
  [ -d "$ROOT/" ] || die "--root $ROOT/ is not a directory"
  if [ "$APPLY" = 1 ] && [ -z "$ROOT" ] && [ "$(id -u)" != 0 ]; then
    die "--apply on the real root needs root"
  fi

  P_APP="$ROOT/opt/pib-live-gateway"
  P_UNIT="$ROOT/etc/systemd/system/$UNIT_NAME"
  P_ENVDIR="$ROOT/etc/pib-live-gateway"
  P_ENV="$P_ENVDIR/gateway.env"
  P_STATE="$ROOT/var/lib/pib-live-gateway"
  P_CADDYFILE="$ROOT/etc/caddy/Caddyfile"
  P_LIVECADDY="$ROOT/etc/caddy/pib-live.caddy"
  P_CADDY_DATA="${CADDY_DATA_DIR:-$ROOT/var/lib/caddy/.local/share/caddy}"
}

say() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
mode() { if [ "$APPLY" = 1 ]; then say "mode: APPLY (root=${ROOT:-/})"; else say "mode: DRY-RUN, nothing changes (root=${ROOT:-/})"; fi; }

# run CMD...: print it; execute only with --apply.
run() {
  printf '+ %s\n' "$*"
  if [ "$APPLY" = 1 ]; then "$@"; fi
}

# chown only when we are root (tests run --apply into a temp root as a normal user).
own() {
  if [ "$(id -u)" = 0 ]; then run chown "$@"; else printf '+ (skipped, not root) chown %s\n' "$*"; fi
}

# systemctl only against the real root; a --root install is files only.
sysctl() {
  if [ -z "$ROOT" ]; then run systemctl "$@"; else printf '+ (skipped, --root) systemctl %s\n' "$*"; fi
}

caddy_validate() {
  local file="$1" out
  if ! out="$(caddy validate --adapter caddyfile --config "$file" 2>&1)"; then
    printf '%s\n' "$out" | tail -n 20 >&2
    return 1
  fi
  printf '%s\n' "$out" | grep -q 'Valid configuration'
}

has_markers() { grep -qF "$MARK_GLOBAL_BEGIN" "$1" || grep -qF "$MARK_IMPORT_BEGIN" "$1"; }

# Caddyfile with both marker blocks removed (stdout).
strip_markers() {
  awk -v gb="$MARK_GLOBAL_BEGIN" -v ge="$MARK_GLOBAL_END" -v ib="$MARK_IMPORT_BEGIN" -v ie="$MARK_IMPORT_END" '
    $0 == gb || $0 == ib { skip = 1; next }
    skip && ($0 == ge || $0 == ie) { skip = 0; next }
    !skip { print }
  ' "$1"
}

# Caddyfile with the on_demand_tls block inside the global options block and an import of
# live.caddy at the end (stdout). $2 = path the import line names.
add_markers() {
  local src="$1" live="$2"
  awk -v gb="$MARK_GLOBAL_BEGIN" -v ge="$MARK_GLOBAL_END" -v snippet="$DEPLOY_DIR/caddyfile-global.snippet" '
    !done && $0 ~ /^[ \t]*(#.*)?$/ { print; next }
    !done {
      if ($0 !~ /^[ \t]*\{[ \t]*$/) { print "no global options block at the top" > "/dev/stderr"; exit 3 }
      print; print gb
      while ((getline line < snippet) > 0) print line
      print ge; done = 1; next
    }
    { print }
  ' "$src"
  printf '%s\nimport %s\n%s\n' "$MARK_IMPORT_BEGIN" "$live" "$MARK_IMPORT_END"
}

# Write $2 (rendered content file) over the Caddyfile atomically, keeping its mode/owner.
replace_caddyfile() {
  local rendered="$1" tmp="$P_CADDYFILE.pib-live.tmp"
  run cp -p "$P_CADDYFILE" "$tmp"
  if [ "$APPLY" = 1 ]; then cat "$rendered" > "$tmp"; fi
  printf '+ (write rendered Caddyfile to %s)\n' "$tmp"
  run mv -f "$tmp" "$P_CADDYFILE"
}

is_cloudflare_ip() {
  # Cloudflare's published IPv4 ranges (https://www.cloudflare.com/ips-v4).
  local ip="$1" range
  for range in 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 \
    108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 \
    162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22; do
    in_cidr "$ip" "$range" && return 0
  done
  return 1
}

in_cidr() {
  local ip="$1" net="${2%/*}" bits="${2#*/}" a b c d x
  IFS=. read -r a b c d <<<"$ip" || return 1
  x=$(( (a << 24) | (b << 16) | (c << 8) | d ))
  IFS=. read -r a b c d <<<"$net"
  local n=$(( (a << 24) | (b << 16) | (c << 8) | d ))
  local m=$(( bits == 0 ? 0 : (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF ))
  [ $(( x & m )) -eq $(( n & m )) ]
}

# DNS-only check (plan rev 6, T0 Q4). Informational: the record is added by hand in T9a.
dns_check() {
  local probe answers ip
  if [ "$DNS_CHECK" = 0 ]; then say "DNS-only check: skipped (--no-dns-check)"; return 0; fi
  [ -n "$ORIGIN_IP" ] || ORIGIN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  probe="dnscheck$(date +%s).$HOST_SUFFIX"
  say "DNS-only check: dig +short A $probe (expect the origin IP ${ORIGIN_IP:-unknown})"
  answers="$(dig +short A "$probe" 2>/dev/null | grep -E '^[0-9.]+$' || true)"
  if [ -z "$answers" ]; then
    say "  DNS: NO RECORD yet. Add *.$HOST_SUFFIX per deploy/DNS.md (DNS-only, grey cloud)."
    return 0
  fi
  for ip in $answers; do
    if [ "$ip" = "$ORIGIN_IP" ]; then
      say "  DNS: OK, $ip is the origin IP (not proxied)."
    elif is_cloudflare_ip "$ip"; then
      say "  DNS: FAIL, $ip is a Cloudflare IP: the record is PROXIED. Set it to DNS-only (grey cloud)."
    else
      say "  DNS: FAIL, $ip is not the origin IP $ORIGIN_IP."
    fi
  done
}
