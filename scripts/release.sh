#!/usr/bin/env bash
# Publishes the plugin's files (manifest, dist/, ui/) to the folder Orca loads (LIVE_DIR), so work in this repo never touches the
# version Orca runs: Orca ties its approval to the exact files, and any edit would hide the plugin
# until it is approved again. Prints the approval command for the new release; approving stays
# with the person.
#   scripts/release.sh            test, copy, print the approval command
#   scripts/release.sh --no-test  copy without running the tests
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LIVE_DIR="${LIVE_DIR:-$HOME/orca-plugins/ork-db-live}"

cd "$ROOT"
npm run build >/dev/null
if [ "${1:-}" != "--no-test" ]; then
  npm run test:worker
  npm run test:ui
fi

mkdir -p "$LIVE_DIR"
# Only what Orca runs: no sources, tests or generated types (.orca would break the approved content hash)
rsync -a --delete --exclude '.orca/' --include 'orca-plugin.json' --include 'LICENSE' --include 'README.md' \
  --include 'dist/***' --include 'ui/***' --exclude '*' ./ "$LIVE_DIR/"

# Orca's plugin list does not show folders, so the first release leaves a marker here (git-ignored)
MARKER="$ROOT/.live-registered"
if [ ! -f "$MARKER" ] || [ "$(cat "$MARKER")" != "$LIVE_DIR" ]; then
  # Same plugin id as the repo itself: Orca must load only one of them
  orca plugin dev unload "$ROOT" --json >/dev/null 2>&1 || true
  # Registering writes .orca/ types into the folder; they would break the approved content hash
  orca plugin dev load "$LIVE_DIR" --json >/dev/null 2>&1 || true
  rm -rf "$LIVE_DIR/.orca"
  printf '%s' "$LIVE_DIR" > "$MARKER"
fi

out="$(orca plugin dev reload "$LIVE_DIR" --json 2>&1 || true)"
fp="$(printf '%s' "$out" | python3 -c 'import json,sys
try:
    d = json.load(sys.stdin)
    print(d.get("error", {}).get("data", {}).get("approvalFingerprint", ""))
except Exception:
    print("")')"
version="$(python3 -c 'import json; print(json.load(open("orca-plugin.json"))["version"])')"

if [ -n "$fp" ]; then
  echo "Release $version copied to $LIVE_DIR. Approve it in Orca:"
  echo "! orca plugin dev reload $LIVE_DIR --json --approve $fp"
else
  echo "Release $version copied to $LIVE_DIR; Orca needs no new approval."
fi
