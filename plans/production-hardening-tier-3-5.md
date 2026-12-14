# Production Hardening — Tier 3–5

Source: consolidated audit findings (DB perf audit + obs audit) run 2026-04-21.
Tiers 1 (security patches) and 2 (obs quick wins) already shipped in commits
`8c0ba32` and `2a7b3e0`.

## Context

MyHerder is multi-tenant Express + Vue + Knex (MySQL prod / SQLite dev). All
tenant tables have `farm_id NOT NULL`. Analytics endpoints hit under dashboard
load; breeding hub fires 8 parallel queries; sync push/pull runs every 30s per
active user. Today prod pool is `max: 5` — tight.

Growth model assumed: 100 farms × 100 cows × 2 milkings/day = 365k milk rows
/farm/year. Audit log at ~200 writes/day/farm = 7.3M rows/year.

## Goals

1. Cover the four hottest endpoints with compound indexes so they stay sub-50ms
   at 10k animals.
2. Kill O(n×m) query patterns (correlated subqueries, unbounded SELECTs) that
   will OOM Node or time out before indexes can help.
3. Make prod errors survive Passenger restarts and become searchable.
4. Put bounded retention on tables that grow forever.

Each phase is a single migration or a single cron — atomic rollback.

---

## Phase 1 — Perf Migration 039 (compound indexes + pool bump)

Goal: add the missing compound indexes identified by the DB audit, and bump
the Knex prod pool ceiling. Zero schema change, zero API change. Pure perf.

### Scope

- New migration `server/migrations/039_perf_compound_indexes.js` (up + down)
- Edit `knexfile.js:47` to raise prod pool `max: 5 → 15`

### Tasks

