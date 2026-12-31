#!/usr/bin/env bash
# Runs on the production server, started by deploy.yml after it uploaded the tarball:
#   bash ~/deploy-scripts/remote-deploy.sh <commit>
# Saves the live release (for rollback.sh), dumps the database when migrations are
# pending (and stops before anything is deleted if that fails), then deploys the tarball.
# Prints PENDING_MIGRATIONS=<n>: deploy.yml only rolls back code by itself when it is 0.
set -euo pipefail

NEW_COMMIT=${1:?usage: remote-deploy.sh <commit>}
TARBALL=/home/myherder/deploy.tar.gz
STAGE=/home/myherder/deploy-stage
# shellcheck source=scripts/deploy/common.sh
source "$(dirname "$0")/common.sh"

echo ">>> [1/11] Activating nodevenv"
activate_node

echo ">>> [2/11] Verifying tarball exists"
[ -f "$TARBALL" ] || fatal "$TARBALL not found"
ls -lh "$TARBALL"

echo ">>> [3/11] Entering deploy dir"
enter_app_dir
OLD_COMMIT=$(live_commit)
echo "Live now: $OLD_COMMIT, deploying: $NEW_COMMIT"

echo ">>> [4/11] Counting pending migrations (new migration files, live database)"
rm -rf "$STAGE" && mkdir -p "$STAGE"
tar xzf "$TARBALL" -C "$STAGE" server/migrations
PENDING=$(pending_migrations "$STAGE/server/migrations") || fatal "could not list migrations"
rm -rf "$STAGE"
echo "PENDING_MIGRATIONS=$PENDING"

echo ">>> [5/11] Database backup"
if [ "$PENDING" -gt 0 ]; then
  backup_database "pre-deploy-$NEW_COMMIT" || fatal "database backup failed: deploy stopped, nothing changed"
else
  echo "No pending migrations: no backup needed"
fi

echo ">>> [6/11] Saving the live release for rollback"
save_release "$OLD_COMMIT"

echo ">>> [7/11] Stopping app (pkill lsnode)"
stop_app

echo ">>> [8/11] Clean slate: removing everything except .env, .htaccess, tmp/, node_modules symlink"
clean_slate
ls -la

echo ">>> [9/11] Extracting tarball"
tar xzf "$TARBALL"
rm -f "$TARBALL"
ls -la

echo ">>> [10/11] Installing production deps into nodevenv"
install_deps

echo ">>> [11/11] Running migrations, restarting Passenger"
npx knex migrate:latest --env production
restart_app
record_releases "$OLD_COMMIT" "$NEW_COMMIT"
prune_releases

echo "Deployed commit: $NEW_COMMIT (previous: $OLD_COMMIT)"
