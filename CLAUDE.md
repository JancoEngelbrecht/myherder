# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Development (runs Express + Vite concurrently)
npm run dev

# Run backend or frontend individually
npm run dev:server    # nodemon server/index.js (port 3000)
npm run dev:client    # vite dev server (port 5173)

# Database
npm run migrate       # knex migrate:latest
npm run seed          # knex seed:run (admin/admin123, sipho/PIN 1234)
npm run cron:alerts     # send due breeding alerts to phones (web push); `-- --dry-run` prints without sending. Prod cron (every 15 min): `NODE_ENV=production node dist/cron/breedingAlerts.js`; needs VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT (`npx web-push generate-vapid-keys`)
npm run test:weak-signal  # Playwright: real server + built client/dist, /api made to hang; scenarios main, offline, reload, syncnow, late, flapping (~10 min; name some to run only those: `-- main late`). Build client first
npm run test:push-e2e   # Docker end-to-end push delivery test (MariaDB + fake push service, 40+ checks); leaves nothing behind
npm run cron:retention  # trim audit_log (>2y) + sync_log + sync_tombstones (>90d); `npm run cron:retention -- --dry-run` to count only (the extra -- is required). Prod cron needs NODE_ENV=production

# Build frontend for production
npm run build         # outputs client/dist/
```

```bash
# Tests
cd client && npm run test:run          # Frontend (Vitest, 645+ tests)
npm test                                # Backend (Jest, 575+ tests)
npm test -- --testPathPatterns=cows     # Single backend test file
npm run test:mysql                      # Backend suite on real MariaDB (prod engine) — see scripts/test-mysql.js for the docker command + env vars; run with TZ=UTC like prod
cd client && npx vitest run src/tests/AnimalCard.test.js  # Single frontend test

