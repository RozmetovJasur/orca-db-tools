#!/usr/bin/env bash
# Builds the plugin and copies what Orca runs to LIVE_DIR, the folder Orca loads. Orca ties its approval
# to the exact files, so work in this repo must not touch the loaded copy. Approving stays with the person.
#   scripts/release.sh            run all tests first
#   scripts/release.sh --no-test  copy without the tests
set -euo pipefail
cd "$(dirname "$0")/.."
LIVE_DIR="${LIVE_DIR:-$HOME/orca-plugins/db-tools-live}"
if [ "${1:-}" = "--no-test" ]; then npm run -s build; else npm test; fi
orca plugin validate . --json >/dev/null
mkdir -p "$LIVE_DIR"
rsync -a --delete --exclude '.orca/' --include 'orca-plugin.json' --include 'LICENSE' --include 'README.md' \
  --include 'dist/' --include 'dist/worker.mjs' --include 'ui/' --include 'ui/*' --exclude '*' ./ "$LIVE_DIR/"
rm -rf "$LIVE_DIR/.orca"
out="$(orca plugin dev load "$LIVE_DIR" --json 2>&1 || true)"
printf '%s' "$out" | python3 -c '
import json, sys
text = sys.stdin.read()
try: d = json.loads(text)
except Exception: sys.exit(text)
fp = ((d.get("error") or {}).get("data") or {}).get("approvalFingerprint")
if d.get("ok"): print("Loaded; no new approval needed.")
elif fp: print("Approve it in Orca (a terminal):\n  orca plugin dev load " + sys.argv[1] + " --approve " + fp)
else: sys.exit(json.dumps(d, indent=2))' "$LIVE_DIR"
