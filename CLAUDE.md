# CLAUDE.md

Guidance for Claude Code in this repository. This file holds the rules most tasks need; details live in `docs/reference/`.

## Read before you touch

| Working on                                                                  | Read first                                      |
| --------------------------------------------------------------------------- | ----------------------------------------------- |
| Any API endpoint (adding, changing, calling)                                | `docs/reference/api.md` (grep it for the route) |
| Stores, sync queue, service worker, weak signal, `/api/sync/*`, app updates | `docs/reference/offline-sync.md`                |
| Life phase, in milk, breeding events, alerts, push notifications            | `docs/reference/breeding.md`                    |
| Login, tokens, roles, permissions, farm switching                           | `docs/reference/auth.md`                        |
| Views, components, styling                                                  | `docs/reference/frontend.md`                    |
| Tests in CI, GitHub workflows, deploy checks                                | `docs/reference/testing-ci.md`                  |

## Commands

```bash
npm run dev               # Express (3000) + Vite (5173); or dev:server / dev:client
npm run migrate           # knex migrate:latest
npm run seed              # admin/admin123, sipho/PIN 1234
npm run build             # outputs client/dist/

npm test                  # backend (Jest); one file: npm test -- --testPathPatterns=cows
npm run test:mysql        # backend on real MariaDB (prod engine), TZ=UTC; docker command in scripts/test-mysql.js; also runs in CI and blocks the deploy
cd client && npm run test:run    # frontend (Vitest); one file: npx vitest run src/tests/AnimalCard.test.js
npm run test:weak-signal  # Playwright, weak/no signal (~10 min; `-- main late` runs only those). Build client first
npm run test:prod-e2e     # production stack in Docker, 5 network profiles (~30 min); `-- --slice 26.4`, `-- --update-from origin/main`, `-- --dist client/dist`; CI: smoke/data truth every push, update test when the app changed, whole suite nightly (testing-ci.md)
npm run test:first-save   # the app gets saved on a dropping connection (~3 min). Build client first
npm run test:push-e2e     # Docker push delivery test; CI: when alert/push code changed (blocking) + nightly

npm run lint              # lint:fix to repair
npm run typecheck         # server; client: npm --prefix client run typecheck
npm run format:check      # Prettier; `npm run format` to write
npm run knip              # dead code (knip 6, blocks the deploy); used only in an untraceable way: `@public` + reason
node scripts/audit-check.js  # security audit of shipped packages (server + app); exceptions: .audit-allowlist.json (testing-ci.md)

npm run cron:alerts       # breeding push alerts; `-- --dry-run` sends nothing (prod setup: breeding.md)
npm run cron:retention    # trims audit_log (>2y), sync_log + sync_tombstones (>90d); `-- --dry-run` counts only. Prod cron needs NODE_ENV=production
```

## Architecture

- **Backend:** Express, REST at `/api/*`; in production also serves the Vue SPA from `client/dist/`.
- **Frontend:** Vue 3 (Composition API), Pinia, vue-router, vue-i18n v11. Vite proxies `/api` to port 3000.
- **Database:** Knex; better-sqlite3 in dev (`./dev.sqlite3`), MySQL2 in production. Code must work on both. Config `knexfile.js`, instance `server/config/database.js`.
- **Environment:** copy `.env.example` to `.env`. `JWT_SECRET` (required in production), `DB_PATH`, `PORT`; production uses `DB_HOST/PORT/USER/PASSWORD/NAME`.

## Rules that always apply

**Data and server**

- **One write path:** every insert/update/delete of a farm record goes through `server/services/writes/<entity>.ts`, for both REST (`withWrite`) and `/api/sync/push`. Business rules live only there; `server/tests/architecture.test.ts` enforces it.
- **Multi-tenancy:** every tenant table has `farm_id NOT NULL`; `tenantScope` sets `req.farmId` from the JWT. Always filter by it.
- **Roles:** `super_admin` (cross-farm), `admin` (bypasses permission checks), `worker` (needs specific permissions).
- **Reads mirror writes:** a GET needs the same permission as its write route (`authorize(permission)`); sync pull leaves out entities the user may not read. A worker must not see data for a feature they have no permission for.
- All routes except `/api/auth/*` need `Authorization: Bearer <token>`, unless `api.md` marks them public.
- IDs are UUIDs: never `Number(route.params.id)`. The animal date field is `dob`. `GET /api/animals` returns a plain array.
- `affected_teats` and `users.permissions` are JSON columns: text from SQLite, already parsed from MariaDB (mysql2 3.27+). Read them through `decodeJson()` (`services/writes/jsonColumns.ts`) or a `typeof === 'string'` check, never a bare `JSON.parse()`.
- Breeding `event_date` and treatment dates are sent as UTC ISO (`new Date(local).toISOString()`).
- Some helpers exist on server and client and must stay identical (life phase, in milk, milk sessions, alert rules): parity tests fail otherwise.

**Offline**

- The service worker never caches `/api`; offline data lives in farm-scoped IndexedDB (Dexie). Synced records are written through `writeThrough` (`services/offlineWrite.ts`) or `services/offlineCrud.ts`.
- An unsent change must never be lost, folded into a `sent` entry, or overwritten by a pull.
- Mark every route where users type data with `meta.form`, so an app update never applies there.

**Frontend**

- Components live in `client/src/components/{atoms,molecules,organisms}/` (lowest fitting tier, never the root); pages in `src/views/`.
- **Reuse before building:** check the component tiers and the global classes in `client/src/style.css` first. Needed in a second place: extract, don't copy.
- Every delete uses `ConfirmDialog`. Dates use `DateInput` / `DateTimeInput` (never native date inputs); show them with `formatDate()` / `formatDateTime()`.
- All user-facing text goes in both `client/src/i18n/en.json` and `af.json`.
- Issue types: `issueTypesStore.getByCode(code)`, never i18n keys. Milk withdrawal badges never show for males.

## Plans and phases

Master plan `PLAN.md`, sub-plans in `plans/`, status in `MEMORY.md`: check it before starting work, and update it when a phase is done.

"Make this a feature sub-plan" means: create `plans/<feature-name>.md` with detailed steps, link it under the phase in `PLAN.md` (`> Sub-plan: [plans/<feature-name>.md](plans/<feature-name>.md)`), track progress in `MEMORY.md`, and mark the link `(COMPLETE)` at the end.

## Working efficiently

- Read `MEMORY.md` first (phase status, conventions, pattern files) and trust it; don't re-explore finished phases. Read `PLAN.md` only for phase planning.
- Use targeted Glob/Grep, not subagents, for single-file searches. Don't reread unchanged files.
- Told to follow a pattern from a file: read it once and copy it. New route files copy the closest existing route.
- Load a skill only when the task matches it.
- Afterwards: check for redundant queries and duplicated patterns, verify quickly (inline `node -e`) rather than starting the dev server.
- Changed an endpoint or a rule: update the matching file in `docs/reference/`, not this one.
