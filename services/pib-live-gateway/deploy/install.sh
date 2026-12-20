#!/usr/bin/env bash
# Stage A install (plan rev 6, T9a applies it as root). Dry-run unless --apply.
#
# Adds, and deploy/rollback.sh removes:
#   /opt/pib-live-gateway/                       gateway code (root-owned, not writable by agents)
#   /etc/systemd/system/pib-live-gateway.service unit (enabled; started only once the key is set)
#   /etc/pib-live-gateway/gateway.env            EnvironmentFile from the template (0600, empty key)
#   /var/lib/pib-live-gateway/                   state dir (0700 paperclip) with an empty registry
#   /etc/caddy/pib-live.caddy                    the *.live site
#   /etc/caddy/Caddyfile                         two marked blocks: global on_demand_tls + import
# Not done here (by hand in T9a, see deploy/DNS.md): the DNS record and the key value.

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
parse_args "$@"
mode

# --- preflight: refuse rather than half-install ---------------------------------------
command -v caddy >/dev/null || die "caddy not found"
[ -f "$P_CADDYFILE" ] || die "no Caddyfile at $P_CADDYFILE"
for d in "$ROOT/opt" "$ROOT/etc/systemd/system" "$ROOT/var/lib" "$ROOT/etc/caddy"; do
  [ -d "$d" ] || die "missing directory $d"
done
[ -x "$NODE_BIN" ] || die "node not found at $NODE_BIN (the unit's ExecStart)"
[ -z "$(tail -c 1 "$P_CADDYFILE")" ] || die "$P_CADDYFILE does not end with a newline; fix that first so rollback restores it byte for byte"
if strip_markers "$P_CADDYFILE" | grep -Eq '^[[:space:]]*on_demand_tls\b'; then
  die "$P_CADDYFILE already has an on_demand_tls block not owned by this install; there can be only one"
fi
[ ! -e "$P_LIVECADDY" ] || grep -qF 'Live Build View preview hosts' "$P_LIVECADDY" || die "$P_LIVECADDY exists and is not ours"

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# --- 1. gateway code -------------------------------------------------------------------
say "== 1. gateway code -> $P_APP"
if [ -e "$P_APP" ]; then run rm -rf "$P_APP"; fi
run mkdir -m 0755 "$P_APP"
for item in "${APP_ITEMS[@]}"; do run cp -R "$PKG_DIR/$item" "$P_APP/"; done
own -R root:root "$P_APP"
run chmod -R go-w "$P_APP"

# --- 2. unit ---------------------------------------------------------------------------
say "== 2. unit -> $P_UNIT"
run install -m 0644 "$DEPLOY_DIR/pib-live-gateway.service" "$P_UNIT"

# --- 3. EnvironmentFile (key names only; never a value) -------------------------------
say "== 3. EnvironmentFile -> $P_ENV"
if [ -e "$P_ENV" ]; then
  say "kept the existing $P_ENV (values not read)"
else
  run install -d -m 0700 "$P_ENVDIR"
  run install -m 0600 "$DEPLOY_DIR/gateway.env.template" "$P_ENV"
fi
own -R root:root "$P_ENVDIR"
run chmod 0700 "$P_ENVDIR"
run chmod 0600 "$P_ENV"

# --- 4. state dir + empty registry -----------------------------------------------------
say "== 4. state dir -> $P_STATE"
run install -d -m 0700 "$P_STATE"
own "$RUN_USER:$RUN_USER" "$P_STATE"
if [ "$(id -u)" = 0 ]; then
  run runuser -u "$RUN_USER" -- env "LIVE_STATE_DIR=$P_STATE" "$NODE_BIN" "$P_APP/src/main.mjs" init-registry
else
  run env "LIVE_STATE_DIR=$P_STATE" "$NODE_BIN" "$P_APP/src/main.mjs" init-registry
fi

# --- 5. Caddy site + global on_demand_tls ---------------------------------------------
say "== 5. Caddy -> $P_LIVECADDY and two marked blocks in $P_CADDYFILE"
run install -m 0644 "$DEPLOY_DIR/live.caddy" "$P_LIVECADDY"
if has_markers "$P_CADDYFILE"; then
  say "Caddyfile already has the pib-live-gateway blocks; left unchanged"
else
  # Dry-run: validate against a temp copy of live.caddy (the real one is not written yet).
  live_for_check="$P_LIVECADDY"
  if [ "$APPLY" != 1 ]; then cp "$DEPLOY_DIR/live.caddy" "$scratch/pib-live.caddy"; live_for_check="$scratch/pib-live.caddy"; fi
  add_markers "$P_CADDYFILE" "$live_for_check" > "$scratch/Caddyfile.check"
  say "caddy validate on a temp copy with the snippet: $scratch/Caddyfile.check"
  caddy_validate "$scratch/Caddyfile.check" || die "caddy validate failed; Caddyfile left unchanged"
  say "  caddy validate: Valid configuration"
  add_markers "$P_CADDYFILE" "$P_LIVECADDY" > "$scratch/Caddyfile.new"
  diff -u "$P_CADDYFILE" "$scratch/Caddyfile.new" | sed 's/^/  | /' || true
  replace_caddyfile "$scratch/Caddyfile.new"
fi
sysctl reload caddy

# --- 6. systemd ------------------------------------------------------------------------
say "== 6. systemd"
sysctl daemon-reload
sysctl enable "$UNIT_NAME"
if [ -r "$P_ENV" ] && grep -Eq '^LIVE_SIGNING_KEY=.{32,}$' "$P_ENV"; then
  sysctl restart "$UNIT_NAME"
else
  say "LIVE_SIGNING_KEY is not set in $P_ENV: unit enabled, not started."
  say "Set it (same value as the company secret), then: systemctl start $UNIT_NAME"
fi

# --- 7. checks -------------------------------------------------------------------------
say "== 7. checks"
dns_check
cat <<EOF
Stage A measurement (T9a):
  systemctl show pib-live-gateway -p IPAddressDeny -p IPAddressAllow -p Delegate -p MemoryMax -p TasksMax -p KillMode
  curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:41901/ask?domain=random.$HOST_SUFFIX'   # 403
  curl -s http://127.0.0.1:41901/health
Undo everything above: $(dirname "$0")/rollback.sh --apply
EOF
say "done ($([ "$APPLY" = 1 ] && echo applied || echo dry-run, nothing changed))"
