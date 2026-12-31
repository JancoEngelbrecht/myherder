# shellcheck shell=bash
# Shared by remote-deploy.sh and rollback.sh. Runs on the production server (cPanel,
# CloudLinux Node.js Selector + Passenger). Sourced, never run on its own.
#
# Database login: the server keeps DB_* in the Node.js Selector app settings, which only
# `node` sees (its wrapper injects them); plain shell tools do not. So a backup gets its
# login from a node-written, owner-only file that is deleted right after.

DEPLOY_DIR=/home/myherder/repositories/myherder
RELEASES=/home/myherder/releases
BACKUPS=/home/myherder/backups
NODEVENV=/home/myherder/nodevenv/repositories/myherder/24/bin/activate
KEEP_RELEASES=3
KEEP_BACKUPS=5
# What a release holds: the same files the deploy tarball ships (deploy.yml)
RELEASE_FILES=(build-info.json app.js package.json package-lock.json knexfile.js dist client/dist
  server/migrations server/cron server/seeds/production)

fatal() {
  echo "FATAL: $*" >&2
  exit 1
}

activate_node() {
  set +u
  # shellcheck disable=SC1090
  source "$NODEVENV"
  set -u
}

enter_app_dir() {
  cd "$DEPLOY_DIR" || fatal "cannot enter $DEPLOY_DIR"
  [ "$(pwd)" = "$DEPLOY_DIR" ] || fatal "cwd is $(pwd), expected $DEPLOY_DIR"
}

# The commit now live, from build-info.json (written by deploy.yml since Phase 37 S5)
live_commit() {
  node -e "
    try { const c = require('./build-info.json').commit; if (c) { process.stdout.write(c); process.exit(0) } } catch {}
    process.exit(1)" 2>/dev/null || echo "unknown-$(date -u +%Y%m%d-%H%M%S)"
}

# Packs the live files into $RELEASES/<name>.tar.gz, so a rollback can bring them back
save_release() {
  local name=$1 files=() f
  mkdir -p "$RELEASES"
  for f in "${RELEASE_FILES[@]}"; do [ -e "$f" ] && files+=("$f"); done
  [ ${#files[@]} -gt 0 ] || fatal "nothing to save in $DEPLOY_DIR"
  tar czf "$RELEASES/$name.tar.gz.part" "${files[@]}"
  mv "$RELEASES/$name.tar.gz.part" "$RELEASES/$name.tar.gz"
  echo "Saved release $name ($(du -h "$RELEASES/$name.tar.gz" | cut -f1))"
}

# Keeps the newest releases, never the ones CURRENT and PREVIOUS name
prune_releases() {
  local keep=() f n=0 list
  [ -f "$RELEASES/CURRENT" ] && keep+=("$(cat "$RELEASES/CURRENT").tar.gz")
  [ -f "$RELEASES/PREVIOUS" ] && keep+=("$(cat "$RELEASES/PREVIOUS").tar.gz")
  # A here-string, not < <(...): the server's CageFS has no /dev/fd
  # shellcheck disable=SC2012 # our own file names, no odd characters
  list=$(ls -1t "$RELEASES"/*.tar.gz 2>/dev/null) || return 0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$((n + 1))
    [ "$n" -le "$KEEP_RELEASES" ] && continue
    [[ " ${keep[*]} " == *" $(basename "$f") "* ]] && continue
    rm -f "$f" && echo "Removed old release $(basename "$f")"
  done <<<"$list"
}

record_releases() {
  local previous=$1 current=$2
  echo "$previous" >"$RELEASES/PREVIOUS"
  echo "$current" >"$RELEASES/CURRENT"
}

stop_app() {
  pkill -u myherder -f 'lsnode:' 2>/dev/null || true
}

# Removes everything except .env, .htaccess, tmp/ and the node_modules symlink.
# node_modules is a CloudLinux-managed symlink into the nodevenv: never delete it,
# or the Node.js Selector breaks.
clean_slate() {
  find . -maxdepth 1 -mindepth 1 \
    ! -name '.env' \
    ! -name '.htaccess' \
    ! -name 'tmp' \
    ! -name 'node_modules' \
    -exec rm -rf {} +
}

install_deps() {
  # --ignore-scripts skips the husky prepare hook (dev-only tool)
  npm ci --omit=dev --ignore-scripts
}

restart_app() {
  mkdir -p tmp
  touch tmp/restart.txt
}

# How many migrations in <dir> the live database has not run yet. Uses the installed knex
# and the production settings (knexfile.js), with the NEW migration files. Prints only the
# number (knexfile's dotenv logs to stdout, so the last line is taken and checked).
pending_migrations() {
  local dir=$1 out n
  out=$(node -e "
    const cfg = require('./knexfile').production
    const knex = require('knex')({ ...cfg, migrations: { ...cfg.migrations, directory: process.argv[1] } })
    knex.migrate.list()
      .then(([, pending]) => { console.log(pending.length); return knex.destroy() })
      .catch((err) => { console.error(err.message); process.exit(1) })" "$dir") || return 1
  n=$(tail -n 1 <<<"$out")
  [[ $n =~ ^[0-9]+$ ]] || { echo "unexpected migration count: $out" >&2; return 1; }
  echo "$n"
}

# Dumps the live database to $BACKUPS/<name>.sql.gz; fails (non-zero) if anything goes wrong
backup_database() {
  local name=$1 cnf db out
  mkdir -p "$BACKUPS"
  chmod 700 "$BACKUPS"
  cnf=$(mktemp)
  out="$BACKUPS/$name.sql.gz"
  db=$(node -e "
    const fs = require('fs'); const e = process.env
    fs.writeFileSync(process.argv[1], '[client]\nhost=' + (e.DB_HOST || 'localhost') + '\nport=' + (e.DB_PORT || 3306) +
      '\nuser=' + e.DB_USER + '\npassword=' + e.DB_PASSWORD + '\n', { mode: 0o600 })
    process.stdout.write(e.DB_NAME || '')" "$cnf") || { rm -f "$cnf"; return 1; }
  [ -n "$db" ] || { rm -f "$cnf"; echo "no DB_NAME" >&2; return 1; }
  if ! mariadb-dump --defaults-extra-file="$cnf" --single-transaction --routines --no-tablespaces "$db" \
    | gzip >"$out.part"; then
    rm -f "$cnf" "$out.part"
    return 1
  fi
  rm -f "$cnf"
  gunzip -t "$out.part" || { rm -f "$out.part"; return 1; }
  zcat "$out.part" | tail -1 | grep -q 'Dump completed' || { rm -f "$out.part"; return 1; }
  mv "$out.part" "$out"
  chmod 600 "$out"
  echo "Backup $out ($(du -h "$out" | cut -f1))"
  # Keep the newest pre-deploy dumps; other files in the folder are left alone
  # shellcheck disable=SC2012 # our own file names, no odd characters
  ls -1t "$BACKUPS"/pre-deploy-*.sql.gz 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f
}
