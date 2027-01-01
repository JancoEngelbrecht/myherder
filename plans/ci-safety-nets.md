# Phase 37: CI Safety Nets: Production Engine Tests, Real Deploy Checks, Rollback

> Status: **S1 DEPLOYED 2026-12-30 (main 09599f4a)**; S2-S4 DEPLOYED 2026-12-31 (main d5c94cf4, 9caca2f3, 87aabf11); safe package updates DEPLOYED 2027-01-01 (main 6499bd5c, audit blocking); S5 DEPLOYED 2027-01-01 (main f7b38fe0); S6 DEPLOYED 2027-01-01 (main 648f8ebc); S7 DEPLOYED 2027-01-01 (main 9fbd6e0a); S8 DEPLOYED 2027-01-01 (main 1eb3004b). **COMPLETE.** Still open: data truth + first save go blocking at 10/10 green runs (4/10 on 2027-01-01). Parent: `PLAN.md` Phase 37.
>
> **Start condition:** branch `phase-35-app-versions` changes `deploy.yml` (adds `fetch-depth: 0` to the deploy job's checkout) and `scripts/weak-signal-check.cjs` (+159 lines: `tooold` scenario, `MIN_APP_VERSION`, `COWS_NEEDED = 16`). Build Phase 37 from `main` **after** Phase 35 is merged, and keep both of those changes.

## Why

Production is protected by lint, type checks, about 2,400 SQLite-based tests, a boot test and a login-route smoke test. Six gaps remain:

| #   | Gap                                                                                         | Slice that closes it |
| --- | ------------------------------------------------------------------------------------------- | -------------------- |
| G1  | Tests never run on MariaDB (prod engine) in CI; branches get no CI at all before `main`     | S1                   |
| G2  | The production-stack e2e (Docker + Playwright) and push e2e only run when someone remembers | S2, S3               |
| G3  | `npm audit` and knip never block (`\|\| true`)                                              | S4                   |
| G4  | Smoke test only proves the server answers, not that the DB, app files or new code work      | S5                   |
| G5  | No backup right before migrations, no rollback, migrations first meet real data live        | S6, S7               |
| G6  | The e2e phone has a small screen and slow links, but no touch mode or slow CPU              | S8                   |

A full staging site (a second cPanel app + DB) is **out of scope**. S7 rehearses migrations on a copy of the real database instead, which covers the riskiest part of staging at no hosting cost. See the open questions.

## Facts the plan relies on (checked 2026-12-30)

- The repo is **public**: standard GitHub runners are free, with no minute limit and 4 vCPU. **CI logs and artifacts are public**, so nothing uploaded may contain real farm data or secrets (test data is throw-away and fine).
- `.github/workflows/deploy.yml` is identical on `main` and this checkout. Jobs: `quality-gates` → `deploy`. Recent runs take 4-5 min.
- `scripts/test-mysql.js` needs `TEST_DB_HOST/PORT/PASSWORD`, makes one DB per worker (`TEST_CONCURRENCY`, default 5) and writes failing logs to `TEST_LOG_DIR`. `knexfile.js` `test` env switches to mysql2 when `TEST_DB_HOST` is set. **It only reads the top level of `server/tests/`**, so the 5 files in `server/tests/analytics/` never run on MySQL (48 top-level + 5 = 53 test files).
- Neither workflow has a `concurrency` setting: two quick pushes to main start two deploys that race on the server.
- commitlint uses `@commitlint/config-conventional`. Allowed types: build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test (**no `ops`**).
- `knip.json` is stale: entry `server/app.js` doesn't exist (the server is `server/app.ts` + `server/index.ts`), and `project: server/**/*.js` misses every `.ts` file. Knip checks almost nothing on the server today.
- There is no shared rate limiter; each route file defines its own (`routes/auth/session.ts`, `routes/sync.ts`, `routes/push.ts`). `app.set('trust proxy', 1)` is already there.
- `GET /api/sync/health` is public (`{ ok, timestamp }`), but it is the **phones' weak-signal probe** (two 4 s probes bring a phone back online). A DB check there would make a slow database look like bad signal on every phone, so the deploy check gets its own route.
- Phase 35 writes `client/dist/version.json` (the app version = the last commit that changed the client, **not** the deployed commit). A server-commit file is still needed.
- Some migrations deliberately refuse to roll back on real data (046 throws when `late_morning` milkings exist; 053's `down` is empty).
- The documented MariaDB: `mariadb:11.4 --sql-mode="NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION"`, TZ=UTC. GitHub `services:` containers **cannot take command args**, so S1 starts it with `docker run`.
- `scripts/weak-signal-check.cjs` builds nothing itself (needs `client/dist`), needs Playwright Chromium, supports MariaDB via the same `TEST_DB_*` vars and keeps screenshots in `WEAK_SIGNAL_SHOT_DIR`.
- `scripts/push-e2e.js` uses `docker compose` (`docker/push-e2e/`) and cleans up after itself. GitHub's Ubuntu runners include Docker + compose.
- The only status route, `/api/system`, is super-admin only. There is **no public health endpoint**.
- The remote deploy deletes the old files **before** unpacking the new ones and runs `knex migrate:latest` straight on the live DB.

- (2026-12-31) `npm run test:prod-e2e` (Phase 26.T, `scripts/prod-e2e.js` + `e2e/`, `docker/prod-e2e/`) runs the production stack in Docker with Playwright at phone size and five network profiles. `--smoke`, `--data-truth`, `--slice <id>`, `--profile <name>`, `--update-from <ref>`, `--dist <folder>`; without `--dist` it builds the client itself. `E2E_PROJECT` keeps parallel runs apart. `scripts/prod-e2e-parallel.js` splits the whole suite into 7 groups.

## Agent Protocol

1. **Claim:** set the slice's board row to `IN PROGRESS (<agent/session>)` before touching files.
2. Work only in the slice's **Owns** paths. `git add` only those paths: the working tree often holds other sessions' uncommitted work.
3. Tick the slice's boxes as you go, then run its **Verify** steps.
4. Commit with the given message (conventional types only: `ci`, `feat`, `test`, `chore`, `docs`…; `ops` is refused by commitlint), then mark the row `DONE <sha>` and add a Progress Log line.
5. Anything pushed to `main` **deploys to production**: ask the user right before every push (no deploy during milking, see memory), and push from a worktree if the main checkout is dirty.

**Never touch:** files owned by other in-flight plans (Phase 36 offline-ready panel; Phase 35 code other than the `deploy.yml` and `weak-signal-check.cjs` lines this plan builds on after the merge), `client/src/**`, migrations.

## Progress Board

| Slice | What                                                 | Depends on      | Can run alongside | Status                       |
| ----- | ---------------------------------------------------- | --------------- | ----------------- | ---------------------------- |
| S1    | Shared checks workflow + MariaDB tests, branches too | Phase 35 merged | S5, S8            | DONE: deployed main 09599f4a |
| S2    | Prod-stack e2e: every push, update test, nightly     | S1              | S5                | DONE (main d5c94cf4)         |
| S3    | Push e2e in CI (when push code changes + nightly)    | S1              | S5, S8            | BUILT, CI green (not merged) |
| S4    | Blocking audit (prod deps, allowlist) + knip         | S1              | S5, S8            | BUILT, CI green (not merged) |
| S5    | Public `/api/health` + deeper smoke test             | none            | S1-S4, S8         | DONE (main f7b38fe0)         |
| S6    | Deploy script file, pre-migration backup, rollback   | S5              | S8                | DONE (main 648f8ebc)         |
| S7    | Migration rehearsal on a copy of prod DB             | S6              | S8                | DONE (main 9fbd6e0a)         |
| S8    | Cheap-phone mode nightly + real-device checklist     | S2 (S2c)        | S3-S7             | DONE (main 1eb3004b)         |

S1-S4 all edit `.github/workflows/checks.yml`, so they run **one after another**.

---

## S1: Shared checks workflow + MariaDB tests on every branch

**Owns:** `.github/workflows/checks.yml` (new), `.github/workflows/deploy.yml` (the `quality-gates` job + a `concurrency` block on the deploy job), `scripts/test-mysql.js` (include subfolders), `docs/reference/testing-ci.md` (new), `CLAUDE.md` (the commands block line + one row in "Read before you touch": CI, deploy, rollback → `docs/reference/testing-ci.md`).

Design: move today's `quality-gates` steps into a reusable workflow `checks.yml` that runs in three ways:

- `on: workflow_call`, so `deploy.yml` uses it
- `on: push` with `branches-ignore: [main]`, so every branch push gets CI without running twice on main
- `on: pull_request` from forks only (`if: github.event.pull_request.head.repo.fork`), so a branch with an open PR doesn't run twice

Inside `checks.yml`:

- [ ] `scripts/test-mysql.js`: collect test files from `server/tests/` **and its subfolders** (skip `helpers/` and `jest.setup.ts`; keep the `\.test\.(ts|js)$` filter). Pass the path relative to `server/tests` to jest. Name the log file with `/` replaced by `_`. Afterwards the summary says `53/53` (or the count at build time).

- [ ] Job `static-and-unit`: today's steps unchanged (lint, both typechecks, `npm test`, client tests, build server, boot test, audit, knip).
- [ ] Job `mysql` (runs alongside, its own runner):
  - [ ] `npm ci` (server only, no client).
  - [ ] `docker run -d --name mh-mysql -e MARIADB_ROOT_PASSWORD=ci -p 33061:3306 mariadb:11.4 --sql-mode="NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION"`.
  - [ ] Wait until ready: `until docker exec mh-mysql healthcheck.sh --connect; do sleep 2; done`, capped at 60 s (`timeout 60 bash -c ...`).
  - [ ] Run `npm run test:mysql` with env `TEST_DB_HOST=127.0.0.1`, `TEST_DB_PORT=33061`, `TEST_DB_PASSWORD=ci`, `TZ=UTC`, `TEST_CONCURRENCY=4`, `TEST_LOG_DIR=${{ runner.temp }}/mysql-logs`, with `timeout-minutes: 10`.
  - [ ] Before running, `mkdir -p` the log dir. The script writes to it but doesn't create it.
  - [ ] `actions/upload-artifact@v4` with the log dir, `if: failure()`, retention 7 days.
- [ ] `deploy.yml`: replace the `quality-gates` job with `checks: uses: ./.github/workflows/checks.yml`. Set `deploy: needs: checks`, so the deploy waits for **both** jobs.
- [ ] `concurrency: { group: checks-${{ github.ref }}, cancel-in-progress: ${{ github.ref != 'refs/heads/main' }} }` in `checks.yml` (never cancel a main run).
- [ ] **Deploy lock:** at the **workflow level** of `deploy.yml`, set `concurrency: { group: production-deploy, cancel-in-progress: false }`. A second push to main waits until the first whole run (checks + deploy) is finished, so deploys go live in push order. (Built first on the deploy job only; /code-review found that a later push's checks could then finish first and the older deploy go live last.) This was already a gap before this plan; longer pipelines make it more likely.
- [ ] Keep Phase 35's `fetch-depth: 0` on the deploy job's checkout.
- [ ] Docs: `docs/reference/testing-ci.md` lists each safety net, when it runs, and whether it blocks the deploy (the table from the explanation, kept up to date by every slice).

**Verify:**

1. `npm run test:mysql` passes locally first (if not, fixing that is a separate task; don't turn on a red gate).
2. Push the branch (no deploy, since it's not main). The `checks` run shows both jobs green, and the mysql job reports every test file passed on MySQL, including `analytics/…` (69 on main 8c1b3dc9).
3. Confirm the deploy lock: a second push to main while a run is busy shows as waiting for `production-deploy` in Actions.
4. Deliberately break one MySQL-only thing on a throw-away branch (e.g. a test comparing a DECIMAL with `===`). The mysql job goes red and the log artifact is downloadable. Delete the branch afterwards.

**Commit:** `ci: shared checks workflow; backend tests also run on MariaDB, on every branch; one deploy at a time`

---

## S2: Production-stack e2e in CI (`test:prod-e2e`)

Re-planned 2026-12-31 around `npm run test:prod-e2e` (Phase 26.T). That harness runs the deploy tarball's contents in Docker the way production runs them: MariaDB 11.4, the compiled server with `NODE_ENV=production`, the built client behind nginx with gzip, and the real CSP. Playwright drives a phone-sized browser (412×915, farm time zone) through five network profiles (good, offline, hanging, slow, flapping), and every data check is read from MariaDB. Its slice 26.1 runs the weak-signal scenarios (`main offline reload syncnow late flapping`) on that stack, so a separate CI job for `test:weak-signal` would mostly repeat it. The exception is Phase 35's `tooold` scenario, which only the standalone script has; it goes in the nightly run.

Measured locally 2026-12-31 (main 09599f4a, committed `client/dist`, own `E2E_PROJECT`):

| Run                      | Checks | Time                                                   | Note                                                                  |
| ------------------------ | ------ | ------------------------------------------------------ | --------------------------------------------------------------------- |
| `--smoke`                | 24/24  | 59 s                                                   | main screens + one milking found in MariaDB, good connection          |
| `--data-truth`           | 23/23  | 189 s                                                  | milkings under flapping/offline, read from MariaDB                    |
| `--update-from 341bb641` | 39/40  | 465 s                                                  | 1 fail **expected**: old and new app identical (S1 changed no client) |
| whole suite, `:parallel` | 436    | ~20 min on 7 groups (60-90 min serial; Phase 31 notes) |

So S2 has three parts, from cheap to expensive.

**Owns:** `.github/workflows/checks.yml` (jobs `e2e`, `e2e-update`, `workflow_dispatch` input), `.github/workflows/e2e-nightly.yml` (new), `scripts/prod-e2e-parallel.js` (export the groups, `--list`), `scripts/prod-e2e.js` (only if a CI-only tweak is needed), `docs/reference/testing-ci.md`.

### S2a: smoke + data truth on every push (`e2e` job)

- [ ] Job `e2e` in `checks.yml`, alongside the others, so deploys wait for it too. Checkout with `fetch-depth: 0` (the Phase 35 app version is read from git history). Then `npm ci`, `cd client && npm ci`, and `npx playwright install --with-deps chromium`, caching `~/.cache/ms-playwright` keyed on the Playwright version from `package-lock.json`.
- [ ] **Test what ships:** build the client once in the job (`npm --prefix client run build`, `vite build` like the deploy job), so the tests use a fresh build of this commit, not the committed `client/dist`. Every step then uses that one build (`--dist client/dist`).
- [ ] Step 1: `node scripts/prod-e2e.js --smoke`. **Blocking.**
- [ ] Step 2: `node scripts/prod-e2e.js --data-truth`. It uses real timers (flapping/offline), so it is `continue-on-error: true` until 10 green runs in a row, then blocking (separate one-line commit).
- [ ] Step 3: `npm run test:first-save` (on main since 2026-12-31: a device that never saved the app ends up working offline on a dropping connection; ~3 min, no Docker). Real timers: `continue-on-error: true` like step 2, with the same 10-green rule.
- [ ] Each step gets its own `E2E_PROJECT` (`mh-ci-smoke`, `mh-ci-dt`) and `timeout-minutes` (10, 15, 8). The harness first waits for a new milk session when one is about to start (`avoidBoundary`: up to 2 min before smoke, 8 min before data truth), which the timeouts include.
- [ ] On failure, upload `plans/phase-26-reports/screens/` as an artifact (7 days). The server log is already printed to the job log when a run aborts. Public repo: the seed data and passwords are throw-away (`e2e/seed.js`), so that's fine.
- [ ] Cost: about 5-6 min of wall time including setup, alongside the 2-min checks. Deploys go from about 3½ to about 7 min.

### S2b: the update test when the app changed (`e2e-update` job)

This automates the standing rule "prove unsent offline recordings survive the update" before every deploy that changes the app.

- [ ] Job `e2e-update` in `checks.yml`. It needs the version that farms run now:
  - on main, `github.event.before` (the previous main tip; with the S1 deploy lock that is the live version, unless its deploy failed)
  - on a branch, `origin/main`
  - after S5, prefer the `commit` from `https://myherder.co.za/api/health`, the truth about what's live
- [ ] Run only when the **app build differs** from that version: `git diff --quiet <base> HEAD -- client/dist` (the committed build, which the pre-commit hook rebuilds whenever `client/src` changes). With no difference, skip with a notice: the update test has nothing to update, and it reports "the new version is served" as failed (seen in the local trial).
- [ ] Skip with a warning (don't fail) when the base is all zeros or `git cat-file -e` can't find it.
- [ ] Run `node scripts/prod-e2e.js --update-from <base> --dist client/dist` (fresh build, as S2a) with `E2E_PROJECT=mh-ci-update` and `timeout-minutes: 35`: the test may first wait up to 15 min for a new milk session (`avoidBoundary(15 min)` in `e2e/update.js`), then runs about 8. Upload screens on failure.
- [ ] `checks.yml` gets `workflow_dispatch` with an optional input `update_from` (a commit). When given, it is the base and the client check is skipped. This lets anyone run the update test from any version, and it is how S2b is verified on a branch whose app equals main's.
- [ ] **Blocking**, after 3 green runs (`continue-on-error: true` until then; dispatch runs count). If a farm's unsent milkings could be lost by an update, that update must not deploy.
- [ ] Cost: about 8 min (up to about 23 near a milk-session boundary), only when the app changed. A server-only push isn't slowed down.

### S2c: the whole suite every night (`e2e-nightly.yml`)

- [ ] `on: schedule` at 00:30 UTC (02:30 SAST; it never deploys, so milking times don't matter), plus `workflow_dispatch` to run it on demand.
- [ ] `scripts/prod-e2e-parallel.js`: export `GROUPS` and add `--list`, which prints the group names as JSON. Running the file itself stays the same.
- [ ] Job `groups` prints the list; job `suite` is a **matrix** over it. Each group runs `node scripts/prod-e2e.js <its args>` with `E2E_PROJECT=mh-nightly-<group>` and its `env` (e.g. `SLICE31_ONLY`) on **its own runner**, so the 7 groups overlap without sharing a CPU (sharing would make the timers flaky). `fail-fast: false`, `timeout-minutes: 90` per group (the slice 31 and baseline groups wait out slow links and session boundaries).
- [ ] Extra matrix entry `weak-signal`: `npm --prefix client run build`, then `npm run test:weak-signal -- tooold` (the scenario the stack slices lack). Only this scenario: the others already run in slice 26.1.
- [ ] The flapping profile's seed is printed in each log, so a red run can be repeated locally with `--seed`.
- [ ] Failures: GitHub emails the repo owner when a scheduled run fails. Screens are uploaded per group (7 days).
- [ ] Nightly runs don't block anything. They exist to catch slow-link and big-farm problems that are too slow for every push.

**Verify:**

1. Branch push: `e2e` green (smoke 24/24, data truth 23/23 in the log).
2. Dispatch `checks.yml` on the branch with `update_from` set to an older main commit whose `client/dist` differs (e.g. 09599f4a before the precache-save fix): `e2e-update` runs and is green (40/40). A normal branch push skips it with the notice (its app equals main's).
3. `workflow_dispatch` of `e2e-nightly.yml` on the branch: every group green, or failures written in the Progress Log with their seed. Note each group's time.
4. Break one thing on purpose on a throw-away branch (only with the user's OK, public repo), e.g. `PROD_E2E_BREAK=delete-milking` in the data-truth step's env: the job goes red and screens are uploaded.

**Commit:** `ci: production-stack e2e on every push, update test when the app changes, whole suite nightly`

---

## S3: Push e2e in CI

**Owns:** `.github/workflows/checks.yml` (new job + `schedule`), `.github/workflows/push-e2e.yml` (only if `schedule` is better split out), `docs/reference/testing-ci.md`.

- [ ] Job `push-e2e` runs when push/alert code changed, or on a weekly schedule (Mon 02:00 UTC). A scheduled run never deploys, so its time doesn't matter.
- [ ] Changed-files check: a first step runs `git diff --name-only <base>...HEAD` (fetch-depth 0). The base is `github.event.before` on push or the PR base. **Run the job anyway** (no diff) when the event is `schedule`, when the base is `0000000000000000000000000000000000000000` (a branch's first push), or when `git cat-file -e <base>` fails (force push, old commit gone). Set an output when anything matches `server/cron/`, `server/services/push`, `server/routes/push`, `server/routes/breedingAlerts`, `server/helpers/breedingAlert`, `docker/push-e2e/` or `scripts/push-e2e.js`. Use plain git, no third-party paths-filter action.
- [ ] When the output is false, the job **skips** (it counts as success for `needs`). When true, it runs `npm run build:server` then `npm run test:push-e2e`, with `timeout-minutes: 15`.
- [ ] Blocking from day one when it runs: it needs no real timers, since it uses a fake clock.

**Verify:** a branch touching a cron file runs it green. A second push to it that touches only `client/` skips it. A brand-new branch runs it (zero base). Measure the run time and write it in the Progress Log.

**Commit:** `ci: push delivery e2e runs when alert/push code changes and weekly`

---

## S4: Audit and knip block the deploy

**Owns:** `.github/workflows/checks.yml`, `knip.json`, `scripts/audit-check.js` (new), `.audit-allowlist.json` (new), `docs/reference/testing-ci.md`.

- [ ] Knip config first: today it checks almost nothing on the server (stale `server/app.js` entry, `*.js`-only glob). Update `knip.json`:
  - root workspace `entry`: `app.js`, `server/index.ts`, `server/app.ts`, `server/cron/*.{js,ts}`, `scripts/*.{js,cjs}`, `knexfile.js`, `server/migrations/*.js`
  - `project`: `server/**/*.{js,ts}`, `!server/tests/**`
  - client `project`: `src/**/*.{js,ts,vue}`
- [ ] Run `npx knip` on main with the new config. **Show the user the findings.** Removing dead code is not this slice; the user decides what goes, in a separate commit or plan. Drop `|| true` only once it is clean (or the remaining items are listed in `ignore` with a reason).
- [ ] Audit: `scripts/audit-check.js` runs `npm audit --omit=dev --json` for the root and for `client/` (the client's prod deps ship to phones). It fails on `high`/`critical` unless the advisory is listed in `.audit-allowlist.json` as `{ id, package, reason, expires: "YYYY-MM-DD" }`. `id` is the **GHSA id** taken from `via[].url` in `npm audit --json` (`https://github.com/advisories/GHSA-…`), not npm's numeric `source`, which is not stable. An **expired** allowlist entry fails too, so exceptions can't be forgotten. No new dependency.
- [ ] Dev-deps audit stays a warning (`npm audit --audit-level=high || true`). Those never reach the server.
- [ ] Escape hatch documented in `testing-ci.md`: to ship an urgent fix past a brand-new advisory with no fix yet, add an allowlist entry with a 14-day expiry in the same commit.

**Verify:** `npx knip` with the new config reports server `.ts` files (proof it now looks at them). `node scripts/audit-check.js` exits 0 on main today (or lists what needs an allowlist decision from the user). Expire an allowlist entry by hand, and the script exits 1 with a clear message.

**Commit:** `ci: knip covers the TypeScript server; prod-dependency audit and dead-code check block the deploy`

---

## S5: Public `/api/health` + deeper smoke test

**Owns:** `server/routes/health.ts` (new), one `app.use` line in `server/app.ts`, `server/tests/health.test.ts` (new), `docs/reference/api.md` (one entry, marked public), the `deploy.yml` deploy job (tarball step + smoke step), `docs/reference/testing-ci.md`.

- [ ] Why not reuse `GET /api/sync/health`: it is the phones' weak-signal probe. A DB query there would make a slow database look like bad signal on every phone. Leave it untouched.
- [ ] `GET /api/health`, public. There is no shared limiter, so define one in `routes/health.ts` with `express-rate-limit`, copying `syncPushLimiter` in `routes/sync.ts` (e.g. 60 per minute per IP). It runs `SELECT 1` (with a 3 s timeout) and reads `build-info.json`. Returns `{ ok: true, db: true, commit: "<sha>" }`, or HTTP 503 `{ ok: false, db: false }`. Nothing else: no versions, counts or paths (the repo is public anyway, but keep the surface tiny).
- [ ] The tarball step writes `build-info.json` (`{ "commit": "$GITHUB_SHA" }`) at the repo root and adds it to the tar list. The route reads it once at startup from `path.join(__dirname, '../../build-info.json')`, which is the repo root from both `server/routes` (dev) and `dist/routes` (prod). If it is missing, `commit` is `"unknown"`. This is the **server** commit. It is separate from Phase 35's `client/dist/version.json` (the app version, which only changes when the client changes); don't merge the two.
- [ ] Smoke test (replaces the login POST), with retries over up to 60 s:
  1. `GET /api/health` → 200, `db: true`, and `commit == GITHUB_SHA`. This proves the **new** code is what's running, not an old process Passenger kept alive.
  2. `GET /` → 200 and HTML containing `<div id="app"`. Pull the first `/assets/*.js` path out of it and `GET` it → 200. This proves the built app shipped and is served.
  3. `GET /sw.js` and `GET /sw-custom.js` (both in `client/dist`) → 200.
  4. `GET /version.json` (Phase 35) equals the `client/dist/version.json` this job built. This proves phones will be offered the new app version. A broken service worker means phones never update.
- [ ] Unit test: health returns 200 + commit, and 503 when the DB query throws (mock `db.raw`).

**Verify:** `npm test -- --testPathPatterns=health`. Locally, `node -e` fetches `/api/health` on a dev server. After the first deploy, the smoke log shows the commit match.

**Commit:** `feat(ops): public health check; smoke test proves the new build and DB are live`

---

## S6: Deploy script as a file, backup before migrating, rollback

**Owns:** `scripts/deploy/remote-deploy.sh` (new), `scripts/deploy/rollback.sh` (new), `.github/workflows/deploy.yml` (deploy job), `.github/workflows/rollback.yml` (new), `docs/reference/testing-ci.md`, the memory file `cpanel-deployment.md` (troubleshooting section).

**Server checks first (Claude over SSH, read-only):** is `mysqldump` on PATH, free disk vs DB size (`du -sh`, `SELECT SUM(data_length+index_length)`), does `~/releases` exist. Write the numbers in the Progress Log. **Stop and ask the user** if 5 dumps + 3 releases would use more than about 20% of the free quota.

- [ ] Move the heredoc from `deploy.yml` into `scripts/deploy/remote-deploy.sh`, behaviour unchanged. CI scp's it next to the tarball and runs `bash ~/remote-deploy.sh "$GITHUB_SHA"`. The heredoc is gone, and the script can be read and `shellcheck`ed (add a `shellcheck` step to `checks.yml`).
- [ ] New steps in the script, in order:
  1. **Save current release:** before the clean-slate step, `tar czf ~/releases/<current-commit>.tar.gz` of the same allowlist the tarball uses, with `<current-commit>` from the old `build-info.json` (`unknown-<date>` the first time). Write that name to `~/releases/PREVIOUS` and the new commit to `~/releases/CURRENT`, so the rollback default never has to guess. Keep the newest 3 tarballs.
  2. **Note pending migrations:** `node -e` with the production knexfile, `knex.migrate.list()` → `[completed, pending]`, printing `pending.length` (don't parse the CLI's text output). If there are none pending, skip step 3 and S7.
  3. **Backup:** `mysqldump --single-transaction --routines` with credentials from `.env`, passed via a temporary `--defaults-extra-file` (mode 600, deleted after), never on the command line. Gzip to `~/backups/pre-deploy-<sha>.sql.gz`, keep the newest 5. **If the dump fails, abort the deploy before anything is deleted.**
- [ ] `scripts/deploy/rollback.sh <commit>` unpacks `~/releases/<commit>.tar.gz` the same way as a deploy and touches `tmp/restart.txt`. **It never touches the database.**
- [ ] `rollback.yml` (`workflow_dispatch`, input `commit`; empty means the name in `~/releases/PREVIOUS`; uses the same `production-deploy` concurrency group, so it never runs during a deploy) scp's and runs it, then runs the S5 smoke test against that commit.
- [ ] **Automatic code rollback** when the smoke test fails **and** no migration ran in this deploy. If a migration ran, do no automatic rollback: old code on a new schema may write wrong data. The job then fails loudly and the docs say: run the rollback workflow only after checking the migration is backward-compatible, or restore the dump by hand. A DB restore loses everything farmers saved since the deploy, so it is always a user decision.
- [ ] Docs: a "Something broke after a deploy" runbook in `testing-ci.md` (rollback workflow, finding the dump, why the DB is never restored automatically).

**Verify:** run `shellcheck` on both scripts. On the server, dry-run the backup step against prod to `~/backups/test.sql.gz`, check it `gunzip -t`s and lists the tables, then delete it. Deploy once: `~/releases/` holds the previous commit. Run `rollback.yml` with the current commit (a harmless "rollback to itself") and the smoke test passes. **Ask the user before each push and each rollback run.**

**Commit:** `ci(deploy): deploy script in repo, DB dump before migrations, one-click code rollback`

---

## S7: Rehearse migrations on a copy of the real database

**Owns:** `scripts/deploy/remote-deploy.sh` (one new step), `docs/reference/testing-ci.md`.

Why: migrations are tested on empty test databases. The real risk is real data, e.g. a new `NOT NULL` column when old rows hold nulls, or a unique index over existing duplicates. The data never leaves the server.

**Server check first:** can the cPanel user create a database (`uapi Mysql create_database name=myherder_rehearsal`) and give the app's DB user rights on it? If not, **stop and ask the user** to create `<prefix>_rehearsal` once in cPanel.

- [ ] Only when S6 step 2 found pending migrations: load the S6 dump into `<prefix>_rehearsal` (drop + recreate first). Run the **new** release's migrations against it:
  - `ln -s "$DEPLOY_DIR/node_modules" ~/deploy-tmp/node_modules` first. Node looks up `require('dotenv')`/`knex` next to the file that asks, and `deploy-tmp` has none.
  - Run from `DEPLOY_DIR` (so dotenv finds the live `.env`) as `DB_NAME=<prefix>_rehearsal npx knex migrate:latest --env production --knexfile ~/deploy-tmp/knexfile.js`. dotenv never overwrites a variable that is already set, so the override holds. The knexfile's migrations folder must resolve relative to the knexfile (check at build time; pass `--migrations-directory ~/deploy-tmp/server/migrations` if not).
  - Limitation (write it in the docs): a new migration that needs a package not yet in the live `node_modules` can't be rehearsed. The step then fails, and the user decides whether to deploy without rehearsal.
- [ ] **Blocking:** if `migrate:latest` fails, **abort the deploy before the clean-slate step**: the live site keeps running the old version, untouched. Print the migration error.
- [ ] **Warning only:** then run `migrate:rollback` + `migrate:latest` again. A failure here is printed as a warning and doesn't stop the deploy. Some migrations rightly refuse to undo on real data (046 throws when late-morning milkings exist; 053's `down` is empty), and blocking on that would stop valid deploys. The warning tells the user that code rollback after this deploy needs care.
- [ ] Always drop the rehearsal DB's tables afterwards, so a copy of farm data doesn't sit around.
- [ ] Ordering note: the new release's `server/migrations` must be unpacked to a temp folder for the rehearsal **before** the live clean-slate. So the script unpacks to `~/deploy-tmp/` first, rehearses from there, then continues as before.

**Verify:** on a throw-away branch, add a migration that adds a `NOT NULL` column without a default to `animals`. Run **only** the rehearsal part over SSH against the rehearsal DB (not a real deploy): it fails, and the live DB is unchanged (`migrate:list` the same). Delete the branch.

**Commit:** `ci(deploy): migrations are rehearsed on a copy of the live DB before going live`

---

## S8: Cheap-phone conditions + real-device release checklist

Re-planned 2026-12-31. The harness already has a phone-sized screen (412×915), the farm time zone, and slow/hanging/flapping/offline networks (`e2e/profiles.js`; slow = 2 s latency, 20 kbit/s). What it lacks: **touch/mobile mode** (it runs as a desktop browser with a small window) and a **slow CPU**. A cheap Android phone is 4-6× slower than a dev PC, so limits like the 8 s write timeout and the 2-min weak hold are hit sooner there.

**Owns:** `e2e/browser.js` (`newPhone`, `phoneOptions`), the `session()` context options in `scripts/weak-signal-check.cjs` (one place), the S2c matrix in `.github/workflows/e2e-nightly.yml` (extra entries), `docs/reference/release-checklist.md` (new), `docs/reference/testing-ci.md`.

- [ ] Opt-in `E2E_PHONE=cheap` (unset = today's behaviour, so nothing existing changes):
  - context options gain `isMobile: true`, `hasTouch: true`, `deviceScaleFactor: 2.625` (a common Android density)
  - every new page gets CDP `Emulation.setCPUThrottlingRate { rate: 4 }`
  - one helper in `e2e/browser.js` returns the extra context options and applies the throttle; `newPhone` and weak-signal's `session()` both call it, so the setting is never copied
- [ ] Nightly (S2c) gains two matrix entries with `E2E_PHONE=cheap`: `--smoke --data-truth` and `--slice 29` (the milk screens: Calf/Use, totals). Nightly only, never blocking. A failure here is a finding to look at (a timeout too tight for real phones), not automatically a bug.
- [ ] `docs/reference/release-checklist.md`: a 10-minute check on a **real Android device**, for releases where S2b's update test ran (the app changed) **and** the change touches offline, sync, milk or the service worker. Steps: install from the site, log in, airplane mode, record 3 milkings, close the app, reopen, signal back, records on the server, update banner appears outside forms only. The user (or Kirslee) runs it; the plan only writes the list.
- [ ] Paid real-device clouds (BrowserStack etc.) are not planned. Revisit if a device-specific bug ever reaches a farm.

**Verify:** locally `E2E_PHONE=cheap node scripts/prod-e2e.js --smoke --dist client/dist` is green, and the log or a `navigator.maxTouchPoints > 0` check proves touch mode is on. Without `E2E_PHONE`, `--smoke` is unchanged (24/24). The nightly dispatch shows both cheap-phone entries with their times.

**Commit:** `test(e2e): cheap-phone mode (touch, 4x slower CPU) in the nightly run; real-device release checklist`

---

## Risks

- **Flaky timer tests block deploys.** S2a's data truth starts non-blocking (10 green runs, then blocking), S2b after 3 green runs, the nightly suite and S8 never block. Each e2e run in CI uses its own `E2E_PROJECT`, so runs never share containers.
- **Slower deploys:** about 3½ → 7 min on every push (S2a), and about 11 min when the app changed (S2b). Server-only pushes skip S2b.
- **The audit gate blocks an urgent fix.** The allowlist with expiry is the escape hatch (S4).
- **Disk quota on cPanel** (S6 dumps, S7 rehearsal DB). Checked first, and the user is asked before continuing.
- **The e2e harness has only run on Windows so far.** First CI runs may show Linux-only issues (paths, Docker networking, `docker compose` version). S2's Verify catches them on a branch before anything blocks main.
- **Public CI artifacts.** Only throw-away test data is uploaded. S6/S7 dumps stay on the server and are never printed to the log (the script prints sizes, not contents).
- **S6 rewrites the deploy itself.** The first deploy after S6 is done when the user is available. If the new script fails, the fix is re-running the old heredoc from git history.

## Open questions for the user

1. S2a's data-truth check (3 min, real timers) becomes **blocking** after 10 green runs, and S2b's update test after 3. OK, or keep either as a warning only?
2. Do you want a **real staging site** (`staging.myherder.co.za`, own DB, auto-deploys a `staging` branch)? It costs RAM on the shared host (see capacity notes). S7 covers migrations without it. My recommendation: not now.
3. Should the smoke test also **log in** with a dedicated smoke account (password in a GitHub secret)? That proves auth end to end, but adds a user to production. My recommendation: no; `/api/health` + asset checks are enough.

## Progress Log

- 2026-12-30: plan written (not audited).
- 2026-12-30: audited against origin/main 3e01f446 + phase-35-app-versions: PASS WITH CHANGES. Fixes applied: start after Phase 35 merge; no `ops` commit type; test-mysql includes `analytics/`; deploy concurrency lock; zero/missing base in S3; S7 runs from DEPLOY_DIR with node_modules link, rollback check is a warning; knip config for TS before gating; own limiter for /api/health and why not /api/sync/health; smoke checks /version.json; PREVIOUS pointer; GHSA ids; PRs from forks only. Out of scope, noted: the push e2e image uses Node 22, prod uses 24.
- 2026-12-30: Phase 35 merged (main 8c1b3dc9). S1 built in worktree `myherder.worktrees/phase-37`. Main now holds 69 backend test files (4 in `analytics/`), all green on MariaDB locally. A plain fresh MariaDB container took 518 s for the suite; on a RAM disk with `innodb-flush-log-at-trx-commit=0` + `innodb-doublewrite=0` it took 73 s (sql_mode unchanged), so CI uses that. **Found:** main has `npm run test:prod-e2e` (Phase 26.T: production stack in Docker, Playwright at phone size, 5 network profiles, `--smoke`, `--update-from`). Re-plan S2 and S8 on it before building them: it may replace the weak-signal job and the mobile profile.
- 2026-12-30: branch CI run 52780897428 green: `quality-gates` 3m23s, `mysql` 2m20s alongside it (69/69 on MariaDB), so deploys get no slower. Still open for S1: the deliberate-break check (verify 4) and seeing the deploy lock on the first main deploy (verify 3).
- 2026-12-30: /code-review on the branch: 1 finding (job-level lock didn't keep push order). Fixed: lock moved to the workflow level of `deploy.yml`.
- 2026-12-30: S1 merged and deployed (main 09599f4a, run 52799055411): checks 2m10s, mysql 1m50s side by side (69/69), deploy 1m26s, smoke passed. Verify 3 (lock seen with two pushes) and verify 4 (deliberate break) still open.
- 2026-12-31: S2 and S8 re-planned around `test:prod-e2e` (Phase 26.T), which supersedes the planned weak-signal CI job (its slice 26.1 runs those scenarios on the production stack; only `tooold` is standalone-only). Local timings: smoke 59 s (24/24), data truth 189 s (23/23), update-from 465 s (39/40; the one fail is expected when the client didn't change, so S2b runs only when `client/dist` differs). S8: the harness already has a phone screen and slow networks; it gains an opt-in touch + 4x slower CPU mode for the nightly run.
- 2026-12-31: audit of re-planned S2 + S8 (main c9d279e0): PASS WITH CHANGES. Fixed: timeouts include `avoidBoundary` waits (update 35 min, nightly 90); main's new `test:first-save` added to S2a; one fresh client build per job; `workflow_dispatch` `update_from` input so S2b can be verified (and run by hand). Checked fine: `sourcesOf` (git archive, needs fetch-depth 0), `buildClient` = `vite build` like the deploy, no `host.docker.internal`, `tooold` scenario exists, the context option spots S8 needs (`e2e/browser.js:113`, `weak-signal-check.cjs:351`). Minor: images come from Docker Hub (mariadb, nginx) without login; fine unless pull limits show up.
- 2026-12-31: S2 built (8cb7af19, pin ee3aeb4c). First CI run: `ubuntu-latest` is now 26.04, which Playwright 1.59 does not support, so the browser jobs are pinned to `ubuntu-24.04` (move with a Playwright upgrade). Dispatch run 52921854451 (`update_from=09599f4a`): e2e smoke 24/24, data truth 23/23, first save 8/8 (job 5m14s); e2e-update 40/40 (real update over the precache-save change, 5m13s); mysql + quality-gates green. Nightly not yet verifiable: GitHub only allows dispatching a workflow that exists on main, so it is verified right after the merge. Green-run counts toward blocking: data truth 1/10, first save 1/10, update 1/3.
- 2026-12-31: a plain branch push ran the update test (40/40) although the branch never touched the app: main had moved on (5f6b3474), so `client/dist` differed. On a branch or PR the change is now measured from the merge-base; the update itself still starts from the live version.
- 2026-12-31: S2 merged and DEPLOYED (main d5c94cf4; user chose to merge without /code-review). Deploy run: e2e job 7 min, update test skipped (app unchanged), deploy green. First nightly run (52944743533, dispatched by hand) took 19 min in all: core 7, s261 18, s264 8, s31a 15, s31b 4, baseline 3.5, tooold 1.5 min. **Flake:** `baseline good` failed once (67/68): 5 GETs of the animal-detail screen ended `net::ERR_ABORTED` on the good network, not cut off by a `goto` the collector knows about; the rerun passed 68/68. Nightly only, never blocks. If it comes back, look at what aborts those reads (the app's own cancel on leaving a screen vs the collector's `leftAt` window in `e2e/browser.js`).
- 2026-12-31: S3 built. Changes from the plan: the no-change run is in `e2e-nightly.yml` every night instead of a weekly `schedule` (minutes are free; one scheduled workflow); no `build:server` step (`push-e2e.js` runs tsc itself); branches compare their own commits since the merge-base with main (as S2b), so every later push of a branch that touched alert code runs it again; the watch list gained what the alert code imports: `helpers/lifePhase`, `helpers/breedingSchemas`, `services/writes/jsonColumns`, `config/env`, `knexfile.js`, plus `server/migrations/` and the root `package(-lock).json`. Local run: 46/46 in 71 s.
- 2026-12-31: S3 verified in CI: branch push (no alert code changed) skipped with the notice in seconds; run by hand (52955872950) 46/46 in 66 s, alongside the e2e job (5.5 min), so no longer deploys. Not yet seen: a real push that changes alert code (the pattern was checked locally on sample paths); the first nightly run after the merge covers the nightly job.
- 2026-12-31: S3 DEPLOYED (main 9caca2f3): deploy run green, push-e2e skipped (no alert code), smoke 24/24, data truth 23/23 (2/10), first save 8/8 (2/10).
- 2026-12-31: S4 built. **knip 5 did not follow `require()` in `.ts` files** (minimal repro: a.ts requiring b.ts reports b.ts unused), so with server entries it called 92 server files unused; knip 6.59 follows them (dev tool only, lockfile-only change: no production package version changed in either lockfile). Findings shown to the user, who chose to remove them: devDeps `nodemon`, `@types/bcryptjs`, `@types/uuid` (bcryptjs 3 and uuid 13 ship types), client `vue-eslint-parser` (root ESLint has its own; took 53 dev-only lock entries with it); `getSpeciesIcon`, types `AlertType`, `PregCheckMethod`, `ValidEventType`; `first-save-check.cjs` requires `@playwright/test`. Client `DISMISSABLE_ALERTS` stays (`@public`: read by `clientParity.test.ts`); server tests are knip entries now. knip blocks. `client/dist` unchanged after a rebuild. **Audit:** 41 high/critical advisories (22 packages) in shipped deps today, nearly all fixable without a major version; `exceljs` (Excel reports: unzipper, tmp, uuid) has no clean fix. User chose: `scripts/audit-check.js` warns for now; a separate safe package update step (no majors, tested by S1-S3 nets, deployed outside milking), then blocking. Allowlist checked by hand: valid entry accepted (41 to 40), expired and incomplete entries fail with a message.
- 2026-12-31: S4 green in CI (52995437639, clean npm ci): server + client typecheck pass without the removed @types, knip clean (blocking), audit reports 41 as a warning, push-e2e ran on the lockfile change (46/46). **Next step (user's choice): safe package updates** to clear the 41, then drop the audit step's continue-on-error.
- 2026-12-31: S4 DEPLOYED (main 87aabf11): deploy run green (knip blocking, audit warned 41, push-e2e 46/46 on the lockfile change), smoke/data truth/first save green (3/10, 3/10).
- 2026-12-31: **Safe package updates** (user's choice after S4): `npm audit fix` without --force in root and client, in the worktree's own node_modules (junctions removed). No major version; shipped changes: server mysql2 3.22.2 to 3.27.0, joi 18.0.2 to 18.3.2, express-rate-limit 8.3.1 to 8.7.6, body-parser, proxy-addr, qs, ip-address, uuid 13.0.2; app vue 3.5.32 to 3.5.48, vue-i18n 11.3 to 11.7.3, axios 1.15.1 to 1.23.0, postcss, nanoid. Advisories 41 to 6; the 6 left (brace-expansion x5, unzipper) come only via exceljs 4.4.0 (latest, write-only use) and are allowlisted to 2027-03-31. The audit step now **blocks**. **Found by test:mysql:** mysql2 3.27 returns MariaDB JSON columns (`affected_teats`, `users.permissions`) already parsed; every server read goes through `decodeJson` or a typeof check (sync pull too), only `syncPersistence.test.ts` assumed text: fixed; CLAUDE.md rule updated. Local: lint, typecheck, 1492 backend + 2101 client tests, MariaDB 69/69. `client/dist` rebuilt (Vue changed), so the update test runs in CI. express-rate-limit now warns its default export is deprecated (still works; switch to `{ rateLimit }` some time).
- 2026-12-31: Package updates green in CI (53044623925, 1a3a750c): audit ok (6 allowlisted, blocking), MariaDB 69/69, smoke 24/24, data truth 23/23, first save 8/8, update test from live 87aabf11 40/40 (2/3... first real run with an app change: 2/3 counting the S2 dispatch), push 46/46. **Commit trap:** with its own node_modules the worktree runs the husky hooks; new files under `client/dist` are gitignored, so `git add` skips them (85ce7754 deleted the old assets without adding the new ones; fixed in 1a3a750c with `git add -f client/dist`, tree checked against the build).
- 2027-01-01: Package updates DEPLOYED (main 6499bd5c, deploy 00:42 SAST). The first try was blocked by CI: two more daily-KPI tests (milkSummary, milkTakenOut) used the machine's local date, wrong on a UTC runner 00:00-02:00 SAST; found all of them by running the whole suite with TZ=UTC inside that window (only those 2 plus kpi/structure). All four now use farmClock / the UTC year. Deploy run green: audit ok, MariaDB, e2e, update test from 87aabf11, push 46/46; server installs the new lockfile (npm ci --omit=dev). Counters: data truth 4/10, first save 4/10, update test 3/3 (S2 dispatch + branch + this deploy): its continue-on-error can go.
- 2027-01-01: S5 built. `GET /api/health` (public, 60/min, `SELECT 1` with 3 s timeout, `commit` from `build-info.json`); the DB call sits behind `probe.database()` because the MySQL knex instance is read-only for `jest.spyOn` (the first test version failed only on MariaDB). Tests 5/5 on SQLite and MariaDB, incl. `/api/health-issues` still reaching its own route. deploy.yml writes `build-info.json` into the tarball; the smoke step now checks commit + db, the app page and its first script, `/sw.js` + `/sw-custom.js`, and `/version.json` against that job's own build (the deploy builds the client fresh: live version.json differs from the committed one). Checks 2-4 tried by hand against the live site: all served. The update test reached 3/3 green, so its `continue-on-error` is removed (blocking). Only the first deploy proves the smoke step.
- 2027-01-01: S5 DEPLOYED (main f7b38fe0). New smoke step passed on attempt 1: commit f7b38fe0 matched, database ok, app script served, version.json matched the job's build. Live `/api/health`: `{ok:true,db:true,commit:f7b38fe0…}`.
- 2027-01-01: S6 server checks (SSH, read-only): `mariadb-dump` present; quota 25 GB, 1.06 GB used; DB 75 MB / 36 tables (MariaDB 11.4.14); `~/backups` exists (one old JSON), `~/releases` not yet. **No `.env` on the server: DB\_\* reach only `node`** (CloudLinux wrapper), not the shell even after `activate`, so the dump's login is a node-written 0600 file. Dry-run dump of prod: under 1 s, 3.0 MB gz, 36 tables, `gunzip -t` ok, deleted. 5 dumps + 3 releases ~ 20 MB: far below the 20% ask-the-user line. Built `scripts/deploy/{common,remote-deploy,rollback,smoke}.sh`, `rollback.yml`, deploy.yml calls the scripts (pipefail added: the default shell lacks it and `| tee` would hide a failed deploy), shellcheck in checks.yml. Tested the functions on the server in a throwaway folder: found and fixed knexfile's dotenv log mixing into the migration count, and CageFS having no `/dev/fd` (process substitution); pending=0, release 1.4 MB, prune keeps newest 3 plus CURRENT/PREVIOUS. Not yet proven: a real deploy (step 3 saves the first release), auto-rollback (only on a failed smoke test), and `rollback.yml` (the plan's "roll back to itself" run, user's OK first).
- 2027-01-01: S6 DEPLOYED (main 648f8ebc, user's OK, no milking). First deploy through `remote-deploy.sh`: log shows the 11 steps, `PENDING_MIGRATIONS=0` so no dump (correct), `Saved release f7b38fe0… (1.4M)`, smoke passed (commit, db, app script, service workers, version.json). `~/releases` now exists with CURRENT/PREVIOUS; `~/backups` untouched. **`rollback.yml` proven** (run 53115286771, user's OK): "roll back to itself" 648f8ebc saved the live release, unpacked, installed, restarted, database untouched, `ROLLED_BACK_TO=648f8ebc…`, smoke passed; live `/api/health` ok. Side effect of the self-test: PREVIOUS now also names 648f8ebc (a default rollback would be a no-op until the next deploy rewrites it); the f7b38fe0 tarball stays. Still unproven: the auto-rollback (only triggers on a failed smoke test) and a real pre-migration dump in a deploy (first migration deploy).
- 2027-01-01: S7 built. **Plan correction found on the server:** `DB_NAME=x node ...` does not override: the Node.js Selector wrapper puts the live name back, so the planned `DB_NAME=<rehearsal> npx knex migrate:latest` would have migrated the **live** database. The practice name is set in JS instead (`rehearsal_knex`), and refused when it equals the live `DB_NAME` (checked: exit 2, with an empty migrations folder so a broken guard could not harm). `myherder_rehearsal` created with the user's OK (`uapi Mysql create_database`, 2 of 10 allowed; app user ALL PRIVILEGES). No `--knexfile` copy needed: the rehearsal reuses S6's staged migrations (`~/deploy-stage`, kept until after step 6) and the live knexfile with the directory overridden; `node_modules` linked into the stage. **S6 bug found:** `backup_database`'s prune line fails under pipefail when no `pre-deploy-*` dump exists, failing a good backup (a real deploy always has its own new dump, so not hit yet): `|| true`. Server test in a throw-away folder with a fresh dump, probe migration 055: unique index on `animals(farm_id)` failed on real data (duplicate entry) and the deploy would stop; a passing probe ran latest/rollback/latest; a probe whose `down` throws gave the two WARNING lines and still passed. Each run ~3 s (load 3 MB dump + migrate), live `migrate:list` unchanged (0 pending), live has no probe table/index, practice database left with 0 tables; test folder and test dump deleted. Shellcheck clean.
- 2027-01-01: S7 DEPLOYED (main 9fbd6e0a, user's OK, no milking). Deploy green; log shows the 12 steps, `PENDING_MIGRATIONS=0`, step 6 "nothing to rehearse", saved release 648f8ebc; live `/api/health` commit 9fbd6e0a, db ok. The rehearsal's first real run comes with the next deploy that has a migration.
- 2027-01-01: S8 built. Helper in its own file `e2e/cheapPhone.js` (not `e2e/browser.js` as planned: browser.js already requires weak-signal-check.cjs, which needs the helper too, so it would be a circular require). It gives the context options and throttles every page of the context (CDP `Emulation.setCPUThrottlingRate` 4, also pages opened later: slice 26.4 and the update test open new pages), and checks `navigator.maxTouchPoints > 0`. Cheap groups `cheapcore` (smoke + data truth) and `cheapmilk` (slice 29) are added to `prod-e2e-parallel.js --list` only (nightly, own machines), not a local parallel run (shared CPU). Local (Docker prod stack): cheap smoke 24/24 in 96 s, maxTouchPoints 1; plain smoke unchanged 24/24 in 57 s, no cheap-phone line; cheap data truth + slice 29 59/59 in 217 s. `docs/reference/release-checklist.md` written (wording checked against the app's texts: profile "App version", the sync dot, "New version ready — it installs when you leave this screen").
- 2027-01-01: first nightly dispatch on the branch (53126983322): all 9 other jobs green; both cheap groups failed before starting: Docker refuses capitals in project names (`mh-nightly-cheapCore`). Renamed to `cheapcore`/`cheapmilk`.
- 2027-01-01: S8 DEPLOYED (main 1eb3004b, user's OK, no milking; deploy green, health ok). Nightly dispatch on main (53130316028) all 11 jobs green: cheapcore 47/47 in 4 min, cheapmilk 36/36, both `maxTouchPoints = 1`; core 6, s261 17, s31a 14, s264 7, s31b 4, baseline 3 min. **Phase 37 COMPLETE.**