1. Create `server/migrations/039_perf_compound_indexes.js`. Follow the exact
   pattern in [server/migrations/030_add_perf_indexes.js](../server/migrations/030_add_perf_indexes.js)
   — especially: use `knex.schema.hasTable` + `hasIndex` guards, use
   `table.index([...], 'idx_name')`, and in `down` drop by the same names.

   Add these indexes (only if not already present — verify against 030):
   - `animals(farm_id, deleted_at, status)` named `idx_animals_farm_deleted_status`
   - `health_issues(farm_id, status)` named `idx_health_issues_farm_status`
   - `breeding_events(farm_id, dismissed_at, expected_next_heat)` named
     `idx_be_farm_dismissed_heat`
   - `breeding_events(farm_id, dismissed_at, expected_preg_check)` named
     `idx_be_farm_dismissed_preg_check`
   - `breeding_events(farm_id, dismissed_at, expected_calving)` named
     `idx_be_farm_dismissed_calving`
   - `breeding_events(farm_id, dismissed_at, expected_dry_off)` named
     `idx_be_farm_dismissed_dry_off`
   - `treatments(farm_id, withdrawal_end_milk)` named `idx_treatments_farm_wh_milk`
   - `treatments(farm_id, withdrawal_end_meat)` named `idx_treatments_farm_wh_meat`

   Justifying queries (for the commit body):
   - `animals` compound — [server/routes/animals.ts:167](../server/routes/animals.ts#L167)
     GET list filters farm_id + deleted_at + optional status
   - `health_issues` compound — [server/routes/analytics/kpi.ts:41](../server/routes/analytics/kpi.ts#L41)
     daily-KPI open-issue count fires on every dashboard load
   - `breeding_events` × 4 — [server/routes/breedingEvents.ts:121-141](../server/routes/breedingEvents.ts#L121)
     `/upcoming` fires 8 parallel queries, 4 of them use these columns
   - `treatments` × 2 — [server/routes/treatments.ts:163](../server/routes/treatments.ts#L163)
     withdrawal endpoint runs on every milk recording page load

2. Edit [knexfile.js:47](../knexfile.js#L47) — production pool `{ min: 0, max: 5 }`
   → `{ min: 0, max: 15 }`. Comment the reasoning inline: "Dashboard load fires
   6 parallel analytics queries; with 10 concurrent users across farms, max:5
   causes queue-up. VitalHost MySQL allows >50 concurrent connections."

3. Run `npm run migrate` locally against `dev.sqlite3` to prove the migration
   applies + rolls back cleanly:

   ```bash
   npm run migrate              # apply
   npx knex migrate:rollback    # rollback
   npm run migrate              # re-apply
   ```

4. SQLite + MySQL compat: use `raw` guards only if needed. Knex `.index(...)` on
   `alterTable` is portable. Do NOT use MySQL-specific syntax.

### Verification

- `npm test` — all 754 pass (migrations run in beforeAll; fresh in-memory DB)
- `npx knex migrate:list` shows 039 at the tail
- No test touches these index names — they're transparent to queries

### Out of scope

- Query rewrites (Phase 2)
- Pagination additions (Phase 2)
- `audit_log` retention (Phase 3)

---

## Phase 2 — Perf Bug Fixes (correlated subquery + unbounded queries)

Goal: kill three specific patterns that don't scale no matter how many indexes
we add. All three are O(n) or worse in table size.

### Scope

- Rewrite correlated yield subquery in `animals.ts`
- Add required-date-filter-OR-LIMIT-cap to legacy milk records list
- Bound `herd-size-trend` by requested end date

### Tasks

1. **Correlated subquery — `server/routes/animals.ts:249-266`**

   Current code runs a per-row AVG subquery over `milk_records` 7-day window.
   At 10k animals this fires 10k subqueries per request. Rewrite as a single
   pre-aggregated subquery JOINed to the outer animals query.

   Pattern: build a derived table `daily_yields` grouping by `animal_id`,
   computing AVG(daily_total) over 7 days, LEFT JOIN it to the animals query.
   Only compute when `q.yield_min` or `q.yield_max` is provided — skip the
   JOIN entirely otherwise.

   Use a single Knex query — not raw SQL — so it works on SQLite + MySQL. If
   Knex's query builder can't express it cleanly, a `knex.raw()` derived table
   is acceptable; keep SQL string ISO (no MySQL-specific functions).

   Verify with `npx knex --env development raw "EXPLAIN QUERY PLAN <select>"`.

2. **Unbounded legacy milk list — `server/routes/milkRecords.ts:126-130`**

   Current `GET /api/milk-records` without `page`/`limit` returns the full
   result set. Add guard at the top of the handler: if `!value.page && !value.limit && !value.date && !value.from && !value.to` → 400 with
   `{ error: 'date, from, to, or pagination required' }`.

   The frontend already passes a date filter in every known caller — confirm by
   grepping `api/milk-records` in `client/src/`. If any caller hits without a
   filter, add the filter there in the same commit.

3. **Unbounded herd-size-trend — `server/routes/analytics/structure.ts:186-232`**

   Current query aggregates ALL animals ever created, then slices the result.
   At 10k animals × 10 years this scans every row every request. Add
   `WHERE created_at <= endDate` to the `addedRows` query so MySQL can use the
   `created_at` index for a range scan. Same for any `deletedRows` symmetric
   query in the file (check).

### Verification

- `npm test` — no regression (existing analytics + animals tests cover happy paths)
- New unit test for the 400 guard on milk-records list (supertest)
- New unit test that yield filter returns correct cows (use fixture with 2-3 animals + 7-day milk rows)

### Out of scope

- LIKE `'%...%'` on issue_types JSON (Tier 6, needs normalized junction table)
- breeding_events 8-parallel UNION collapse (Tier 6, not hot yet)
- `animals.ts:200-205` serial breed_types lookup (cheap, defer)
- `treatments.ts:274-280` serial lookups on POST (cheap, defer)

---

## Phase 3 — Retention Crons + Persistent Error Row

Goal: cap two tables that grow forever, and give the system health dashboard
a view of the last error that survives a Passenger restart. Minimal moving
parts — no pino, no Logtail, no external service (Tier 6 can add those).

### Scope

- New file `server/cron/retention.js` — stand-alone script invokable via cPanel
  cron (no in-process scheduling, survives Passenger restarts by construction)
- Persist most recent 5xx error to `app_settings` row so `/api/system/health`
  shows something post-restart

### Tasks

1. **Create `server/cron/retention.js`**

   Stand-alone node script (not imported by the server). Shape:

   ```
   Usage: node server/cron/retention.js
   Env: reads DB_* from .env via dotenv
   Behavior:
     - DELETE FROM audit_log WHERE created_at < NOW() - INTERVAL 2 YEAR
     - DELETE FROM sync_log  WHERE synced_at  < NOW() - INTERVAL 90 DAY
     - Log counts of rows deleted per table
     - Exit 0 on success, non-zero on error
   ```

   Follow the pattern in [server/cron/\*](../server/cron/) if the dir exists; if
   not, create it. Require `knex` via the singleton in
   `server/config/database.js` — do NOT re-init a new Knex instance.

   Must be SQLite + MySQL compatible. Use `knex.raw()` with `?` bindings for
   the interval expression — differs between engines. Easiest: compute the
   cutoff JS-side: `new Date(Date.now() - 2 * 365 * 86400 * 1000).toISOString()`,
   then plain `.where('created_at', '<', cutoff).del()`.

   Add npm script entry in `package.json`:
   `"cron:retention": "node server/cron/retention.js"`

   Document in comments at the top: "Add to cPanel cron as
   `cd /home/myherder/repositories/myherder && node server/cron/retention.js`
   scheduled weekly Sunday 02:00."

2. **Persist last error to `app_settings`**

   Edit [server/middleware/errorHandler.ts](../server/middleware/errorHandler.ts).
   After `recordError(...)` for status ≥ 500, fire-and-forget an upsert:

   ```
   db('app_settings')
     .insert({ key: '__last_5xx_error', value: JSON.stringify({ at, method, path, status, message }) })
     .onConflict('key').merge()
     .catch(() => {})  // never let telemetry break the response
   ```

   Check `app_settings` schema: `key` is unique in seed data; if not, use a
   manual SELECT + INSERT/UPDATE pattern instead of `onConflict`.

   Edit [server/routes/systemHealth.ts](../server/routes/systemHealth.ts)
   `GET /api/system/health` handler. After building the in-memory
   `recent_errors`, if the array is empty and `__last_5xx_error` row exists,
   include it as `last_5xx_error` field on the response.

3. **Update CLAUDE.md API docs**

   Add the new behavior to the `/api/system/health` endpoint description —
   mention `last_5xx_error` field (present when `recent_errors` empty but a
   persisted error exists).

### Verification

- `npm test` — existing systemHealth tests still pass
- New test: trigger a 500, restart the test app, assert `last_5xx_error` is
  surfaced on next GET /api/system/health
- `node server/cron/retention.js` runs against dev.sqlite3, prints counts, exits 0
- Manual sanity: seed 10 audit_log rows with `created_at` 3 years ago, run
  the cron, confirm they're gone

### Out of scope

- pino + file drain (Tier 5 stretch — deferred to standalone plan)
- Logtail integration (Tier 5 stretch)
- `audit_log` partitioning (Tier 6, only at real scale)
- In-process cron scheduler (cPanel native cron is simpler + more reliable)

---

## Test Matrix

| Area                     | Phase | Test                                                                         |
| ------------------------ | ----- | ---------------------------------------------------------------------------- |
| Migration up/down        | 1     | `npx knex migrate:rollback && npm run migrate` on fresh dev DB               |
| Index presence           | 1     | SQLite `PRAGMA index_list('animals')` + `index_list('health_issues')` + …    |
| Pool bump                | 1     | Visual — diff only                                                           |
| Yield filter correctness | 2     | Supertest — 3 fixture animals, yield_min filter returns expected subset      |
| Milk list guard          | 2     | Supertest — GET `/api/milk-records` without filters → 400                    |
| Herd-size-trend bound    | 2     | Supertest — from/to narrower than dataset → additions count matches          |
| Retention cron           | 3     | Node script run against seeded stale rows — assert delete count              |
| Persisted last error     | 3     | Supertest — force 500, clear in-memory, next health GET shows last_5xx_error |

## Failure Modes

- **Migration fails on MySQL prod:** Phase 1 includes a `down` migration.
  Deploy rolls forward via `knex migrate:latest`; on failure, manual
  `knex migrate:rollback --env production` reverts. Column lists in indexes
  all reference existing columns (audited) — should not fail.
- **Yield subquery rewrite regresses a filter case:** Existing supertest suite
  in `server/tests/animals.test.ts` covers basic filters; Phase 2 adds a
  specific yield test. If any downstream caller relied on the old behavior
  ordering, it shows up in CI.
- **Cron script wipes wrong rows:** `DELETE` is bounded by `created_at` /
  `synced_at` cutoff — cannot remove recent rows. Still, dry-run first
  (`--dry-run` flag that only counts) before scheduling in prod cron.
- **`__last_5xx_error` upsert races:** Fire-and-forget is fine; at most one
  error row is lost on a tie. The in-memory buffer still captures it.

## Rollback

- Phase 1: `npx knex migrate:rollback --env production` drops the 8 indexes and
  reverts pool (pool reverts on next deploy from knexfile.js).
- Phase 2: `git revert <commit>` — pure code, no schema. Safe.
- Phase 3: `git revert <commit>` — removes error persistence. Cron is cPanel-
  side — disable via cPanel UI independent of deploy.

---

## Notes

Tier 6 items (PIN hardening, per-tenant rate limits, audit log partitioning,
issue_types JSON → junction table) are intentionally NOT in this plan. They
fire at >20 farms or measurable harm; revisit after this lands.
