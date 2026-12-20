#!/usr/bin/env bash
# Stage A rollback (plan rev 6, Stages table). Dry-run unless --apply.
# Removes everything deploy/install.sh adds, plus the certificates Caddy issued for *.live,
# then lists the two manual steps (DNS record, company secret).

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
parse_args "$@"
mode

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# --- 1. stop and remove the unit -------------------------------------------------------
say "== 1. unit"
if [ -e "$P_UNIT" ]; then
  sysctl disable --now "$UNIT_NAME"
  run rm -f "$P_UNIT"
  sysctl daemon-reload
  sysctl reset-failed "$UNIT_NAME" 2>/dev/null || true
else
  say "no unit file at $P_UNIT"
fi

# --- 2. Caddy: drop the marked blocks first, then the site file, then reload ----------
say "== 2. Caddy"
if [ -f "$P_CADDYFILE" ] && has_markers "$P_CADDYFILE"; then
  strip_markers "$P_CADDYFILE" > "$scratch/Caddyfile.new"
  say "caddy validate on a temp copy without the blocks: $scratch/Caddyfile.new"
  caddy_validate "$scratch/Caddyfile.new" || die "caddy validate failed on the restored Caddyfile; nothing changed in Caddy"
  say "  caddy validate: Valid configuration"
  diff -u "$P_CADDYFILE" "$scratch/Caddyfile.new" | sed 's/^/  | /' || true
  replace_caddyfile "$scratch/Caddyfile.new"
else
  say "no pib-live-gateway blocks in $P_CADDYFILE"
fi
if [ -e "$P_LIVECADDY" ]; then run rm -f "$P_LIVECADDY"; fi
sysctl reload caddy

# --- 3. code, EnvironmentFile, state ---------------------------------------------------
say "== 3. files"
for p in "$P_APP" "$P_ENVDIR" "$P_STATE"; do
  if [ -e "$p" ]; then run rm -rf "$p"; else say "absent: $p"; fi
done

# --- 4. issued certificates in Caddy storage -------------------------------------------
say "== 4. certificates for *.$HOST_SUFFIX in $P_CADDY_DATA"
if [ -d "$P_CADDY_DATA/certificates" ] && [ -r "$P_CADDY_DATA/certificates" ]; then
  found=0
  for d in "$P_CADDY_DATA"/certificates/*/*."$HOST_SUFFIX"; do
    [ -d "$d" ] || continue
    found=1
    run rm -rf "$d"
  done
  [ "$found" = 1 ] || say "none"
else
  say "cannot list $P_CADDY_DATA/certificates (absent or not readable; run as root)"
fi

# --- 5. manual -------------------------------------------------------------------------
cat <<EOF
== 5. by hand (not scripted: no zone token on this host)
  - Cloudflare, zone partnersinbiz.online: delete the A record *.live (see deploy/DNS.md).
  - Paperclip: delete the Live plugin's company signing-key secret.
EOF
say "done ($([ "$APPLY" = 1 ] && echo applied || echo dry-run, nothing changed))"
