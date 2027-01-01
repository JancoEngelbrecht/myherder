#!/usr/bin/env bash
# Runs on the production server, started by deploy.yml after it uploaded the tarball:
#   bash ~/deploy-scripts/remote-deploy.sh <commit>
# Saves the live release (for rollback.sh), dumps the database when migrations are
# pending (and stops before anything is deleted if that fails), rehearses those migrations
# on a copy of the live database (stops if they fail there), then deploys the tarball.
# Prints PENDING_MIGRATIONS=<n>: deploy.yml only rolls back code by itself when it is 0.
set -euo pipefail

NEW_COMMIT=${1:?usage: remote-deploy.sh <commit>}
TARBALL=/home/myherder/deploy.tar.gz
STAGE=/home/myherder/deploy-stage
# shellcheck source=scripts/deploy/common.sh
source "$(dirname "$0")/common.sh"

echo ">>> [1/12] Activating nodevenv"
activate_node

echo ">>> [2/12] Verifying tarball exists"
[ -f "$TARBALL" ] || fatal "$TARBALL not found"
ls -lh "$TARBALL"

echo ">>> [3/12] Entering deploy dir"
enter_app_dir
OLD_COMMIT=$(live_commit)
echo "Live now: $OLD_COMMIT, deploying: $NEW_COMMIT"

echo ">>> [4/12] Counting pending migrations (new migration files, live database)"
rm -rf "$STAGE" && mkdir -p "$STAGE"
tar xzf "$TARBALL" -C "$STAGE" server/migrations
PENDING=$(pending_migrations "$STAGE/server/migrations") || fatal "could not list migrations"
echo "PENDING_MIGRATIONS=$PENDING"

echo ">>> [5/12] Database backup"
if [ "$PENDING" -gt 0 ]; then
  backup_database "pre-deploy-$NEW_COMMIT" || fatal "database backup failed: deploy stopped, nothing changed"
else
  echo "No pending migrations: no backup needed"
fi

echo ">>> [6/12] Rehearsing the migrations on a copy of the live database ($REHEARSAL_DB)"
if [ "$PENDING" -gt 0 ]; then
  rehearse_migrations "$BACKUPS/pre-deploy-$NEW_COMMIT.sql.gz" "$STAGE/server/migrations" ||
    fatal "migrations failed on a copy of the live data: deploy stopped, the live site and database are untouched"
else
  echo "No pending migrations: nothing to rehearse"
fi
rm -rf "$STAGE"

echo ">>> [7/12] Saving the live release for rollback"
save_release "$OLD_COMMIT"

echo ">>> [8/12] Stopping app (pkill lsnode)"
stop_app

echo ">>> [9/12] Clean slate: removing everything except .env, .htaccess, tmp/, node_modules symlink"
clean_slate
ls -la

echo ">>> [10/12] Extracting tarball"
tar xzf "$TARBALL"
rm -f "$TARBALL"
ls -la

echo ">>> [11/12] Installing production deps into nodevenv"
install_deps

echo ">>> [12/12] Running migrations, restarting Passenger"
npx knex migrate:latest --env production
restart_app
record_releases "$OLD_COMMIT" "$NEW_COMMIT"
prune_releases

echo "Deployed commit: $NEW_COMMIT (previous: $OLD_COMMIT)"
