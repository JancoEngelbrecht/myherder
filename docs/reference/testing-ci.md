# Tests, CI and deploy safety nets

What protects production, when each net runs, and whether it can stop a deploy. Keep this table up to date when a check is added or changed (Phase 37 plan: `plans/ci-safety-nets.md`).

## Where checks run

- **Git hooks (your machine, `.husky/`):** pre-commit runs lint-staged and rebuilds `client/dist` when `client/src` changed; commit-msg runs commitlint (conventional types only: `feat`, `fix`, `ci`, `test`, `docs`, `chore`, `build`, `refactor`, `perf`, `style`, `revert`); pre-push runs the backend and frontend tests and refuses while `client/` has uncommitted changes. Hooks don't run in a git worktree: run the checks by hand there.
- **`checks.yml` (GitHub Actions):** runs for every push to a branch other than main, and for pull requests from forks. A newer push to the same branch cancels the older run. Can also be started by hand (Actions → Checks → Run workflow), optionally with `update_from` = a commit to run the update test from that version.
- **`e2e-nightly.yml`:** the whole production-stack suite every night at 00:30 UTC (02:30 SAST), and by hand. Never deploys, never blocks; GitHub emails the repo owner when it fails.
- **`deploy.yml`:** on a push to main it first calls `checks.yml`; the deploy starts only when **every** job there passed. One whole run (checks + deploy) at a time, in push order (workflow-level `concurrency: production-deploy`): a later push waits until the earlier run is finished; while it waits, a newer push replaces it. A lock on the deploy job alone would not keep push order (a later push's checks can finish first).

## The nets

| Net                                                    | Command                                            | Runs in CI                                                            | Blocks deploy      |
| ------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------- | ------------------ |
| Lint (incl. security rules)                            | `npm run lint`                                     | yes (`quality-gates`)                                                 | yes                |
| Type checks, server + client                           | `npm run typecheck`, client `typecheck`            | yes                                                                   | yes                |
| Backend tests on SQLite                                | `npm test`                                         | yes                                                                   | yes                |
| Frontend tests                                         | `cd client && npm run test:run`                    | yes                                                                   | yes                |
| Boot test (compiled server starts)                     | (CI step)                                          | yes                                                                   | yes                |
| **Backend tests on MariaDB 11.4**                      | `npm run test:mysql`                               | yes (`mysql`)                                                         | yes                |
| **Security audit, shipped packages**                   | `node scripts/audit-check.js`                      | yes                                                                   | yes                |
| Security audit, dev tools                              | `npm audit --audit-level=high`                     | yes                                                                   | no (warns only)    |
| **Dead code (knip)**                                   | `npm run knip`                                     | yes                                                                   | yes                |
| **Deploy scripts (shellcheck)**                        | `shellcheck -x scripts/deploy/*.sh`                | yes                                                                   | yes                |
| **Push delivery e2e (Docker)**                         | `npm run test:push-e2e`                            | when alert code changed; nightly                                      | yes, when it runs  |
| **Prod-stack e2e: smoke**                              | `npm run test:prod-e2e -- --smoke`                 | yes (`e2e`)                                                           | yes                |
| Prod-stack e2e: data truth                             | `npm run test:prod-e2e -- --data-truth`            | yes (`e2e`)                                                           | not yet (warns)    |
| First save (app saved on a weak signal)                | `npm run test:first-save`                          | yes (`e2e`)                                                           | not yet (warns)    |
| Prod-stack e2e: update from live version               | `npm run test:prod-e2e -- --update-from <commit>`  | when the app changed (`e2e-update`)                                   | yes                |
| Prod-stack e2e: whole suite (7 groups)                 | `npm run test:prod-e2e:parallel`                   | nightly                                                               | no                 |
| Prod-stack e2e as a cheap phone (touch, 4x slower CPU) | `E2E_PHONE=cheap npm run test:prod-e2e -- --smoke` | nightly (smoke + data truth, milk slice 29)                           | no                 |
| Real Android device, 10 min by hand                    | [release-checklist.md](release-checklist.md)       | after a deploy that changed offline, sync, milk or the service worker | a person decides   |
| Weak signal, `tooold` scenario                         | `npm run test:weak-signal -- tooold`               | nightly                                                               | no                 |
| Weak signal, other scenarios                           | `npm run test:weak-signal`                         | via the suite's slice 26.1                                            | no                 |
| Post-deploy smoke test                                 | `scripts/deploy/smoke.sh`                          | yes, after the deploy                                                 | n/a (already live) |

## Backend tests on MariaDB

Day-to-day tests use in-memory SQLite. Production runs MariaDB, which behaves differently with dates, `COUNT`/`SUM` types, `GROUP BY` and text encoding. `npm run test:mysql` (`scripts/test-mysql.js`) runs every backend test file, subfolders included (`analytics/`), each on its own fresh database, several in parallel.

- **CI (`mysql` job):** MariaDB 11.4 with production's `sql_mode` in Docker, data on a RAM disk and no flush per commit (durability only; SQL behaviour is the same). About 1-2 minutes. When a file fails, its full log is kept as the `mysql-test-logs` artifact for 7 days. The repo is public, so artifacts are too: they only ever hold throw-away test data.
- **Locally:** the docker command is at the top of `scripts/test-mysql.js` (add the RAM-disk flags noted there for the CI speed). Then `TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=33061 TEST_DB_PASSWORD=rehearsal TZ=UTC npm run test:mysql [file-pattern ...]`. Set `TEST_DB_NAME=<own name>` when another session might use the same container.
- Tests must stay dialect-neutral: no `PRAGMA` (use `setForeignKeys`), no dates past 2038, compare DECIMALs with `Number()`.

## Production-stack e2e in CI

`scripts/prod-e2e.js` runs what the deploy ships, the way production runs it, in Docker: MariaDB 11.4, the compiled server (`NODE_ENV=production`), the built client behind nginx with gzip, the real CSP. Playwright drives a phone-sized Chromium (412×915, farm time zone) through five network profiles; data is checked in MariaDB. Each CI job builds the app fresh (`vite build`, like the deploy) and tests that build. Each run uses its own Docker project (`E2E_PROJECT`).

- **`e2e` job, every push:** smoke (~1 min, blocking), data truth (~3 min) and first save (~3 min). The last two use real timers and only warn until they have passed 10 times in a row; then their `continue-on-error` is removed (plan S2a).
- **`e2e-update` job:** a phone on the version farms run now, with unsent work, gets this version, and nothing may be lost. The earlier version is the previous main tip on main (deploys run in push order), `origin/main` on a branch, the PR base for a fork PR, or the `update_from` input. It runs only when the change touches the app (`client/dist`): on main, since the live version; on a branch or PR, the branch's own commits since it split from main (main moving on alone would only test a downgrade). Otherwise it skips with a notice; with identical apps the test would report "the new version is served" as failed. About 8 min, plus up to 15 min when a milk session is about to start (the harness waits it out). Blocking since 2027-01-01 (3 green runs, plan S2b).
- **Nightly:** every group of `scripts/prod-e2e-parallel.js` (`--list` prints them) on its own machine, plus the weak-signal `tooold` scenario, which only the standalone script has. Two of the groups (`cheapCore`: smoke + data truth, `cheapMilk`: slice 29) run with `E2E_PHONE=cheap`: mobile mode, touch (`navigator.maxTouchPoints` is checked), screen density 2.625 and a **4x slower CPU** (Chrome DevTools throttling), as on a cheap Android phone. They are nightly only (`--list`), not in a local `test:prod-e2e:parallel` run, where they would share the PC's CPU with the other groups. A red cheap-phone run is a finding to look at (a timer too tight for real phones), not automatically a bug. `e2e/cheapPhone.js` holds the setting; `e2e/browser.js` and `scripts/weak-signal-check.cjs` both use it. 2027-01-01 locally: smoke 24/24 in 96 s (57 s without), data truth + slice 29 59/59 in 3.6 min. To repeat a red flapping run locally, use the seed printed in its log: `--seed <n>`.
- On failure, the screenshots (`plans/phase-26-reports/screens/`) are kept as an artifact for 7 days; the server log is in the job log. All data is the harness's throw-away seed.

## Push delivery e2e in CI

`scripts/push-e2e.js` builds the compiled server into a Linux image, starts MariaDB 11.4, the app and a fake push service, then runs the real alert cron (`dist/cron/breedingAlerts.js`) on a fake clock and checks what the "push service" received: timing, retries, dead devices, headers, decrypted wording, midnight, who gets what. No real timers, so it blocks from the first run.

- **`push-e2e` job (`checks.yml`):** runs only when the change touches phone alert code: `server/cron/`, `server/services/breedingAlert*`, `server/services/breedingDueService*`, `server/helpers/push*`, `server/helpers/farmTime*`, `server/helpers/lifePhase*`, `server/helpers/breedingSchemas*`, `server/services/writes/jsonColumns*`, `server/config/env*`, `knexfile.js`, `server/routes/push*`, `server/routes/breedingAlerts*`, `server/migrations/`, `docker/push-e2e/`, `scripts/push-e2e.js`, or the root `package.json` / `package-lock.json` (a web-push upgrade). Compared like the update test: on main since the live version, on a branch its own commits since it split from main. Runs anyway when started by hand or when there is nothing to compare with (a branch's first push, a force push). Otherwise it skips with a notice, which counts as passed for the deploy. Code it uses that is not on the list (for example a new helper) needs adding to the pattern in the job.
- **Nightly (`e2e-nightly.yml`):** runs every night regardless, so a change on GitHub's machines (Node, Docker, MariaDB image) is noticed without a code change.

## Security audit and dead code

- **`scripts/audit-check.js`:** `npm audit --omit=dev` for the root (server) and `client/` (bundled into the app on every device). Fails on any high or critical advisory not listed in `.audit-allowlist.json`, and on an allowlist entry that has expired or misses a field. Entry: `{ "id": "GHSA-…", "package": "…", "reason": "…", "expires": "YYYY-MM-DD" }`; `id` is the GHSA id from the advisory URL. A listed advisory that no longer appears is reported as a note: remove the entry. **Blocking** since the safe package update of 2026-12-31 (41 advisories down to 6; the 6 left come only through `exceljs`, which the server uses to write reports, never to read uploaded files, and are allowlisted until 2027-03-31).
- **Urgent fix past a brand-new advisory with no fix yet:** add an allowlist entry with a 14-day expiry and a reason, in the same commit. When it expires the check fails again, so it can't be forgotten.
- **Dev tools:** `npm audit --audit-level=high` over everything, warning only: they never reach production.
- **knip (v6, blocking):** checks the server's TypeScript (knip 5 did not follow `require()` in `.ts` files and saw nothing), scripts, migrations, seeds and server tests as entries, and the client. An export used only in a way knip cannot trace gets `@public` in its doc comment with the reason (see `DISMISSABLE_ALERTS` in `client/src/config/breedingEventTypes.ts`). Unused code it finds is removed, or kept with such a reason.

## After the deploy: smoke test

`deploy.yml` writes `build-info.json` (`{ "commit": "<sha>" }`) into the tarball; `GET /api/health` reads it at startup. After the restart the smoke step retries for up to 60 s until all of these hold:

1. `/api/health` answers `db: true` and `commit` equals the deployed commit (so the **new** process runs, not an old one Passenger kept alive).
2. `/` is the app page (`<div id="app"`), and its first `/assets/*.js` file is served.
3. `/sw.js` and `/sw-custom.js` are served.
4. `/version.json` equals the `client/dist/version.json` that same job built (the app version devices update to; the deploy builds the client fresh, so the committed copy may differ).

The smoke test is `scripts/deploy/smoke.sh <site> <commit> [version.json]` (also run after a rollback). What happens when it fails: see the next section.

## The deploy on the server

`deploy.yml` uploads the tarball and `scripts/deploy/*.sh` to the server (`~/deploy-scripts/`) and runs `remote-deploy.sh <commit>`:

1. Counts the migrations the live database has not run yet (installed knex, the **new** migration files). Prints `PENDING_MIGRATIONS=<n>`.
2. When that is more than 0: dumps the database to `~/backups/pre-deploy-<commit>.sql.gz` (`mariadb-dump --single-transaction`, checked with `gunzip -t` and the "Dump completed" line; newest 5 kept). **If the dump fails, the deploy stops before anything is changed.**
3. **Rehearsal** (only when migrations are pending): loads that dump into the empty practice database `myherder_rehearsal` and runs the new migrations on it. **If they fail there, the deploy stops before anything live is touched**, and the log shows the migration error. Then it undoes and redoes them (`migrate:rollback` + `latest`): a failure there is only a **WARNING** (some migrations rightly refuse to undo on real data), meaning a code rollback after this deploy needs care. The practice database is emptied before and after, so no copy of farm data stays in it. About 3 s on 2027-01-01 data.
4. Saves the live files (same list as the tarball) to `~/releases/<live commit>.tar.gz`; newest 3 kept, plus whatever `~/releases/CURRENT` and `PREVIOUS` name.
5. Stops the app, clears the folder (keeps `.env`, `.htaccess`, `tmp/`, the `node_modules` symlink), unpacks, `npm ci --omit=dev`, migrates, restarts Passenger, writes `PREVIOUS`/`CURRENT`.

Server facts the scripts rely on: the database login lives in the Node.js Selector app settings, which only `node` sees (its wrapper injects them), so the dump gets it from a node-written owner-only file deleted right after, never from the command line. The server's CageFS has no `/dev/fd`: no `< <(...)` in these scripts. **A `DB_NAME=...` before a command does not reach node here**: the wrapper puts the live name back. So the rehearsal sets the practice database's name inside its JS, and refuses to run when it equals the live `DB_NAME`. `myherder_rehearsal` was created once in cPanel (app DB user has all rights on it); if it is ever deleted, every deploy with a migration stops at the rehearsal until it is created again. A new migration that `require`s a package not yet in the live `node_modules` cannot be rehearsed: the rehearsal then fails, and a person decides whether to deploy without it (temporarily skip the step). 2027-01-01: database 75 MB (36 tables), a dump 3 MB gzipped in under a second, a saved release 1.4 MB; quota 25 GB, about 1 GB used.

## Something broke after a deploy

- **Smoke test failed, no migration ran:** the deploy job rolls the code back by itself (`rollback.sh`, to `PREVIOUS`), runs the smoke test against that release, and still turns red. Find out why before deploying again.
- **Smoke test failed after a migration ran:** no automatic rollback (old code on the new schema may write wrong data). The job fails and names the dump. Check the site at once. Then either fix forward with a new deploy, or, only when the migration is backward-compatible (it only added things the old code ignores), run **Actions → Rollback → Run workflow** (empty = previous release, or a full commit from `ls ~/releases`).
- **The deploy step itself failed** (red at "Run remote deploy", no smoke test): if it failed at the backup, the rehearsal or before, nothing changed (a rehearsal failure means the migration breaks on real data: fix the migration, not the server). If it failed later (install, migration), the site may be half-deployed: run the Rollback workflow **with the commit the log names after "Live now:"** (saved in step 7 of the log). Leave it empty only after a successful deploy: `PREVIOUS` is written at the end, so after a half-way failure it still names the release before that one.
- **Rollback (`rollback.yml`)** puts saved code back and runs the smoke test; it **never touches the database**, and it shares the deploy lock, so it never runs during a deploy. It saves the live release first, so a rollback can itself be undone by rolling back to that commit.
- **Restoring the database** is always a person's decision, done by hand: it loses everything farmers saved since the dump (milkings, treatments). Over SSH: stop the app, `zcat ~/backups/pre-deploy-<commit>.sql.gz | mariadb <db>` with a login file as in `scripts/deploy/common.sh`, then roll the code back to the matching release and restart.
