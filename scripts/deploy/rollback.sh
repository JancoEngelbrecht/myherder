#!/usr/bin/env bash
# Runs on the production server, started by rollback.yml or by deploy.yml after a failed
# smoke test:
#   bash ~/deploy-scripts/rollback.sh [<commit>]     (empty: the release in ~/releases/PREVIOUS)
# Puts the code of a saved release back. NEVER touches the database: if a deploy ran a
# migration, old code may not fit the new schema; restoring a dump loses what farmers saved
# since, so that is always a person's decision (docs/reference/testing-ci.md).
set -euo pipefail

# shellcheck source=scripts/deploy/common.sh
source "$(dirname "$0")/common.sh"

TARGET=${1:-}
if [ -z "$TARGET" ]; then
  [ -f "$RELEASES/PREVIOUS" ] || fatal "no commit given and no $RELEASES/PREVIOUS"
  TARGET=$(cat "$RELEASES/PREVIOUS")
fi

echo ">>> [1/6] Activating nodevenv, entering deploy dir"
activate_node
enter_app_dir
LIVE=$(live_commit)
echo "Live now: $LIVE, rolling back to: $TARGET"

echo ">>> [2/6] Saving the live release (so this rollback can be undone)"
save_release "$LIVE"
[ -f "$RELEASES/$TARGET.tar.gz" ] || {
  echo "Saved releases:" >&2
  ls -1t "$RELEASES"/*.tar.gz >&2 || true
  fatal "no saved release $TARGET"
}

echo ">>> [3/6] Stopping app"
stop_app

echo ">>> [4/6] Clean slate, unpacking $TARGET"
clean_slate
tar xzf "$RELEASES/$TARGET.tar.gz"

echo ">>> [5/6] Installing its production deps"
install_deps

echo ">>> [6/6] Restarting Passenger (database untouched)"
restart_app
record_releases "$LIVE" "$TARGET"
prune_releases

echo "ROLLED_BACK_TO=$TARGET"
