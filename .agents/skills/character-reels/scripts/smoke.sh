#!/usr/bin/env bash
# Smoke render: placeholder inputs -> MP4 -> preset check -> inspection PNGs.
# Usage: scripts/smoke.sh [out_dir]   (default: $TMPDIR/character-reels-smoke)
set -euo pipefail
py="${PYTHON:-python3}"
here="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-${TMPDIR:-/tmp}/character-reels-smoke}"
mkdir -p "$out"
"$py" "$here/scripts/make_placeholders.py" "$here/examples/placeholder" >/dev/null
"$py" "$here/scripts/reel.py" "$here/examples/smoke.json" -o "$out/smoke.mp4" \
  --frame-hash --inspect 0.3,1.0,3.0,5.0,8.0 --inspect-dir "$out/frames" | tee "$out/render.json"
"$py" "$here/scripts/verify_export.py" "$out/smoke.mp4" | tee "$out/verify.json"
