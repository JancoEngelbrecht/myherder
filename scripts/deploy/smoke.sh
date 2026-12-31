#!/usr/bin/env bash
# Proves a build is live, not only that something answers. Runs in CI after a deploy or a
# rollback:
#   bash scripts/deploy/smoke.sh <site> <commit> [<version.json the deploy built>]
# 1. /api/health: database ok and the server commit is <commit> (the new process runs, not
#    an old one Passenger kept alive). Skipped for a release saved before commits were known.
# 2. / is the app page and its first /assets/*.js file is served.
# 3. /sw.js and /sw-custom.js are served.
# 4. /version.json equals the given file (the app version devices update to), when given.
# Retries for up to 60 s while Passenger starts the new process.
set -uo pipefail

SITE=${1:?usage: smoke.sh <site> <commit> [version.json]}
COMMIT=${2:?usage: smoke.sh <site> <commit> [version.json]}
VERSION_FILE=${3:-}
want_version=''
[ -n "$VERSION_FILE" ] && want_version=$(jq -c . "$VERSION_FILE")

check() {
  local health db commit page asset f live_version
  health=$(curl -fsS --max-time 10 "$SITE/api/health") || {
    echo "health: no answer"
    return 1
  }
  db=$(echo "$health" | jq -r '.db')
  [ "$db" = true ] || {
    echo "health: database not ok ($health)"
    return 1
  }
  commit=$(echo "$health" | jq -r '.commit')
  if [[ $COMMIT != unknown-* ]] && [ "$commit" != "$COMMIT" ]; then
    echo "health: commit $commit, expected $COMMIT (old process?)"
    return 1
  fi
  page=$(curl -fsS --max-time 10 "$SITE/") || {
    echo "app page: no answer"
    return 1
  }
  grep -q '<div id="app"' <<<"$page" || {
    echo "app page: no app root"
    return 1
  }
  asset=$(echo "$page" | grep -o '/assets/[^"]*\.js' | head -1)
  [ -n "$asset" ] || {
    echo "app page: no script found"
    return 1
  }
  curl -fsS --max-time 10 -o /dev/null "$SITE$asset" || {
    echo "app script $asset: not served"
    return 1
  }
  for f in /sw.js /sw-custom.js; do
    curl -fsS --max-time 10 -o /dev/null "$SITE$f" || {
      echo "$f: not served"
      return 1
    }
  done
  if [ -n "$want_version" ]; then
    live_version=$(curl -fsS --max-time 10 -H 'Cache-Control: no-cache' "$SITE/version.json" | jq -c .) || {
      echo "version.json: no answer"
      return 1
    }
    [ "$live_version" = "$want_version" ] || {
      echo "version.json: $live_version, expected $want_version"
      return 1
    }
  fi
  echo "Smoke test passed: commit $commit, database ok, app $asset served${want_version:+, version $want_version}"
}

for i in $(seq 1 12); do
  echo "Attempt $i:"
  if check; then exit 0; fi
  sleep 5
done
echo "Smoke test FAILED: the build is not fully live after 60 s"
exit 1
