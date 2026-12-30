# Tests, CI and deploy safety nets

What protects production, when each net runs, and whether it can stop a deploy. Keep this table up to date when a check is added or changed (Phase 37 plan: `plans/ci-safety-nets.md`).

## Where checks run

- **Git hooks (your machine, `.husky/`):** pre-commit runs lint-staged and rebuilds `client/dist` when `client/src` changed; commit-msg runs commitlint (conventional types only: `feat`, `fix`, `ci`, `test`, `docs`, `chore`, `build`, `refactor`, `perf`, `style`, `revert`); pre-push runs the backend and frontend tests and refuses while `client/` has uncommitted changes. Hooks don't run in a git worktree: run the checks by hand there.
- **`checks.yml` (GitHub Actions):** runs for every push to a branch other than main, and for pull requests from forks. A newer push to the same branch cancels the older run.
- **`deploy.yml`:** on a push to main it first calls `checks.yml`; the deploy starts only when **every** job there passed. One whole run (checks + deploy) at a time, in push order (workflow-level `concurrency: production-deploy`): a later push waits until the earlier run is finished; while it waits, a newer push replaces it. A lock on the deploy job alone would not keep push order (a later push's checks can finish first).

## The nets

| Net                                       | Command                                   | Runs in CI            | Blocks deploy      |
| ----------------------------------------- | ----------------------------------------- | --------------------- | ------------------ |
| Lint (incl. security rules)               | `npm run lint`                            | yes (`quality-gates`) | yes                |
| Type checks, server + client              | `npm run typecheck`, client `typecheck`   | yes                   | yes                |
| Backend tests on SQLite                   | `npm test`                                | yes                   | yes                |
| Frontend tests                            | `cd client && npm run test:run`           | yes                   | yes                |
| Boot test (compiled server starts)        | (CI step)                                 | yes                   | yes                |
| **Backend tests on MariaDB 11.4**         | `npm run test:mysql`                      | yes (`mysql`)         | yes                |
| Dependency audit                          | `npm audit --audit-level=high`            | yes                   | no (warns only)    |
| Dead code (knip)                          | `npm run knip`                            | yes                   | no (warns only)    |
| Weak signal (Playwright, real browser)    | `npm run test:weak-signal`                | no                    | n/a                |
| Push delivery e2e (Docker)                | `npm run test:push-e2e`                   | no                    | n/a                |
| Production stack e2e (Docker, Playwright) | `npm run test:prod-e2e` (see script head) | no                    | n/a                |
| Post-deploy smoke test                    | (CI step: login route answers)            | yes, after the deploy | n/a (already live) |

## Backend tests on MariaDB

Day-to-day tests use in-memory SQLite. Production runs MariaDB, which behaves differently with dates, `COUNT`/`SUM` types, `GROUP BY` and text encoding. `npm run test:mysql` (`scripts/test-mysql.js`) runs every backend test file, subfolders included (`analytics/`), each on its own fresh database, several in parallel.

- **CI (`mysql` job):** MariaDB 11.4 with production's `sql_mode` in Docker, data on a RAM disk and no flush per commit (durability only; SQL behaviour is the same). About 1-2 minutes. When a file fails, its full log is kept as the `mysql-test-logs` artifact for 7 days. The repo is public, so artifacts are too: they only ever hold throw-away test data.
- **Locally:** the docker command is at the top of `scripts/test-mysql.js` (add the RAM-disk flags noted there for the CI speed). Then `TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=33061 TEST_DB_PASSWORD=rehearsal TZ=UTC npm run test:mysql [file-pattern ...]`. Set `TEST_DB_NAME=<own name>` when another session might use the same container.
- Tests must stay dialect-neutral: no `PRAGMA` (use `setForeignKeys`), no dates past 2038, compare DECIMALs with `Number()`.