# Lint & format
npm run lint / npm run lint:fix        # ESLint 9 flat config
npm run format                         # Prettier
npm run format:check                   # Prettier check (CI)
npm run knip                           # Dead code detection
```

## Architecture

**Backend:** Express on port 3000 serving REST API at `/api/*`. In production, also serves the Vue SPA from `client/dist/` with a catch-all route.

**Frontend:** Vue 3 (Composition API) + Pinia stores + vue-router + vue-i18n v11. Vite dev server on port 5173 proxies `/api` requests to localhost:3000.

**Database:** Knex with better-sqlite3 in dev (`./dev.sqlite3`), MySQL2 in production. Config in `knexfile.js`; singleton instance exported from `server/config/database.js`.

**Offline/PWA:** `vite-plugin-pwa` precaches the app shell only; the service worker never caches `/api` answers (a URL-keyed cache would mix farms/logins and serve stale data as fresh). All offline data comes from Dexie.js IndexedDB (farm-scoped `myherder_db_<farmId>`) caches every synced entity plus `syncQueue`, `syncConflicts`, `syncMeta`, `auth`. Stores write through `services/offlineWrite.ts` (`writeThrough`): REST when the record has no unsent changes, otherwise — or on a network failure — the same change (same client uuid) goes into the sync queue. Simple reference lists (medications, breed/issue types) use `services/offlineCrud.ts`. The queue keeps one entry per record (create+update fold, updates merge, create+delete drop) — except entries marked `sent` (a request went out without an answer, so the server may hold it): later changes queue after them, never folded or dropped (`dropSent` only for a delete the server already handled, e.g. a group-treatment undo). A push keeps queue order and carries one change per record: it stops before a record's second change, and `pushChanges` sends the rest in further rounds right after the answer (rebased on the version the server saved), so a retyped milking's new create never overtakes the delete of the one it replaces. Queue order is save order (`autoId`, not the clock). A round stops at an entry another push (the service worker) is sending; a change the server refused in this sync holds back only the rest of its own record. The service worker push (`public/sw-custom.js` `inOrderBatch`, parity-tested in `swParity.test.ts`) follows the same order rules and marks unanswered entries `sent`. An entry with `pushingSince` (even a stale one from a reload mid-push) is never folded into. **Weak signal (Phase 26.1):** `connection` is `'online' | 'weak' | 'offline'` and `isOnline` is a read-only computed of it. Any request with no answer (axios response interceptor; `noConnectionCheck: true` opts slow reports/exports out, cancelled requests never count) makes it weak while `navigator.onLine` is true, else offline. Weak holds 2 minutes (kept in `localStorage.weak_since` across reloads), then two 4 s `/sync/health` probes in a row bring it online and sync; nothing automatic (poll, visibility, SW message) syncs while not online, "Sync now" always tries. Timeouts are per request, the global 15 s stays: writes 8 s (`WRITE_TIMEOUT_MS`, the request is aborted and the change queued as `sent`), sync push/pull 60 s; a push with no answer skips the pull. When not online, saves queue at once with no request, login tries the cached session first (same username and farm code), and logout/switch-farm don't push. Header SyncIndicator + SyncPanel show the weak state. Pulled rows are written in chunks of 2000, one transaction each (each chunk re-checks the queue, so an edit made mid-pull is never overwritten): one huge write blocks opening the DB, so a reload mid-sync would show a blank app until it finished. Changes the server did not keep land in `syncConflicts` and show in SyncPanel. Each queue entry records the worker who made it (`userId`); only that worker's login sends it (shared phones), others' entries show as waiting. Milk creates send `captured_at`, so withdrawal is judged at capture time, not sync time. **Deleted elsewhere (Phase 23):** a full herd load (`GET /api/animals`, no params) replaces the phone's herd through `replaceFromServer` (animals the server no longer has are removed, except rows with unsent changes), and `animalsVersion` (bumped only by a pull that changed animals) makes the milk recording screen reload its cow list. Queue entries carry `label` (the animal's tag, filled right after queueing) and `lastCode` (server code of the last rejection); SyncPanel shows them, with a hint for `NOT_FOUND`, and lists failed entries apart from pending ones. Clear Failed deletes the local rows of failed creates and, when an update/delete was dropped, sets `syncMeta.forceFullPull` so the next pull is full. Offline inside the kept window the milk screen shows a calm `.offline-note`, not an error; Milk History fills tag/name/recorder from local data for rows kept on the phone ("Unknown cow" when the animal is gone).

**App updates:** VitePWA `registerType: 'prompt'` + `composables/useAppUpdate.ts`. A new version downloads in the background and waits; `UpdateBanner` offers Update, otherwise it applies on the next navigation to a route without `meta.form: true`. Mark every route where users type data with `meta.form` — an update never applies there (the banner shows no button). Update check every 60s while the tab is visible.

**Write path (Phase 19.5):** Every insert/update/delete of a farm record goes through `server/services/writes/<entity>.ts` — used by both the REST routes (`withWrite(req, ctx => service.x(ctx, …))`) and `/api/sync/push`. Business rules (validation, permissions, withdrawal flags, breeding auto-dates, tag rename on delete, audit, tombstones) live only there. `server/tests/architecture.test.ts` fails if a route or other service writes a domain table directly.

**Multi-Tenancy:** All tenant-scoped tables have `farm_id NOT NULL`. The `tenantScope` middleware (applied to all `/api/*` except auth/settings/announcements) extracts `farm_id` from JWT and sets `req.farmId`. Three roles: `super_admin` (cross-farm, no farm*id), `admin` (farm-scoped), `worker` (farm-scoped). Super-admin can "enter" a farm via `POST /api/farms/:id/enter` (4h scoped JWT). Frontend stores original token and restores on exit. IndexedDB is farm-scoped (`myherder_db*<farmId>`).

**Auth:** Two login modes — admin password (`POST /api/auth/login`, 24h JWT) and worker PIN (`POST /api/auth/login-pin`, 7d JWT, PIN is exactly 4 digits). Login accepts optional `farm_code`; PIN login requires it. Optional TOTP 2FA (setup-2fa, confirm-2fa, verify-2fa endpoints). `POST /api/auth/refresh` renews a valid JWT (auto-called on app open when <1h from expiry, or — for remember-me tokens — once the token is older than 24h). **Remember me:** optional `remember_me` boolean on `POST /api/auth/login` and `/login-pin` issues a 90d JWT carrying a `remember_me: true` claim (instead of 24h/7d); `/refresh` and `/switch-farm` preserve it. TOTP 2FA is super_admin-only, and those logins ignore `remember_me` (server clamps it to normal expiry); `confirm-2fa`/`verify-2fa` and `POST /api/farms/:id/enter` stay fixed-expiry. Offline login falls back to the cached JWT in IndexedDB if not expired; for remember-me tokens this honours the 90d `exp`, so a lost phone that stays offline keeps a valid session until it reconnects and `revoke-sessions` takes effect. JWT payload includes `{ id, username, full_name, role, permissions[], language, farm_id, remember_me? }`. Admin role bypasses permission checks; workers need specific permissions (e.g., `can_manage_animals`). Token versioning: auth middleware checks `token_version` per request to support session revocation. Token stored in both localStorage and IndexedDB.

**Permission Enforcement:** The `authorize(permission)` middleware in `server/middleware/authorize.js` gates write routes by permission. Admin role auto-bypasses. Route → permission mapping:
| Permission | Routes gated |
|---|---|
| `can_record_milk` | POST/PUT/DELETE `/api/milk-records` |
| `can_log_issues` | POST `/api/health-issues`, PATCH status, POST comments |
| `can_log_treatments` | POST/DELETE `/api/treatments` |
| `can_log_breeding` | POST `/api/breeding-events`, PATCH dismiss/dismiss-batch |
| `can_view_analytics` | All `/api/analytics/*` (router.use level) |

Frontend: `authStore.hasPermission(perm)` checks permission (admin always true). Routes use `meta.requiresPermission`. BottomNav and DashboardView hide items when worker lacks permission.

## API Conventions

- All routes except `/api/auth/*` require `Authorization: Bearer <token>`
- **Read-mirrors-write model:** GET routes require the same permission as their corresponding write routes. Workers only see data for features they have permission to use. Sync pull (`/api/sync/pull`) also filters entities by permission — unpermitted entity keys are omitted entirely.
- `GET /api/animals` returns a **plain array**, not `{ cows: [] }`
- `GET /api/animals/:id` returns animal with `sire_name`/`dam_name` strings + `breed_type_name`/`breed_type_code` via left-joins
- `POST /api/animals/batch` — body `{ defaults: { sex, status, breed_type_id?, life_phase_override? }, tags: [...] }` (`life_phase_override: 'cow'` adds an existing herd as cows); max 500 per batch; rejects duplicates within batch (400) or existing in farm (409); requires `can_manage_animals`
- **Taken tag (Phase 24):** create/update with a tag held by any non-deleted animal of the farm (dead/sold included, letter case ignored) → 409 `{ error, code: 'TAG_TAKEN', existing: { id, tag_number, name, status } }`; sync push returns it as a permanent `error` with `code: 'TAG_TAKEN'` (never a conflict, so the farmer's new animal is not swapped for the existing one)
- `POST /api/animals/batch-delete` — body `{ ids: [uuid] }`; max 500; admin only; soft-delete; all-or-nothing
- Animal date field is `dob`, not `date_of_birth`
- `GET /api/analytics/herd-summary` returns `{ total, by_status: [{status, count}], milking_count, dry_count, heifer_count, males, females, replacement_rate }` — `milking_count` = animals in milk (see Life phase below); `heifer_count` = live females in the heifer phase (age-based or set by hand); cattle only, so 0 on sheep farms (ewes are `ewe` from lamb age), and `replacement_rate` with it
- `GET /api/analytics/unhealthiest?from&to` — top 10 cows by issue count; returns `[{ id, tag_number, name, sex, issue_count }]`
- `GET /api/analytics/milk-trends?from&to` — monthly milk totals (default last 12 months); returns `{ months: [{ month, total_litres, record_count, avg_per_cow }] }`
- `GET /api/analytics/top-producers?from&to` — top 10 cows by avg daily litres (min 3 recording days); returns `[{ id, tag_number, name, total_litres, days_recorded, avg_daily_litres }]`
- `GET /api/analytics/wasted-milk?from&to` — monthly discarded milk; returns `{ months: [{ month, discarded_litres, discard_count }], total_discarded }`
- `GET /api/analytics/breeding-overview?from&to` — returns `{ pregnant_count, not_pregnant_count, repro_status: { pregnant, not_pregnant, bred_awaiting_check, dry, heifer_not_bred }, abortion_count, pregnancy_rate, calvings_by_month: [{ month, count, confirmed, unchecked }], avg_services_per_conception }` — `calvings_by_month` (next 6 months) counts each live cow once, from her current pregnancy (`getExpectedCalvings` in `breedingDueService.ts`, same replacement rule as the calving alert, dismissed alerts included): `confirmed` = positive check, `unchecked` = served, no check yet
- `GET /api/analytics/breeding-activity?from&to` — monthly inseminations vs conceptions; returns `{ months: [{ month, inseminations, conceptions }] }`
- `GET /api/analytics/treatment-costs?from&to` — monthly treatment spend; returns `{ months: [{ month, total_cost, treatment_count }], grand_total }`
- `GET /api/analytics/seasonal-prediction` — top 3 predicted issue types for next 2 months; returns `{ predictions: [{ month, month_name, issues: [{ type, code, emoji, historical_avg }] }], years_of_data }`
- `GET /api/analytics/daily-kpis` — today's snapshot: `{ litres_today, litres_7day_avg, cows_milked_today, cows_expected, active_health_issues, breeding_actions_due }` — `cows_expected` = animals in milk
- `GET /api/analytics/litres-per-cow?from&to` — monthly avg litres per cow per day; returns `{ months: [{ month, avg_litres_per_cow_per_day, animal_count }] }`
- `GET /api/analytics/bottom-producers?from&to` — bottom 10 cows by avg daily litres (min 3 recording days); returns `[{ id, tag_number, name, total_litres, days_recorded, avg_daily_litres }]`
- `GET /api/analytics/calving-interval?from&to` — avg days between successive calvings per cow; returns `{ avg_calving_interval_days, animal_count, intervals: [{ animal_id, tag_number, name, interval_days, calving_count }] }`
- `GET /api/analytics/days-open?from&to` — avg days from calving to next confirmed pregnancy; returns `{ avg_days_open, animal_count, records: [{ animal_id, tag_number, name, days_open }] }`
- `GET /api/analytics/conception-rate?from&to` — first-service conception rate; returns `{ first_service_rate, total_first_services, first_service_conceptions, by_month: [{ month, rate, total, conceptions }] }`
- `GET /api/analytics/issue-frequency?from&to` — issue count by type + trend by month; returns `{ by_type: [{ code, name, emoji, count }], by_month: [{ month, counts: { code: count } }] }`
- `GET /api/analytics/mastitis-rate?from&to` — mastitis cases per 100 cows per month; returns `{ months: [{ month, rate, cases, herd_size }], avg_rate }`
- `GET /api/analytics/withdrawal-days?from&to` — milk withdrawal days lost per month; returns `{ months: [{ month, total_withdrawal_days, cows_affected }], grand_total_days }`
- `GET /api/analytics/age-distribution` — count by age bracket + sex split; returns `{ brackets: [{ label, count, males, females }], total, males, females }`
- `GET /api/analytics/breed-composition` — count by breed type; returns `{ breeds: [{ name, code, count }], total }`
- `GET /api/analytics/mortality-rate?from&to` — sold + dead as % of herd per month; returns `{ months: [{ month, sold, dead, rate_pct }], total_lost, avg_rate_pct }`
- `GET /api/analytics/herd-turnover?from&to` — monthly additions vs removals; returns `{ months: [{ month, additions, removals, net }], total_additions, total_removals }`
- `GET /api/analytics/herd-size-trend?from&to` — cumulative herd size over time; returns `{ months: [{ month, total }] }`
- `GET /api/analytics/health-resolution-stats?from&to` — combined health stat chips; returns `{ total_issues, resolved_count, cure_rate, avg_days_to_resolve, recurrence_rate, top_incidence: [{ code, name, emoji, rate }] }`
- `GET /api/analytics/health-resolution-by-type?from&to` — avg resolution days per issue type; returns `{ by_type: [{ code, name, emoji, avg_days, count }] }`
- `GET /api/analytics/health-recurrence?from&to` — per-type recurrence rate (60-day window); returns `{ by_type: [{ code, name, emoji, rate, resolved, recurred }] }`
- `GET /api/analytics/health-cure-rate-trend?from&to` — monthly cure rate; returns `{ months: [{ month, rate, total, resolved }] }`
- `GET /api/analytics/slowest-to-resolve?from&to` — top 10 cows by avg resolution time; returns `[{ id, tag_number, name, avg_days, issue_count }]`
- Cows API supports `search`, `status`, `exclude_status` (leave one status out: the herd list "All" chip sends `dead` only without a search term, so a typed search finds dead animals too (Phase 24); `AnimalSearchDropdown` sends `dead`; history filters and sire/dam pickers pass `include-dead`), `sex`, `breed_type_id`, `life_phase`, `in_milk` (`1`/`0`), `species_id`, `pregnant`, `dim_min`/`dim_max`, `calving_after`/`calving_before`, `yield_min`/`yield_max`, `page`, `limit` query params. Offline the store applies the same filters, sort and paging to the phone's herd (`utils/animalListFilter.ts`); `dim_*`/`calving_*`/`yield_*` can't be applied offline and the herd list says so. `fetchAll({}, { cacheFirst: true })` shows the phone's herd at once (milk screen, treat-a-group picker) so they never list a leftover herd-list page. The phone's herd counts as whole only after a finished pull (`lastPullTimestamp`) or a saved full herd load (`syncMeta.herdSavedAt`); otherwise `cacheFirst` waits for the server and offline the store sets `partialHerd` (milk screen and herd list show `animals.herdIncomplete`). The animal form checks a new or changed tag against the phone's herd (`animalsStore.findTagOwner`, dead/sold included, case ignored) and shows the server's `TAG_TAKEN` the same way
- **Life phase (Phase 20B):** `computeLifePhase()` (`server/helpers/lifePhase.ts`, client mirror `client/src/utils/lifePhase.ts`, SQL `lifePhaseSql()` in `server/helpers/inMilk.ts`; `server/tests/clientParity.test.ts` + `lifePhaseSql.test.ts` keep them identical). `life_phase_override` always wins. Female cattle are `calf` until `breed_types.heifer_min_months` (the breeding age, "Teelouderdom", default 15) or status `pregnant`, then `heifer`; an `ai_insemination`/`bull_service`/`preg_check_positive` on a female on Auto sets `life_phase_override = 'heifer'` (`HEIFER_EVENTS`, breeding write service + client mirror; never downgrades a set phase), whatever the age (also with no `dob`): a female becomes a `cow` only when a `calving` event is logged (the breeding write service sets `life_phase_override = 'cow'`, REST and sync push; deleting the calving doesn't undo it) or when set to Cow by hand. `calf_max_months` ends the calf phase of males only (calf → young_bull; `young_bull_min_months` = bull age). Sheep phases are age-only (lamb → ewe/ram at `calf_max_months`; lambing changes nothing). **In milk ("Melk")** = female, phase `cow` or `ewe`, status `active`/`pregnant`/`sick`: `isInMilk()`/`inMilkSql()` in `server/helpers/inMilk.ts`, client `utils/inMilk.ts` (`displayStatus()` shows a Melk badge for active, a Melk chip next to pregnant/sick, only when the `milkRecording` flag is on); the milk recording list shows exactly the animals in milk (`isInMilkPhase`)
- Soft delete: `DELETE /api/animals/:id` sets `deleted_at` and renames `tag_number` to `<tag>__del_<ms>_<rand4>` (admin only) — frees the tag slot for immediate re-use; `POST /api/animals/batch-delete` does the same rename per animal inside a single transaction
- **Animal IDs are UUIDs** — never use `Number(route.params.id)`
- `GET /api/medications` — active only; `?all=1` for all (admin)
- `GET /api/milk-records` — **dual mode**: without `page`/`limit` returns plain array (legacy recording page); with `page`/`limit` returns `{ data: [...], total: N }` (history view). Optional filters: `date`, `from`/`to` (date range), `session`, `animal_id`, `recorded_by`, `search` (LIKE on tag_number/animal_name/recorded_by_name/sample_number), `discarded` (boolean). Sort: `sort=recording_date|litres|tag_number`, `order=asc|desc` (default: recording_date desc). Joined fields: `tag_number`, `animal_name`, `recorded_by_name`
- **Milk sessions (Phase 30):** `morning` (00:00-08:59), `late_morning` (09:00-11:59), `afternoon` (12:00-17:59), `evening` (18:00-23:59), fixed for every farm and derived on the phone from the recording time (`client/src/utils/milkSession.ts`); server list `server/helpers/milkSessions.ts` (parity-tested). The column is an enum, so a new session needs a migration. Sort sessions with `sessionOrderSql()`, never by the column. The recording screen's date/time live in `composables/useMilkSessionClock.ts`: an hour after the last typed litres it moves to the clock's session, otherwise (typing, `milkStore.hasUnsaved()`, session set by hand) a notice with a switch button stays
- `GET /api/milk-records/recorders` — distinct users who recorded milk on the farm; returns `[{ id, full_name }]`
- `GET /api/milk-records/summary?date=YYYY-MM-DD` — session totals for a date
- `GET /api/milk-records/:id` — single record with joins
- `POST /api/milk-records` — create; auto-flags withdrawal; unique per cow/session/date (409 on duplicate). Optional `sample_number` (lab bottle no., free text max 20, trimmed, stored in capitals, blank → NULL; migration 045); never unique-checked: the recording screen warns when two cows in one session share one, and a sample number is only saved with litres
- `PUT /api/milk-records/:id` — update litres/discard/`sample_number` (patch: only the fields sent); owner or admin only, except a patch with only `sample_number`, which anyone with `can_record_milk` may send for any milking of the farm (labelling bottles)
- `DELETE /api/milk-records/:id` — the recorder or an admin (`can_record_milk`; same rule for sync push `delete`); hard delete + sync tombstone. On the recording screen an empty litres box removes the record (a typed `0` saves 0 L); Milk History shows a bin to the same people
- `GET /api/treatments?animal_id=X` — with medication/user names joined; `GET /api/treatments/withdrawal` — latest per cow on withdrawal; POST auto-calculates `withdrawal_end_milk`/`withdrawal_end_meat`
- `POST /api/treatments/batch` — "treat a group" (`can_log_treatments`); body `{ batch_id, treatments: [{ id?, animal_id }] (1..500), treatment_date, medications[], total_cost?, is_vet_visit?, vet_name?, notes? }`. One treatment per animal in one transaction (all-or-nothing), each with its own withdrawal dates; `total_cost` split in cents, remainder on the first animal; same `batch_id` again returns the existing batch (200, else 201); 404 if an animal or medication is missing/other farm. Returns `{ batch_id, count, treatments[] }`. `DELETE /api/treatments/batch/:batchId` — admin only; deletes the whole batch + a sync tombstone per treatment, one audit entry. `GET /api/treatments/:id` adds `batch_size` when `batch_id` is set. Treatment rows carry nullable `batch_id` (migration 043); queued offline creates send it per row through the normal create path
- `GET/POST /api/health-issues`, `PATCH /api/health-issues/:id/status`, `DELETE /api/health-issues/:id`
- `affected_teats` stored as JSON string in SQLite — always `JSON.parse()` when reading
- `GET /api/issue-types` — active only; `?all=1` for all; CRUD admin-only; DELETE blocked if `code` referenced in `health_issues`; `code` is immutable slug auto-generated from `name`
- `GET /api/breed-types` — active only; `?all=1` for all; CRUD admin-only; DELETE blocked if cows reference breed; `code` is immutable slug auto-generated from `name`
- `GET /api/breeding-events?page=N&limit=N&event_type=X` — paginated; returns `{ data: [...], total: N }` (event_type accepts comma-separated values e.g. `ai_insemination,bull_service`)
- `GET /api/breeding-events?animal_id=X` — plain array (no pagination; used by per-cow repro views)
- `POST /api/breeding-events`, `PATCH /:id` (admin), `PATCH /:id/dismiss` (any user), `DELETE /:id` (admin)
- **Breeding `event_date` is sent as UTC ISO** (`new Date(local).toISOString()`, like treatments). A timezone-less date is read in the server's timezone (UTC in prod = 2h late); such saves (old app versions' queued entries) get `_event_date_no_tz: true` in their audit `new_values` for `server/scripts/fixBreedingEventTz.ts` (Phase 20E one-off fix, `dist/scripts/` in prod)
- **Status follows the newest event; sold/dead untouched (Phase 20E):** a breeding event changes the animal's status (`STATUS_TRANSITIONS`) only if no later status-changing event exists for her (same `event_date` = applies), and never for a `sold`/`dead` animal; the calving → cow and heifer phase rules apply whatever the date. Changes are audited on the animal (`_breeding_event` in `new_values`). Server `applyStatusTransition` (write service) and client `applyEventLocally` (store) mirror each other. A delete or date edit doesn't recompute the status (admin fixes it in the animal form). Editing a positive preg check keeps its `expected_calving`/`expected_dry_off` unless the patch sets them; its prefill takes the latest insemination dated on or before the check
- `GET /api/breeding-events/upcoming` returns `{ heats, calvings, pregChecks, dryOffs, needsAttention, heifersReady }` (`heifersReady`: uncalved female cattle with a dob, never served, reaching breeding age within 30 days; items carry `ready_date`; every item also carries `muted`, true when that animal's phone alert for the type is muted: the row stays listed) — the same query (`server/services/breedingDueService.ts`, farm-local Africa/Johannesburg date) feeds the phone alerts — excludes dismissed events. **Alerts clear when a later event replaces them:** a row raises an alert only if the animal has no later event (`event_date >`) in that alert's `ALERT_CLEARED_BY` set (`server/helpers/breedingSchemas.ts`, client copy in `config/breedingEventTypes.ts`, clientParity test). The offline fallback (`deriveUpcoming` in `stores/breedingEvents.ts`) applies the same windows and rules to the cached events
- Breeding auto-dates use breed-specific timings from `breed_types` table (gestation, heat cycle, preg check, dry-off days)
- **Breeding push alerts (Phase 20D):** `GET /api/push/vapid-key`, `GET /api/push/status` (`{ configured, devices }`), `POST /api/push/subscribe` (idempotent; an endpoint is removed from every other user, so the phone follows whoever is logged in; 409 when the farm's breeding flag is off; allow-listed push-service hosts only, `PUSH_ENDPOINT_HOSTS_EXTRA` for tests; max 10 phones per user), `POST /api/push/release` (`{ endpoint }`, any logged-in user: stops alerts for that phone, used on logout), `POST /api/push/unsubscribe`, `POST /api/push/test`, `POST /api/push/shown` (`{ delivery_id }`, the receipt the service worker sends when an alert was displayed) — all `can_log_breeding`, 503 without VAPID env. `GET /api/breeding-alerts/settings` (`can_log_breeding`), `PUT /api/breeding-alerts/settings` (admin; `{ enabled, types: { heat|preg_check|dry_off|calving|overdue|heifer_ready: { enabled, days_ahead } }, send_times: ['HH:mm'], send_days: [1..7] }`, farm time, 1 = Monday). Mutes: `GET/POST/DELETE /api/breeding-alerts/mutes` and the synced entity `breedingAlertMutes` (id = uuid v5 of `${animal_id}:${alert_type}` in the namespace `MUTE_NS`, server `helpers/uuidV5.ts`, client `config/alertMutes.ts`; a re-mute clears the old sync tombstone; a pregnancy-ending breeding event (calving/abortion/negative check) clears the animal's mutes). The cron (`server/cron/breedingAlerts.ts`, compiled to `dist/cron/breedingAlerts.js`) sends each alert once per phone (`push_deliveries`, retried while the 60-minute send window is open), TTL = seconds to farm midnight, urgency high; a 404/410 from the push service deletes the subscription. UI: `PushAlertsCard` (Profile), `BreedingAlertSettings` (admin Settings), `AlertMuteToggles` (animal repro view), bell-off icon in the notifications list. Dexie v15 adds `breedingAlertMutes`.
- `GET /api/feature-flags` — returns all flags as `{ breeding, milkRecording, healthIssues, treatments, analytics }` (camelCase); DB stores snake_case keys
- `PATCH /api/feature-flags` — admin only; body `{ flagKey: bool }` (camelCase); returns updated full flags object
- `GET /api/sync/health` — no auth, returns `{ ok, timestamp }` (connectivity check)
- `POST /api/sync/push` — batch push client changes (max 100); body `{ deviceId, changes: [{ entityType, action, id, data, baseUpdatedAt? }] }`. Each change runs through the same write service as REST, in its own savepoint. `create` data carries the client-generated `id` (idempotent: re-sending a create returns the existing record); `update` data is a patch of changed fields, and `baseUpdatedAt` (the server `updated_at` the edit started from) enables clash detection — a field the server changed since then is a `conflict`. Returns `{ results: [{ id, entityType, status: applied|conflict|error, serverData?, error?, code?, retryable? }] }` in the same order as `changes`. `retryable: false` = permanent (validation/permission); a malformed single change gets `code: INVALID_CHANGE` without failing the batch; re-sending a create for a record deleted since → `code: DELETED`; delete of a missing record = `applied`. The client counts only 400-type push rejections as attempts (401/429/5xx/offline leave the queue untouched).
- `GET /api/sync/pull?since=<ISO>&full=1&windowed=1` — pull server data; returns `{ animals, medications, treatments, healthIssues, milkRecords, breedingEvents, breedTypes, issueTypes, deleted, syncedAt, fullPull? }`. JSON columns (e.g. `affected_teats`) arrive decoded. `deleted` holds soft-delete tombstones plus hard deletes from `sync_tombstones` (migration 041), bounded by `since` (strict `>`). When `since` is older than the 90-day tombstone retention the server answers with a full pull and `fullPull: true`; on any full pull the client removes local rows the server no longer has (except rows with unsent changes). Entities the user may not read are omitted. With `windowed=1` (sent by current clients; older builds get full history) every pull sends only milk records with `recording_date` in the last 90 days (UTC date, so ±1 day at the edge) and reports it as `windows: { milkRecords: { column, from } }`; on each pull the client prunes local milk rows older than `from` that have no unsent changes (screens cache REST reads via `cacheServerRows`, queue-safe), and remembers the window in `syncMeta.pullWindows`; when the server read fails, a milk recording session older than the window is read-only (entries would duplicate server records) and the screen reloads it when `isOnline` returns, so offline milk history covers about 90 days (older history is online via `GET /api/milk-records`). `syncedAt` is taken before the queries, minus 60s overlap, so a row committed during a pull is picked up by the next one.
- REST create endpoints for synced entities accept an optional client `id` (uuid) — the offline queue reuses it so a retried request never creates a duplicate. Milk records are unique per animal/session/date (409 with the existing record's `id`).
- `GET /api/users` — admin only; returns all users (sanitized, no hashes). `?active_only=1` for active users only
- `POST /api/users` — admin only; create user with `{ username, full_name, role, pin?, password?, permissions[], language }`
- `PATCH /api/users/:id` — admin only; update user fields. Cannot change own role
- `DELETE /api/users/:id` — admin only; soft-deactivates (sets `is_active: false`). Cannot deactivate self
- `GET /api/settings` — **public** (no auth); returns key-value object `{ farm_name, default_language }`
- `PATCH /api/settings` — admin only; upserts settings `{ farm_name?, default_language? }`
- `GET /api/export` — admin only; JSON dump of all tables (hashes stripped)
- `GET /api/reports/*` — admin only; all endpoints require `from` (YYYY-MM-DD), `to` (YYYY-MM-DD), optional `format` (pdf|xlsx, default pdf). Returns binary file with Content-Disposition attachment header. A report with no rows shows "No records in this period." instead of its TOTAL row.
  - `GET /api/reports/treatment-history` — all treatments with medications, costs, vet visits, linked health issues
  - `GET /api/reports/discarded-milk` — all discarded milk records with reasons
  - `GET /api/reports/medication-usage` — grouped by medication: usage count, total cost, % of treatments
  - `GET /api/reports/milk-production` — per-cow production summary with session averages
  - `GET /api/reports/milk-samples` — lab sheet: Date, Session, Tag #, Litres, Sample No.; only milkings with a `sample_number` (deleted animals left out), sorted date → session → sample no. (shorter first, so 9 before 10); summary row = total litres + sample count ("1 sample" / "N samples")
  - `GET /api/reports/breeding` — all breeding events with type breakdown
  - `GET /api/reports/herd-health` — health issues with severity, resolution time, linked treatment count
- `GET /api/audit-log` — admin only; paginated `{ data: [...], total }`. Filters: `entity_type`, `entity_id`, `user_id`, `action`, `from`, `to`
- `GET /api/farms` — super-admin only; returns farms array with `user_count`, `animal_count` stats. `?active=0|1` filter
- `GET /api/farms/:id` — super-admin only; farm detail with `users` array (sanitized)
- `POST /api/farms` — super-admin only; atomic create: farm + admin user + seed defaults (breed types, issue types, medications, feature flags, settings). Body: `{ name, code, admin_username, admin_password, admin_full_name }`. Code: uppercase alphanumeric 3-10 chars
- `PATCH /api/farms/:id` — super-admin only; update `{ name?, code?, is_active? }`. Use `{ is_active: false/true }` for deactivation/reactivation
- `DELETE /api/farms/:id` — super-admin only; **hard delete** — permanently removes farm and all tenant-scoped data in a transaction. Returns 409 if super-admin users are assigned to the farm
- `POST /api/farms/:id/enter` — super-admin only; issues 4h farm-scoped JWT for cross-farm management
- `POST /api/farms/:id/revoke-all-sessions` — super-admin only; bumps `token_version` for all farm users
- `POST /api/users/:id/revoke-sessions` — admin only; bumps individual user's `token_version`
- `GET /api/global-defaults/:type` — super-admin only; list defaults (`?all=1` for inactive too). Types: `breed-types`, `issue-types`, `medications`
- `POST /api/global-defaults/:type` — super-admin only; create default
- `PATCH /api/global-defaults/:type/:id` — super-admin only; update default
- `DELETE /api/global-defaults/:type/:id` — super-admin only; soft deactivate. With `?hard=1` and item already inactive: permanent hard delete
- `POST /api/global-defaults/:type/push` — super-admin only; push defaults to farms. Body: `{ farm_ids: 'all' | [...] }`. Returns `{ pushed, skipped, farms_affected }`
- `GET /api/farms/export` — super-admin only; cross-farm JSON dump (sensitive fields stripped)
- `GET /api/farms/stats` — super-admin only; aggregate counts `{ total_farms, active_farms, total_users, active_users, total_cows, active_cows }`
- `GET /api/auth/my-farms` — authenticated (farm-scoped JWT); returns farms the user can switch to, **filtered by farm group membership** — only returns farms in the same group as current farm. Returns `[{ id, name, code }]`
- `POST /api/auth/switch-farm/:farmId` — authenticated (farm-scoped JWT); issues new scoped JWT for target farm. **Verifies farm group membership** (target must be in same group as current farm) + creates audit log entry. Returns `{ token }`
- `GET /api/farm-groups` — super-admin only; list all farm groups with member farms. Returns `[{ id, name, created_at, updated_at, farms: [{ id, name, code, is_active }] }]`
- `POST /api/farm-groups` — super-admin only; create group. Body: `{ name, farm_ids: [...] }` (min 2 farms). Returns group with farms. 409 if any farm already in a group
- `PATCH /api/farm-groups/:id` — super-admin only; update name. Body: `{ name }`
- `DELETE /api/farm-groups/:id` — super-admin only; delete group (unlinks all farms)
- `POST /api/farm-groups/:id/farms` — super-admin only; add farms to group. Body: `{ farm_ids: [...] }`. 409 if farm already in a group
- `DELETE /api/farm-groups/:id/farms/:farmId` — super-admin only; remove farm from group. Auto-deletes group if < 2 farms remain
- `GET /api/announcements/active` — public (no auth); active non-expired announcements
- `GET /api/announcements` — super-admin only; all announcements
- `POST /api/announcements` — super-admin only; create. Body: `{ type: info|warning|maintenance, title, message?, starts_at?, expires_at? }`
- `PATCH /api/announcements/:id` — super-admin only; update
- `DELETE /api/announcements/:id` — super-admin only; soft deactivate
- `POST /api/announcements/:id/dismiss` — authenticated; dismiss for current user (idempotent)
- `GET /api/system/health` — super-admin only; operational metrics snapshot. Returns `{ node_version, uptime_seconds, memory: { rss_mb, heap_used_mb, heap_total_mb }, disk: { total_gb, used_gb, available_gb, used_pct } | null, database: { size_mb, tables: [{ name, rows, size_mb }] } | null, requests: { started_at, total, errors_4xx, errors_5xx, error_rate_5xx_pct, avg_response_ms, p95_response_ms, window_size }, recent_errors: [{ timestamp, method, path, status, message }], last_5xx_error: { at, method, path, status, message } | null, thresholds: { memory_status, disk_status, response_status, error_status } }`. Threshold values: `green` / `yellow` / `red` / `unknown`. Recent errors: last 20 5xx errors (in-memory, newest first, resets on restart). `last_5xx_error`: present when `recent_errors` is empty but a persisted error exists in `system_kv` (survives Passenger restart)

## i18n

Two locales: `en.json` and `af.json` in `client/src/i18n/`. Locale persisted to `localStorage('locale')`. All user-facing strings must have entries in both files. Keys are namespaced: `nav`, `login`, `dashboard`, `cows`, `cowForm`, `cowDetail`, `status`, `sex`, `analytics`, `common`, `sync`, `placeholder`, `featureFlags`, `users`, `settings`, `audit`, `profile`, `superAdmin`, `systemHealth`.

## Frontend Component Architecture (Atomic Design)

All frontend components live under `client/src/components/` in atomic tiers:

| Tier          | Path                    | Contents                                                                                                                                                                               |
| ------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **atoms**     | `components/atoms/`     | SyncIndicator — purely visual, no children                                                                                                                                             |
| **molecules** | `components/molecules/` | TeatSelector, AnimalSearchDropdown, **ChipMultiSelect** (one row of toggle chips), **ConfirmDialog**, **DateInput**, **DateTimeInput**, MedicationFormFields, MedicationQuickAddDialog |
| **organisms** | `components/organisms/` | AppHeader, BottomNav, AnimalCard, **AnimalGroupPicker** (group chips + tick list, `v-model` = animal ids; logic in `composables/useAnimalGroupFilter.ts`)                              |
| **views**     | `src/views/`            | Full pages — never import from `components/` root                                                                                                                                      |

**Rules:**

- Always import from the correct tier path (e.g. `../components/organisms/AppHeader.vue`)
- Never place components in the flat `components/` root — always use a tier subfolder
- New components must be assigned to the lowest fitting tier
- **Reuse before building:** before writing new UI, check `components/` tiers and the global classes in `client/src/style.css` (e.g. `.btn-icon`, `.chip`, `.badge`, `.card`) and use what exists — never re-create an existing style/component under a new name; override only size/colour in scoped CSS. When the same markup or styling is needed in a second place, extract it into a shared component (lowest fitting tier) or a global class instead of copying it
- **Every delete action** must use `ConfirmDialog` (`molecules/ConfirmDialog.vue`) — never inline a delete dialog
  - Props: `:show`, `:message`, `:confirm-label`, `:cancel-label`, `:loading`; emits `@confirm`, `@cancel`
- Display issue types via `issueTypesStore.getByCode(code)?.name|emoji` — never i18n keys
- Milk withdrawal badge: always guard with `if (animal.value?.sex === 'male') return false`
- **Date fields** use `DateInput` (`molecules/DateInput.vue`) — never a native `type="date"`; date+time fields use `DateTimeInput` (v-model local `YYYY-MM-DDTHH:mm`, `min`/`max` the same format) — never `type="datetime-local"`. It always shows dd/mm/yyyy and keeps ISO `YYYY-MM-DD` in `v-model` (`''` while incomplete/invalid); props `min`, `max`, `required`, `disabled`, `id`; emits `change`. Display dates with `formatDate()`/`formatDateTime()` from `utils/format.ts` (day first on every locale), never bare `toLocaleDateString()`

**Action buttons in detail views:**

- Use `.actions-section` flex container + `.action-btn` class
- Mobile: `flex: 1 1 100%` (stacked, full width)
- Desktop ≥600px: `flex: 0 1 auto; width: auto` (side by side, auto width)

## Design System

CSS custom properties defined in `client/src/style.css`:

- Colors: primary `#2D6A4F`, danger `#D62828`, warning `#E07C24`, bg `#F4F1EC`, surface `#FFFFFF`, border `#E5E0D8`
- Fonts: DM Sans (body), JetBrains Mono (numbers/tags/badges)
- Border radius: 12px default, 8px small, 16px large
- Global utility classes: `.btn-primary`, `.btn-secondary`, `.btn-danger`, `.card`, `.badge`, `.badge-{status}`, `.form-group`, `.form-input`, `.page`, `.fab`, `.spinner`, `.empty-state`, `.mono`
- Note: `.btn-*` classes all have `width: 100%` by default — override with `.btn-sm-pill` or scoped `width: auto`
- **Filter chips:** `.filter-chips` (scrollable row) + `.chip` + `.chip-count` are global. Direct children of `.page-content` get full-bleed scroll (negative margins extend to viewport edges). Use `.filter-chips-wrap` for wrapping (non-scrolling) chip rows inside panels.

## Project Phases

Master plan in `PLAN.md`. Feature sub-plans in `plans/` folder. See `MEMORY.md` for current phase status — always check before starting work.

### Sub-Plan Workflow

When the user says "make this a feature sub-plan" (or similar):

1. Create `plans/<feature-name>.md` with detailed implementation steps
2. Add a `> Sub-plan: [plans/<feature-name>.md](plans/<feature-name>.md)` link under the relevant phase in `PLAN.md`
3. Track sub-phase progress in `MEMORY.md` as work proceeds
4. When complete, mark the sub-plan link in `PLAN.md` with `(COMPLETE)`

Sub-plans live in `plans/` — check `MEMORY.md` for full list and completion status.

## Environment

Copy `.env.example` to `.env`. Key vars: `JWT_SECRET` (required in production), `DB_PATH` (SQLite file, default `./dev.sqlite3`), `PORT` (default 3000). Production uses `DB_HOST/PORT/USER/PASSWORD/NAME` for MySQL.

## Agent Efficiency Guidelines

These rules help keep token usage low while maintaining quality output:

**Before writing code:**

- Read `MEMORY.md` first — it has phase status, file map, and conventions that prevent redundant exploration
- Use targeted `Glob`/`Grep` with specific patterns — don't broad-search
- When the plan says "follow pattern from X file", read X once and replicate — don't explore alternatives
- Check if a reference file is listed in MEMORY.md before searching for it

**While writing code:**

- Follow conventions in MEMORY.md `Code Conventions` section — write clean code the first time
- Batch related edits to the same file into one Edit call where possible
- Don't read files you've already read in the same conversation unless they were modified
- For new route files: copy structure from closest existing route (see `Pattern Reference Files` in MEMORY.md)

**After writing code:**

- Self-review: check for redundant DB queries, duplicated patterns, top-level schema placement
- Run a quick verification (inline `node -e` test) rather than starting the full dev server
- Update MEMORY.md phase status when completing a plan phase
- Keep CLAUDE.md API docs current when adding/changing endpoints

**What NOT to do:**

- Don't re-explore completed phases — trust MEMORY.md status
- Don't read the master plan file unless specifically working on phase planning
- Don't load skills unless the task directly matches (e.g., don't load `express-patterns` for a frontend-only change)
- Don't use Task/subagents for single-file searches — use Glob/Grep directly
