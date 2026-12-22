# Phase 26: Weak Signal: Show Saved Data First, Don't Wait on a Bad Connection

> Status: COMPLETE. All slices deployed; 26.4 + 26.5 on 2026-12-22 (main d8ae0c93). Audited 2026-12-17 (PASS WITH CHANGES, applied). 26.0 (fonts), 26.1 (weak state, saves kept at once) and 26.2 (milk screen + herd from the phone first) are deployed. 26.3 (all other screens) is deployed and 26.T (test harness) is on main. Next: 26.4. Every slice runs the sub-agent pipeline below (builder → reviewer → tester, gates A-G).

## Why

Found at the Angora dairy, 2026-12-17: the milking shed has a weak, dropping signal. On a laptop with the app installed:

1. With the internet "switched off" the app stayed on a loading screen.
2. On the weak signal everything was slow.

Reproduced on the production build with a headless browser (script below):

- **Really offline** (no network at all): the app opens in ~50 ms. The offline design works: a request fails at once and every store falls back to IndexedDB.
- **Weak signal / connected without data** (Wi-Fi or hotspot up, nothing gets through; `navigator.onLine` stays `true`): requests don't fail, they **hang**. Two things then hold the farmer up:
  - **Fonts (fixed in 26.0):** `style.css` started with `@import url('https://fonts.googleapis.com/…')`. That stylesheet blocks the first paint, so the screen stayed blank (>20 s in the test, never painted). This was the "just loads".
  - **Server first, then the phone (26.1–26.4):** every store asks the server first and only reads IndexedDB after the request fails, which on a hanging connection is the axios `timeout: 15000` (`client/src/services/api.ts:8`). Each screen waits up to 15 s before showing data the phone already has. Saves wait too: `writeThrough` (`client/src/services/offlineWrite.ts`) calls REST first and queues only after the failure.
- **Connection state flaps:** `syncManager` sets `isOnline = false` on a timeout, but the 30 s poll sets it back to `true` as soon as one tiny `GET /api/sync/health` gets through, then starts a full `sync()` (push + pull) on the same weak link, which times out again (pull of 90 days of milk at a 15 s timeout).
- **Install may be incomplete:** the service worker precaches ~154 files (1.8 MB) on first visit. If that first visit is on the weak signal the install can fail and the device has no offline copy. Nothing tells the farmer whether the app is "ready offline" (`offlineReady` from `useRegisterSW` is unused).

## What changes for the farmer

- The app opens at once, signal or not (26.0).
- Every screen shows what the phone already has **straight away**; fresh data from the server replaces it quietly when it arrives. No screen waits 15 s.
- A save on a weak signal is kept on the phone at once (sync queue) instead of spinning; it is sent when the signal is good.
- The sync dot in the header shows "weak signal" (tap it for "showing saved data") instead of errors while the connection is bad.
- Once the app and the farm's data are both on the phone: a short "you can now work without signal" message, once. The sync panel always shows whether the phone is ready.

## Facts checked against the code (2026-12-17)

- Startup does not wait on the network: `authStore.hydrate()` (`client/src/stores/auth.ts:51`) reads IndexedDB/localStorage; `refreshToken`, `fetchFlags`, species `fetchAll` are fire-and-forget. Router guard (`client/src/router/index.ts:453`) only awaits `hydrate()`.
- SW: `generateSW`, `NavigationRoute` → precached `index.html`; no runtime caching of `/api` (on purpose, see CLAUDE.md). `sw-custom.js` claims clients on activate.
- Network-first reads (server, then IndexedDB on error), in stores: `animals.ts` (114, 124, 185; full loads already have `opts.cacheFirst`, Phase 24, used by `MilkRecordingView` and `AnimalGroupPicker`), `breedTypes.ts` (94, 108), `breedingEvents.ts` (249, 296 upcoming, offline `deriveUpcoming`), `featureFlags.ts` (49), `healthIssues.ts` (23, 41, 122, 140), `issueTypes.ts` (24), `medications.ts` (19), `milkRecords.ts` (128, 176, 399), `species.ts` (74), `treatments.ts` (27, 45 withdrawal, 303).
- Views calling `api.get` directly that matter on a farm: `DashboardView.vue` (herd summary, open issues, withdrawal: `Promise.allSettled`, so the cards wait for the slowest), `MilkHistoryView.vue`, `LogBreedingView.vue`, `components/molecules/AnimalSearchDropdown.vue`, `AnnouncementBanner.vue`. Admin/super-admin views stay online-only (out of scope).
- `isOfflineError(err)` = `!navigator.onLine || ECONNABORTED || !err.response` (`syncManager.ts:780`). Poll every 30 s (`startPolling`, :706), visibility sync debounced 30 s.
- `writeThrough` decides REST vs queue; creates are idempotent by client id, so queueing without trying REST is safe.

## Design (fixed: slices build against this)

### Decisions (answered 2026-12-17)

1. **Retry wait:** after a failed request the connection is `weak` for 2 min (`WEAK_HOLD_MS = 120_000`); back to `online` only after two health probes in a row answer within 4 s. **Sync now** (SyncPanel button) always tries, whatever the state.
2. **Where the farmer sees it:** only in the header sync indicator (`components/atoms/SyncIndicator.vue`): a new `weak` state; tapping it opens SyncPanel, which explains ("Weak signal: showing saved data, changes are kept on this phone"). No bar on every screen.
3. **Weak counts as offline:** `isOnline` becomes `connection === 'online'`, so every existing offline behaviour (milk screen calm note and read-only old sessions, push alert buttons greyed out, sync status) applies to a weak signal too.

### Connection state

- `syncManager` exports `connection: Ref<'online' | 'weak' | 'offline'>`; `isOnline` stays exported as a `computed(() => connection.value === 'online')` (callers: `stores/sync.ts`, `MilkRecordingView.vue` watch, `PushAlertsCard.vue`; read-only for them).
  - `offline`: `navigator.onLine === false` (`offline` event).
  - `weak`: `isOfflineError(err)` while `navigator.onLine` is true (timeout, no response). Set by every place that already sets `isOnline = false` (push, pull, poll) and by `readLocalFirst`/`writeThrough`.
  - `online`: two probes in a row (`GET /sync/health`, `timeout: 4000`) after `WEAK_HOLD_MS`; or the browser `online` event when the last state was `offline`.
- While not `online`: the 30 s poll only probes; no automatic `sync()`. `syncNow()` (manual) always runs `sync()` and, if it succeeds, sets `online`.
- `stores/sync.ts` status gains `weak` / `weak-pending`; `SyncIndicator` shows it (new colour/label), SyncPanel line `sync.weakSignal`.
- **Timeouts are per request, never a new global default.** `api.ts` keeps `timeout: 15000` (reports `ReportsView.vue:113` and export `SettingsView.vue:250` need it). `readLocalFirst` passes `timeout: READ_TIMEOUT_MS = 8000`; `writeThrough*` passes `WRITE_TIMEOUT_MS = 8000` through the `request` callback (`request({ timeout })`); pull/push in `syncManager` pass `60_000`.

### Saves on a weak signal

- `writeThrough`, `writeThroughBatch`, `writeThroughCreateBatch`, `offlineCrud`: when `connection !== 'online'` → queue at once, no REST attempt. When online: REST with the 8 s timeout; a timeout queues as today.
- Safe because: creates are idempotent by client id; a replayed update that already landed comes back as a STALE conflict, which `applyResult` already drops silently when the server holds the farmer's values (`alreadyApplied`, `syncManager.ts` ~:324). `writeThroughCreateBatch.maybeOnServer` keeps its meaning (false when no request was sent).
- Milk recording: a queued save shows the existing "saved on phone" state at once, not a spinner.
- Login (`auth.login`/`loginPin`): when not `online`, try `tryOfflineLogin()` first (same user's cached session only), otherwise the server with the 8 s timeout. Today a login on a weak signal waits the full 15 s before the offline fallback.

### Local first reads

- New `client/src/services/offlineRead.ts`: `readLocalFirst({ local, remote, apply })`:
  1. `local()` from IndexedDB → `apply(rows, { fromCache: true })` at once if it returned anything.
  2. If `connection === 'online'`: `remote({ timeout: 8000 })` → caller caches → `apply(rows, { fromCache: false })`. A failure sets `weak`/`offline` and keeps the local answer. A sequence number drops an answer that arrives after a newer call (as `animals.fetchSeq`).
  3. Local empty and remote not tried or failed → the store's error/empty state as today.
- **Milk session (`milkRecords.fetchSession`, ~:128) is the delicate one.** Records shown from the phone may be typed over before the server answers. When the server rows arrive: add rows for cows not yet in `records`; for a cow already there, replace only if that cow has no pending debounce save and no queued change (`hasPending`); never clear `records`. The "older than the kept window → read-only" rule (`offlineWindowFrom`) is decided before step 1 from the date alone, not from a server failure.
- Herd: `animals.fetchAll` full loads use `cacheFirst` by default (Phase 24 mechanism). Filtered/paged herd list: local page (`utils/animalListFilter.ts`) first, server page replaces it; keep the scroll position.
- **Health issues list has no offline fallback today** (`healthIssues.fetchAll` ~:118 throws). Add `utils/healthIssueListFilter.ts` (status, severity, issue type, animal, search on tag/name, sort observed_at desc, page/limit) with tests, same shape as `animalListFilter`.
- Reference lists (breed/issue types, medications, species, feature flags): cache first always (they already fall back to Dexie).
- Dashboard: counts from IndexedDB first, server numbers replace them; each card still behind its own permission (herd card only with `can_view_analytics`, issues with `can_log_issues`, withdrawal with `can_log_treatments`, read-mirrors-write).
- Out of scope (online only, unchanged): issue comments, `GET /breeding-events/:id` edit load (falls back to Dexie already?: check in slice), Milk History server pages older than the 90-day window, all admin and super-admin views.

### Offline-ready

_Rewritten 2026-12-20 (the first version called the phone ready when only the app itself was saved)._

- **Ready = two things on this phone:** (1) the app is saved: the service worker registration has an `active` worker (it only gets there when every file was stored); (2) the first download of **this farm** finished: `lastPullTimestamp` in the open farm database. Feature flags and species are not waited for: they have safe fallbacks.
- **Worked out from the phone's state, not from the plugin's `offlineReady` event.** That event fires once, at install, usually on the login screen and before any data is there; a phone closed halfway would never get the message.
- **Strict check:** `phoneFinishedPull()` answers yes when it cannot read the database (right for lists, wrong here). Ready uses its own check: cannot read = not ready. `lastSyncTime` is not used as proof either: it keeps the previous farm's time after a switch. It is only a signal to check again.
- **Message:** the app's toast (type success, 8 s), once per worker per farm on this phone, remembered in `localStorage` (logout deletes the farm database, so the mark cannot live there). Marked when it shows, not before.
- **It waits** while: nobody is logged in or no farm is open, a form screen is open (`meta.form`, which includes the milk screen), the Update banner shows (the update reloads the page and would swallow it), or the app is in the background. It shows on the next moment none of these hold. Never for a super admin looking into a farm.
- **SyncPanel** always tells the truth for the farm open now: ready / not ready yet. No "shown once" rule there.

## How each slice is built: sub-agent pipeline

Every slice (26.T to 26.5) runs the same pipeline. One **orchestrator** session drives it and spawns the agents; the agents do the work. Nothing reaches `main` until every gate is green and the user says ship.

```
orchestrator ─▶ BUILDER ─▶ REVIEWER ─┐
     ▲              ▲                │ findings (critical/important)
     │              └────────────────┘ max 3 fix rounds, then ask the user
     │
     └─ all review findings closed ─▶ TESTER (gates A-F) ─┐
                                          ▲               │ failures
                                          └── BUILDER fix ┘ (then REVIEWER re-checks the fix)
     all gates green ─▶ orchestrator asks the user ─▶ SHIP (gate G)
```

### Roles

| Role         | Agent (`subagent_type`)                                                                                                                         | May edit                                                                                                 | Job                                                                                                                                                                                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Orchestrator | the main session                                                                                                                                | plan board/log, reports folder                                                                           | Sets up the worktree, claims the slice, writes each agent's prompt (slice text + Design + Decisions + previous reports), reads reports, decides the next step, commits, asks the user before shipping. Writes no feature code itself.                                                |
| Builder      | `builder`                                                                                                                                       | only the slice's **Owns** files + their tests                                                            | Implements the slice exactly as the Design says; writes the unit tests listed; runs gates A + B itself before handing over; commits on the slice branch. Never changes the Design: a Design problem is reported back, the orchestrator decides.                                      |
| Reviewer     | `auditor` (diff mode) on `git diff origin/main...HEAD`; plus `security` when a slice touches auth/login, CSP or the service worker (26.1, 26.4) | nothing (read-only)                                                                                      | Checks the diff against the plan's Design/Decisions, CLAUDE.md rules (write path, i18n en+af, atomic tiers, ConfirmDialog, DateInput, `resolveError`) and the risk list below. Every finding has severity (critical / important / minor), file:line and a concrete failure scenario. |
| Tester       | `general-purpose` (needs Bash + Docker)                                                                                                         | test files and test harness only (`docker/prod-e2e/**`, `scripts/prod-e2e.js`, `e2e/**`), never app code | Runs gates A-F in a clean state, writes a regression test for every bug found (it must fail before the fix), reports pass/fail per gate with numbers.                                                                                                                                |

### Reports (audit trail)

Each agent writes its report to `plans/phase-26-reports/<slice>-<role>-<round>.md` (e.g. `26.1-reviewer-1.md`) and returns a 5-line summary to the orchestrator. Reports are committed with the slice. A report lists: what was checked, findings / gate results, what is still open.

### Gates (the tester runs all; a slice ships only with all green)

| Gate                                            | What                                                                                                                                                                                                                                                                                                                                                                                                                | Command                                                                                                                                                | Pass means                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A Static                                        | lint, dead code, format, both type checks                                                                                                                                                                                                                                                                                                                                                                           | `npm run lint`, `npm run knip`, `npx prettier --check <changed files>`, `npm run typecheck`, `npm --prefix client run typecheck`                       | 0 errors, no new knip findings                                                                                                                               |
| B Unit                                          | backend + frontend suites                                                                                                                                                                                                                                                                                                                                                                                           | `npm test`, `cd client && npm run test:run`                                                                                                            | all pass, new tests included                                                                                                                                 |
| C Production database                           | backend suite on MariaDB 11.4, TZ=UTC (the production engine)                                                                                                                                                                                                                                                                                                                                                       | `npm run test:mysql` (docker command in `scripts/test-mysql.js`)                                                                                       | all pass                                                                                                                                                     |
| D Production stack, network profiles            | `npm run test:prod-e2e` (built in 26.T): Docker MariaDB + the compiled server (`dist/`) with `NODE_ENV=production` serving the built `client/dist`, real CSP, seeded farm; Playwright at phone size through 5 network profiles: **good**, **offline** (`setOffline`), **hanging** (`/api` never answers), **slow** (CDP throttling 2 s latency, 20 kbit/s), **flapping** (good/hanging every 5-20 s, seeded random) | the slice's targets (below) met in every profile; no console errors, no CSP violations                                                                 |
| E Data truth                                    | inside gate D, after every scenario: query MariaDB directly                                                                                                                                                                                                                                                                                                                                                         | (part of D)                                                                                                                                            | every save made on the phone is on the server **exactly once** (no duplicates, no losses), queue empty after recovery, no unexpected rows in `syncConflicts` |
| F Regression                                    | existing end-to-end tests + a smoke run of the main screens                                                                                                                                                                                                                                                                                                                                                         | `npm run test:push-e2e`; `npm run test:prod-e2e -- --smoke` (login, dashboard, herd, milk, breeding, health, treatments, settings, profile, analytics) | all pass, screenshots saved to `plans/phase-26-reports/screens/<slice>/` for the reviewer                                                                    |
| G Ship (orchestrator, after the user says ship) | merge to `main`, rebuild `client/dist`, re-run A+B on the merge result, push, `gh run watch`, live checks                                                                                                                                                                                                                                                                                                           | see "Shipping"                                                                                                                                         | live `index-*.js` hash = built hash, `/api/sync/health` ok, live login page loads without console errors                                                     |

### Risk list the reviewer and tester always check

1. A save is lost or duplicated (gate E), especially: weak → online flip mid-save, a timed-out request that did reach the server, two saves of the same cow while weak.
2. A value typed on screen is overwritten by a late server answer (milk screen, 26.2).
3. A screen shows another farm's or another user's cached data (IndexedDB is per farm; shared phones).
4. Something waits on the network that should not (any request without the short timeout on a farmer screen).
5. Slow admin features still work (reports PDF/Excel, export: still 15 s timeout).
6. The app recovers by itself: after the network returns, the queue empties and fresh data arrives without a reload.
7. Old app versions in the field keep working against the new server (no API changes are planned; flag any).

### Fix loop rules

- Reviewer critical/important finding or tester failure → back to the builder with the report. The builder fixes, adds/updates the test, re-runs A+B. The reviewer re-checks only the fix; the tester re-runs every gate.
- Minor findings: fixed if cheap, otherwise listed in the Progress Log as follow-ups.
- After 3 rounds on the same problem the orchestrator stops and asks the user.
- A finding that needs a Design change goes to the user, never decided by an agent.

### Shipping (gate G)

1. Orchestrator asks the user. On yes: rebase the slice branch on `origin/main`, rebuild `client/dist`, re-run A + B.
2. Push to `main` (fast-forward), `gh run watch <id> --exit-status`.
3. Live checks: hash match, health, login page without console errors.
4. Rollback if a live check fails: `git revert <sha>` + push (deploy is a tarball, the revert redeploys), then report.
5. Board: `DEPLOYED (<sha>, date)`; memory `project_weak_signal.md` updated.

## Agent Protocol

1. The orchestrator claims a slice: Status `IN PROGRESS (<session>, date)`, committed alone.
2. Work happens in a worktree from `origin/main` (`../myherder.worktrees/phase-26`, branch `phase-26-<slice>`), with `node_modules` and `client/node_modules` junctioned from the main folder. Git hooks don't run there: gates A-F are the hooks.
3. Agents edit only their role's paths; the builder only the slice's **Owns** files.
4. Commit only owned paths (`git add <paths>`, never `git add -A`); `client/dist` with `git add -f` when shipping.
5. Status `DONE (<sha>)` when gates A-F are green; `DEPLOYED (<sha>)` after gate G. Add a Progress Log line each time.

**Never touch** while their phases are in flight: Phase 25 (`plans/dismiss-upcoming-alerts.md`, server breeding files, `stores/breedingEvents.ts` dismiss code), Phase 27 (settings follow-through), Phase 28 (edit issues/treatments: `stores/healthIssues.ts` and `stores/treatments.ts` write code; 26.3 touches only their read functions and must coordinate). Phase 24 is merged (2026-12-17).

## Progress Board

| Slice | What                                                                                        | Depends on            | Can run alongside                              | Status                                         |
| ----- | ------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------- | ---------------------------------------------- |
| 26.0  | Fonts shipped with the app, Google removed from CSP                                         | -                     | all                                            | DONE + DEPLOYED (85c49b80 on main, 2026-12-17) |
| 26.T  | Test harness: production stack in Docker + network profiles + data-truth checks             | 26.0                  | 26.4                                           | DONE (9ad55e55; on main 2026-12-20)            |
| 26.1  | Weak-signal check script + connection state + saves and login kept at once                  | 26.0, Phase 24 merged | 26.4                                           | DONE + DEPLOYED (1469c31f on main, 2026-12-17) |
| 26.2  | Milk screen + herd: saved data first                                                        | 26.1                  | 26.4                                           | DEPLOYED (dfd56d5a, 2026-12-18)                |
| 26.3  | Other screens: health list offline filter, treatments, breeding, reference lists, dashboard | 26.1                  | 26.4 (not 26.2: shared `offlineRead.ts` tests) | DEPLOYED (6da938d9, 2026-12-20)                |
| 26.4  | Offline-ready toast + SyncPanel line                                                        | -                     | 26.1, 26.2, 26.3                               | DEPLOYED (d8ae0c93, 2026-12-22)                |
| 26.5  | Docs (offline-sync.md, help topic, MEMORY)                                                  | 26.1-26.4             | -                                              | DEPLOYED (d8ae0c93, 2026-12-22)                |

## Slices

### 26.0 Fonts (DEPLOYED)

**Owns:** `knip.json`, `client/src/style.css` (font imports), `client/vite.config.js` (globPatterns `woff2`), `client/package.json` + lock (`@fontsource/dm-sans`, `@fontsource/jetbrains-mono`), `server/app.ts` (CSP `styleSrc`/`fontSrc` without Google).

- [x] Latin subset, weights DM Sans 300-700, JetBrains Mono 400/600; 7 woff2 precached
- [x] Weak-signal test: page painted in ~0.5 s with Google hanging (was never); offline ~50 ms; DM Sans loaded
- [x] knip: the two packages are imported from CSS only, so they are in `ignoreDependencies` (`knip.json`)
- [x] Commit (85c49b80, branch `fix/self-hosted-fonts`)

**Commit:** `fix(pwa): ship fonts with the app so a weak signal can't block the first paint`

### 26.T Test harness (production stack in Docker)

_Rewritten 2026-12-18 against 4229ed39 (main a0d40fdf plus plan notes). Written originally to be built before 26.1; 26.1, 26.2 and 26.2b have shipped since, proven with `npm run test:weak-signal`. The baseline therefore measures today's main: the milk screen and herd are already phone-first, the 26.3 screens are not._

**Owns:** `docker/prod-e2e/` (`docker-compose.yml`, `Dockerfile`), `scripts/prod-e2e.js`, `e2e/` (scenarios + helpers, CommonJS), `scripts/weak-signal-check.cjs` (only: export its helpers and scenarios, run only when started directly, take login and time zone as arguments; its checks stay the same), `package.json` script `test:prod-e2e`, `.gitignore` (build dir, screenshots), `knip.json` if needed, `plans/phase-26-reports/26.T-*.md`.

No app or server changes. An app bug the harness finds is reported, not fixed here.

**Stack:** pattern of `scripts/push-e2e.js` + `docker/push-e2e/` (server compiled with `tsc`, Linux image with production dependencies only, MariaDB 11.4 non-strict, TZ=UTC, random host ports, `down -v --rmi local` at the end). Differences:

- Node 24 image: CI and the live server run 24 (push-e2e uses 22).
- The image gets what the deploy tarball ships (`dist`, `client/dist`, `server/migrations`, `knexfile.js`, ...) and migrates inside the container with `npx knex migrate:latest --env production`, like the deploy.
- The client is built fresh from the source (~15 s) into the ignored build folder, so the tracked `client/dist` is never touched. `--dist <folder>` tests a ready build instead (the exact committed one, or a deliberately broken one).
- `LOGIN_RATE_LIMIT_MAX` raised: production allows 10 logins per 15 minutes per address, and the harness logs in more often than that.
- No fake push service.

**Seed:** one farm, test data only: an admin, a PIN worker (milk, health, treatment and breeding permissions; no analytics), ~150 animals incl. sold and dead, 30 days of milk up to yesterday in the sessions `morning`, `late_morning` and `afternoon` (migration 046), open issues, a cow on withdrawal, upcoming breeding events. Today has no milk, so every row of today comes from the test.

**Steps:**

- [x] `npm run test:prod-e2e`: stack up, migrate, seed, run, tear down, also on failure and Ctrl+C. Flags: `--smoke`, `--slice <id>`, `--profile <name>`, `--keep` (leave the stack up) and `--down` (remove a kept one), `--dist <folder>`. Server log printed when a run aborts. Only its own compose project is ever removed. (Teardown on Ctrl+C is built but not proven: it could not be tested on Windows.)
- [x] Browser: Chromium, 412×915, service worker on, time zone Africa/Johannesburg (the server stays on UTC, as live).
- [x] Network profiles: **good**; **offline** (`setOffline`); **hanging** (`/api` held, never answered); **slow** (CDP, 2000 ms latency, 20 kbit/s); **flapping** (good/hanging every 5-20 s, seeded random, seed printed). Interception on the browser context, not the page: only that also sees requests the service worker makes.
- [x] Reused from `weak-signal-check.cjs`: `session`, `saveMilk`, `litresOf`, `idb`, `drained`, `timed`, `openFresh` and the nine scenarios. `--slice 26.1` (main, offline, reload, syncnow, late, flapping) and `--slice 26.2` (open, merge, restart) run them on the Docker stack. New helpers: PIN login, `dbRows` (mysql2), problem collector.
- [x] Problem collector, fails the run on: page errors, CSP violations, any request to another host, console errors. On bad profiles only failed `/api` requests are allowed; on **good** nothing is.
- [x] Smoke (gate F), good profile: login (admin password, worker PIN), dashboard, herd, milk, breeding, health, treatments, settings, profile, analytics: each shows its seeded data, not just a page; one milking saved and checked in MariaDB. Screenshots go to `plans/phase-26-reports/screens/<slice>/` (ignored by git).
- [x] Data truth (gate E), read from MariaDB:
  - the worker records 10 cows under **flapping**, the network returns: exactly 10 new rows with the right litres, date and session, queue empty, no conflicts
  - the same cow milked in `morning` and `late_morning` while offline: two rows, each with its own session. MariaDB in non-strict mode stores an unknown session as an empty value without an error, so SQLite can't prove this
- [x] Session changes at 09:00, 12:00, 18:00 and midnight: a milk scenario that would run across one waits until it has passed (a reload after it would open the next session and fail for no reason).
- [x] Baseline (`26.T-baseline.md`): time until the screen shows the phone's data, per screen and profile, opened while the app still thinks the signal is good; plus hanging once more with the weak state already known (what the farmer sits in most of the time). Screens: milk, herd, dashboard, health issues, withdrawal, breeding hub, breeding notifications, animal detail, treatments per cow, milk history. "Never" is a valid result (the dashboard counts and the health list have no offline fallback).
- [x] Limits: milk and herd (26.2) must show in < 1 s on every profile, or the run fails. The 26.3 screens are measured and listed, not failed; 26.3 switches their limit on.

**Verify (observable):**

- `npm run test:prod-e2e -- --smoke` green on current main; afterwards no containers, volumes, networks or images of the project are left (the downloaded `mariadb:11.4` and `node:24-slim` base images and Docker's build cache stay).
- The baseline lists all screens and profiles.
- Two deliberate breaks fail the run: a build with the Google font put back, and a milking removed from MariaDB before the data check.
- `npm run test:weak-signal` still passes all its checks.

**Commit:** `test(e2e): production stack in Docker with weak-signal network profiles`

### 26.1 Connection state + saves kept at once (first slice the farmer feels)

**Owns:** `e2e/` scenarios for this slice, `client/src/services/syncManager.ts` (connectivity section, `isOfflineError`, pull/push timeouts), `client/src/stores/sync.ts`, `client/src/components/atoms/SyncIndicator.vue`, `client/src/components/molecules/SyncPanel.vue` (weak line), `client/src/services/offlineWrite.ts`, `client/src/services/offlineCrud.ts`, `client/src/stores/auth.ts` (login order only), i18n `sync.weakSignal*` (en + af), tests `client/src/tests/connection.test.ts`, `offlineWrite` and `auth` store tests.

- [x] `scripts/weak-signal-check.cjs` (Playwright, already a devDependency): starts the real server on a copied, migrated dev DB, logs in, lets the SW install and the first sync finish, then makes every `/api/*` request hang (`page.route`, never fulfilled) and measures. Prints a pass/fail table. Base it on the session's scratchpad scripts (`offline-test.cjs`, `app-smoke.cjs`).
- [x] `connection` ref, `isOnline` computed, `WEAK_HOLD_MS`, two-probe recovery, `syncNow` always tries
- [x] No auto `sync()` while not online; pull/push 60 s timeout
- [x] Indicator + SyncPanel weak state (en/af)
- [x] Saves: queue at once when not online; 8 s write timeout when online
- [x] Login: offline login first when not online
- [x] Tests: timeout → weak; one probe ok → still weak; two → online; `offline` event → offline; manual sync tries while weak; weak → save queued without an API call; online timeout → queued with the same id; login while weak uses the cached session without a request

**Notes (built 2026-12-17):**

- The check builds a fresh migrated + seeded database instead of copying `dev.sqlite3` (the dev DB had drifted: `breeding_alert_mutes` missing although migration 044 is recorded, so every full pull answered 500). `WEAK_SIGNAL_DB=<file>` still tests a migrated copy of a given database. It picks a free port (a leftover dev server held 3099) and runs the server as one process.
- The 8 s write limit is enforced inside `writeThrough*` (the request is given up even when the store's `request` callback ignores the `{ timeout }` it is passed). Every store callback forwards the `{ timeout, signal }` config to axios (review fix), so a request past 8 s is cancelled, not left running.
- Every request without an answer marks the connection weak (response interceptor registered by `syncManager.init`), so screens still reading server-first (until 26.2/26.3) also flip it.
- Weak-signal check, before → after: first save after the signal drops 15.2 s → 8.0 s; every later save 15.2 s → 0.36 s; header showed "Syncing..." → "Weak signal (1 on this phone)"; queue reached the server 7 s → 118 s after the signal came back (by design: 2 min weak hold, then two probes).
- Offline login still doesn't check the password/PIN (as before); it is now limited to the user who owns the saved session, on the same farm code.

**Review fixes (2026-12-17, Opus auditor: NEEDS FIXES → fixed):**

- A save given up at 8 s may still reach the server. Such queue entries are marked `sent`; a later edit or delete of that record queues after them (never folded or dropped), and a push keeps queue order with one change per record (it stops before a record's second change; the next round goes right after the answer, rebased on the version the server saved). The browser check caught the first version of this fix letting a retyped milking's new create overtake the delete of the late one (server ended with none). Before: clearing and retyping a late-landing milking lost the correction (server kept the first value, a DUPLICATE clash showed).
- A push with no answer skips the pull (no 2 more minutes of "Syncing…"); a flapping link goes back to weak after one failed sync.
- Logout, exit farm and switch farm don't push when not online (they waited up to 60 s).
- Slow reports and exports (`noConnectionCheck: true`) never mark the link weak.
- The weak hold survives a reload (`localStorage.weak_since`); no hold timer, probe or sync runs after logout.
- Offline login also checks the farm code (kept current on switch farm).
- Second Opus review (SHIP WITH NOTES, no regression) → also fixed: the service worker push follows the same order rules and marks unanswered entries `sent`; an entry cut off mid-push (reload) is never folded into; a refused change holds back only its own record (was: the whole queue for ~2.5 min); queue order by `autoId` not the phone clock; group-treatment undo treats `sent` creates as maybe on the server. Left for 26.2: after round 1 applies a sent create, the phone may briefly show the server's older value until the queued correction is sent (nothing lost).
- `npm run test:weak-signal` now runs six scenarios (main, offline, reload, syncnow, late, flapping), lets held requests die instead of answering them (so only the queue can deliver), cleans up on failure, and checks the server ends with exactly one milking per cow with the litres typed last.

_26.1 was built and shipped before 26.T existed: its proof is `npm run test:weak-signal` (6 browser scenarios on the real server, SQLite and MariaDB) instead of gates D-F on the Docker stack; its e2e scenarios move into 26.T._

**Verify (observable, gates A-F):** under hanging, slow and flapping: a milk save shows saved-on-phone in < 1 s; PIN login with a cached session < 1 s; the header shows weak signal; after the network returns the queue empties within 2.5 min and MariaDB holds every save exactly once. Reports PDF still downloads under good network. Security review of the login change.

**Commit:** `feat(sync): a weak signal counts as offline: saves are kept on the phone at once`

### 26.2 Milk screen + herd: saved data first

**Owns:** `client/src/services/offlineRead.ts` (new) + `client/src/tests/offlineRead.test.ts`, `client/src/stores/milkRecords.ts` (`fetchSession`, `fetchCowHistory`), `client/src/stores/animals.ts` (`fetchAll`, `fetchOne`), `client/src/views/MilkRecordingView.vue`, `client/src/components/organisms/AnimalGroupPicker.vue`, `client/src/components/molecules/AnimalSearchDropdown.vue`, their tests.

- [x] `readLocalFirst` + tests (cache first, server replaces, stale answer dropped, not online skips remote, empty cache waits)
- [x] Milk session merge rule (never overwrite a cow with a pending save/queued change; never clear `records`); read-only decision from the date
- [x] Herd full load cache first by default; herd list local page first
- [x] Tests for the merge rule: typed value survives a late server answer; server row for another cow is added

**Notes (built 2026-12-18):**

- Before → after with `/api` hanging (MariaDB): milk screen 15.1 s → 0.1 s, other session 15.1 s → 0.03 s, herd list 15.1 s → 0.1 s, herd search 15.4 s → 0.35 s.
- Also fixes a problem in the live 26.1 version: when the network came back, the boxes on the milk screen went blank until reopened (the server's answer arrived before the queue was sent). Nothing was lost, but it invited retyping.
- Beyond the Owns list: `applyResult`, `milkVersion` and `replaceFromServer` options in `syncManager.ts`, the same push rule in `public/sw-custom.js`, and the pure merge rules in `client/src/utils/localFirstMerge.ts`.
- Withdrawals on the milk screen: the view adds the phone's own and queued treatments; a flag is lifted only by a good, newest server answer. 26.3 makes `fetchWithdrawal` itself local first.
- The full herd load keeps the 15 s limit (nobody waits for it any more); all other reads use 8 s. `fetchOne` stays server first while online: a local copy refreshed behind an open edit form would overwrite someone else's change.
- `npm run test:weak-signal` has two more scenarios, `open` and `merge`, and checks that litres stay on screen on reconnect. SQLite keeps dates as full text, so the test database cuts them like production's DATE column.
- **Never deploy during milking:** the server is down for a short while and an online save in that window gets an error (the litres stay only on the card). Offline phones are safe: an upgrade test (live version → new version with unsent recordings) ended with every milking on the server exactly once.

**Follow-ups fixed in 26.2b (2026-12-18):** a bare 5xx page (server restarting) counts as no answer, so the save is queued (`isServerDown`, also in `sw-custom.js`); leaving a farm (switch, enter, exit, logout) goes through `leaveFarm()`, which covers the screen and saves typed values first, and nothing is saved or queued across farms (M12); an edit refused with 403 gives way to the saved record (N4); an edit of a record deleted elsewhere (404) keeps typed litres under a new id, a sample number alone never recreates it; clash messages are per cow (N5); edits queued behind a clashed create are dropped and named in the clash (M13).

**Still open (rare):** a change that crashes the server every time would hold up the queue behind it (send entries one by one after repeated 5xx); `exitFarm` pushes leftover changes under the super-admin token (existed before; moving the push earlier risks the 401 redirect); a save refused after the farmer moved to another session is not shown there.

**Verify (observable, gates A-F):** under hanging, slow and flapping: open milk screen with `/api` hanging → cows and today's records show in < 1 s; herd list shows in < 1 s. Good network: a record made on a second browser context (another phone) appears after the server answers; a value typed before a late (slow-profile) server answer is kept (gate E checks MariaDB).

**Commit:** `feat(offline): milk screen and herd show the phone's data at once`

### 26.3 Other screens: saved data first

_Checked 2026-12-19 against d58d1954 (main ca91c664 merged). Status: approved by the user 2026-12-19, DEPLOYED 2026-12-20 (main 6da938d9). Changes against the first version are marked (new)._

**Owns:** `client/src/utils/healthIssueListFilter.ts`, `breedingEventListFilter.ts`, `milkHistoryFilter.ts` (new) + tests; stores `healthIssues.ts`, `treatments.ts`, `breedingEvents.ts` (read functions only), `breedTypes.ts`, `issueTypes.ts`, `medications.ts`, `species.ts`, `featureFlags.ts`, `animals.ts` (new: one read function for view-only screens); views `DashboardView`, `MilkHistoryView`, `LogBreedingView` (edit load), and (new) `AnimalDetailView`, `AnimalTreatmentHistoryView`, `AnimalIssueHistoryView`, `AnimalReproView`, `OpenIssuesView`, `IssueDetailView`, `TreatmentDetailView`, `BreedingHubView`, `BreedingNotificationsView` (load + refresh after a dismiss), `MilkRecordingView` (only how it reads the withdrawal answer); `offlineRead.ts` if a shared helper is needed; i18n en + af; `e2e/` (screens, seed, slices, a worker scenario); tests of all of these. Server (decided 2026-12-19): `services/syncService.ts`, `services/writes/treatments.ts` + `index.ts` (pull extras only), `routes/treatments.ts`, `routes/milkRecords.ts`, a shared helper for medicines and one for active withdrawals, one data migration; `syncManager.ts` (store the withdrawal list from a pull); CLAUDE.md API notes.

**Not touched:** `deriveUpcoming`'s rules and the dismiss functions (Phase 25), the write rules (Phase 28), table structures, the Dexie version (no new index needed). Phases 25, 27 and 28 have not started; 28 waits for this phase.

**Rules for every read (new):**

1. Pattern: `readLocalFirst` with `allowed`. The store's promise resolves as soon as something is on screen, as `animals.fetchAll` does. One sequence number per list, so an older answer never replaces a newer one.
2. `allowed` only stops the request. Without the permission the phone's rows are not read either: a shared phone keeps another worker's rows when unsent changes kept the database at logout. Result: an empty list, no request, no error.
3. "Nothing here" is shown only when the phone finished a pull (`lastPullTimestamp`); before that the screen waits for the server, and without an answer it says the data is not on this phone yet. An unfinished download must not look like "no open issues".
4. Server rows are stored with `cacheServerRows(…, { onlyNewer: true })`, not `bulkPut`: today `fetchByAnimal`, `fetchByCow`, breeding `fetchAll` and the reference lists overwrite rows with unsent changes.
5. An answer never puts back what this phone changed meanwhile (`watchQueued`): edited rows keep the phone's version, deleted ones stay gone, created ones stay listed. Complete per-animal lists also remove rows deleted elsewhere.
6. No answer is not an error: no red banner when the phone's data is on screen. A real refusal (4xx) still shows.
7. Rows from a pull have no joined names (tag, animal name, medicine, recorder): they are filled from the phone's tables for display, never written back.

**Work:**

- [x] Health issues: `healthIssueListFilter` with what the screen and server really have: status, search on tag/name, page/limit, newest first (new: severity, type and animal filters dropped, neither has them). Per animal. `fetchOne` reads the phone's database (new: after a reload without signal an issue could not be opened). Comments stay online only, 8 s limit; without signal the card says they need signal (new, en + af) instead of "No comments"
- [x] Treatments per cow and detail (new: the detail had no fallback after a reload either)
- [x] Withdrawal list: the fallback becomes the local read and follows the server's rules: sold, dead and deleted animals left out (new: it lists them today). The server's answer plus treatments still queued here
- [x] **Milk screen safety (new):** it treats `fetchWithdrawal()` without `error` as a good server answer and then clears withdrawal flags. A local-first `fetchWithdrawal` would hand it the phone's list as "good". The store must report the source (server, phone, none); flags are lifted only on `server`. Test first, and it must fail on a naive change
- [x] Breeding: `breedingEventListFilter` (type, animal, animal status, dates, paging; new: offline the list ignores every filter and shows all events). `fetchUpcoming` local first through `deriveUpcoming`; while breeding or animal changes are unsent, the phone's own calculation stays (new: else a dismissed alert comes back). The farm's own alert windows (`GET /breeding-alerts/settings`) are remembered in `syncMeta` and used for the local list (new: it uses fixed defaults). A queued dismiss refreshes the list
- [x] Breeding hub: herd, last event and alerts side by side, not one after the other. "Ready to breed" takes the last calving from cached events when the animal row lacks it (new: pulled animals have no `last_calving_date`)
- [x] Animal detail, treatment, issue and repro history: animal and list load side by side. New `animals.fetchForView`: phone first, server after. `fetchOne` stays server first for edit forms (26.2 decision). Animal detail asks for her breeding events once, not twice
- [x] Edit of a breeding event: server first with 8 s, then the phone's copy (new: no fallback today, only an error); not online: the phone's copy at once. Same reason as `fetchOne`: it is the base of an edit
- [x] Reference lists (breed types, issue types, medicines, species) and feature flags: phone first. A paged admin load stays server first. A flag just switched is not undone by an older answer. Switched-off modules stay hidden on a weak start (new: all show until the server answers)
- [x] Dashboard: each card on its own, phone's counts first, through the same store functions as the lists so both show the same number. Dead animals not counted. "–" while a number is not known, never a false 0 (new). Permissions as today: herd `can_view_analytics`, issues `can_log_issues`, withdrawal `can_log_treatments`
- [x] Milk history: phone's page first, 20 at a time with the real total and the server's order (date, then id), read through the `recording_date` index (new: every record drawn at once). Filters apply offline as online. When the server does not answer and the range starts before the kept days, the existing note shows; while the request is out, no note. A record deleted here does not come back with a late answer. The recorder dropdown asks with 8 s, only when online
- [x] Harness: limit 1000 ms on all ten screens; the milk history text corrected; a second worker with only `can_record_milk`, good, hanging and offline: opens the dashboard, milk screen and milk history, and the addresses of the closed screens, also with another worker's rows left on the phone; sees no data, no message, and sends no refused request. `--slice 26.3`: treatment saved while hanging shows on the withdrawal list and the milk screen; a withdrawal flag stays on when only the phone answered; issue status changed while weak is not undone when the signal returns; dismissed alert stays away; milk history edit/delete survive a late answer; each checked in MariaDB

**Server changes (user's decisions 2026-12-19: all medicines on the phone; milkers see the withdrawal warning):**

- [x] **All medicines of a treatment:** the pull adds `medications: [{ medication_id, medication_name, dosage }]` to every treatment, the same shape as `GET /treatments` (one shared helper, one query per pull, farm-scoped, ids in chunks). Only for users who already receive treatments. Older app versions store the extra field and work as before
- [x] **Treatments already on phones:** an incremental pull only sends changed rows, so a data migration (050; 047-049 are reserved by plans 29 and 25) sets a new `updated_at` on treatments with more than one medicine. Phones fetch just those rows: no forced full download, which may never finish on a weak signal. Nothing else in the row changes. The pull's 60 s overlap must cover the time between the migration and the server restart: check the deploy order
- [x] **Withdrawal for milkers:** `GET /api/milk-records/withdrawals` (`can_record_milk`) returns only `[{ animal_id, withdrawal_end_milk }]`: no medicine, reason, cost or notes. Same rules as `GET /treatments/withdrawal` through one shared helper. Documented exception to "read mirrors write"
- [x] The pull sends the same list as `milkWithdrawals` to everyone with `can_record_milk`, complete every time (it is short); kept in `syncMeta`, so the warning also shows without signal
- [x] The milk screen uses this list for every user, plus the treatments kept on this phone (also another worker's on a shared phone: only the date is used, which a milker may know). Only a server answer lifts a warning; a failed request or a 404 lifts nothing
- [x] Limit, stays as today: a treatment logged elsewhere after this phone's last sync is unknown without signal. The server still marks that milk as discarded when it arrives

**Tests for the server changes:**

- [x] Jest, also on MariaDB (`npm run test:mysql`): one, two and no medicines; another farm's rows never sent; a user without the permission gets neither key nor endpoint; the milker's answer holds exactly the two fields; both withdrawal routes agree (sold, dead, deleted, bull, calf, expired); the migration touches only treatments with several medicines and changes only `updated_at`
- [x] Docker stack: a two-medicine treatment shows both without signal after a reload; a milk-only worker sees the warning on good, hanging and offline, and the saved milk is marked as discarded in MariaDB; that worker receives no medicine name in any answer
- [x] Update from the live version in Docker: the old app works against the new server; treatments already on the phone get all their medicines after the update; unsent milk and treatments arrive exactly once

**Order:** (0) server changes, (a) treatments + withdrawal + milk screen guard, (b) health issues, breeding, reference lists, flags, (c) animal screens, dashboard, milk history, (d) harness. Builder per part, one reviewer over the whole diff, fixes, then the gates.

**Verify (observable, gates A-F):** full `npm run test:prod-e2e`: all ten screens under 1 s on every profile; worker checks green; `test:weak-signal` still passes (milk screen touched). Update test: unsent milk on the live version survives the update to this build and arrives exactly once.

**Commit:** one per store group, e.g. `feat(offline): show saved <entity> first, refresh from the server after`

### 26.4 Offline-ready

_Checked 2026-12-20 against 7942415f (main 6da938d9). Status: approved by the user 2026-12-20, DEPLOYED 2026-12-22 (main d8ae0c93). Changes against the first version are marked (new)._

**Owns:** `client/src/composables/useOfflineReady.ts` (new), `client/src/components/molecules/UpdateBanner.vue` (starts it, passes `needRefresh`), `client/src/components/molecules/SyncPanel.vue` (one line), `client/src/utils/phoneRead.ts` (strict check), `client/src/services/syncManager.ts` (only the two fixes below), i18n `sync.offlineReady*` en + af, their tests, `e2e/`. `useAppUpdate.ts` and `public/sw-custom.js` need no change.

**What happens when:**

| Situation                                            | Message                              | SyncPanel                             |
| ---------------------------------------------------- | ------------------------------------ | ------------------------------------- |
| New phone, login screen                              | no                                   | not visible                           |
| Logged in, data still downloading                    | no                                   | not ready yet                         |
| Both saved, on the dashboard                         | yes, once                            | ready                                 |
| Both saved while on the milk screen or another form  | after leaving it                     | ready                                 |
| Second visit, reload, later app updates              | no                                   | ready                                 |
| Phones already in use, first start with this version | yes, once                            | ready                                 |
| Second worker logs in on a shared phone              | yes, once for that worker            | not ready until the download finished |
| Same worker logs in again                            | no                                   | not ready until the download finished |
| Switched to another farm                             | once per farm, when its data is here | that farm's own state                 |

- [x] `useOfflineReady`: state from the service worker and the farm database; checks again on service worker activation, after a pull, on login and farm switch, on a route change and when the app comes back into view
- [x] Toast with the waiting rules under Design; SyncPanel line
- [x] Texts. Toast: "This phone is ready. You can now work without signal." / "Hierdie foon is reg. Jy kan nou sonder sein werk." Panel: "Work without signal" / "Werk sonder sein": "Ready" / "Reg", or "Not ready yet. Keep the app open while you have signal." / "Nog nie reg nie. Hou die toep oop terwyl jy sein het."
- [x] **Fix: a farm switch while a download runs (new; found by reading, not reproduced yet).** `pullChanges` asks for farm A, but writes into whichever database is open when the answer arrives. After a switch that is farm B: A's animals land in B and B is marked as downloaded. B's own first download is also skipped, because a sync is already running. Test first (must fail); then an answer for a farm that is no longer open is thrown away, also halfway through writing, and the open farm gets its own download
- [x] **Fix: an interrupted first download (new).** After a reload or a closed app during the first download, `scheduleOpenSync` does nothing (it leaves a phone without data to the login), so the phone waits up to 5 minutes. It starts the download again after 2 s, on a good connection, only with a farm open
- [x] Unit tests: every row of the table; unreadable database = not ready; only app or only data = not ready; held back by form, Update banner and background

**Verify (observable, gates A-F), `--slice 26.4` in the Docker harness:**

- Fresh phone on good and slow: no message while either part is missing, then exactly one. The slow profile does not slow the service worker's own requests, so the scenario holds back one app file, and separately the pull, through the context route
- SyncPanel line right before and after; still "not ready yet" when the pull is cut
- Second visit and reload: no message. Worker who goes straight to the milk screen: nothing there, message after leaving
- Second worker on the same phone; farm switch, also during a running download (no rows of the other farm in the database)
- After "ready": no signal, close and open the app, all ten screens open with data, save a milking; it reaches MariaDB once
- Update run (`--update-from origin/main`): never together with the Update banner; once after this update. A second update shows nothing (unit test)

Security review as well (farm data separation, service worker state).

**Commit:** `feat(pwa): tell the worker when the phone is ready to use without signal`; the two sync fixes as their own `fix(sync)` commits

### 26.5 Docs

**Owns:** `docs/reference/offline-sync.md` (what "ready" means, the message's rules, the two sync fixes; connection states, phone-first reads and timeouts are already there), help topic, `PLAN.md` status, Claude's memory notes. (new) `CLAUDE.md` gets one line only: the `npm run test:prod-e2e` command.

- [x] (new) Help topic "Working without signal" / "Werk sonder sein" under Daily Tasks: `helpTopicData.ts`, `HelpLibraryView.vue`, en + af. Covers: check that the phone is ready before you leave signal, what the dot in the header means, saves stay on the phone and send themselves, don't log out with unsent work, what needs signal
- [x] Phase 26 marked COMPLETE in `PLAN.md` and here once deployed

**Commit:** `docs: weak-signal behaviour (phase 26)`

## Audit (2026-12-17, against 1e81948c)

Verdict: PASS WITH CHANGES; changes applied above.

- Critical, fixed: a shorter **global** axios timeout would cut reports and export (`ReportsView.vue:113`, `SettingsView.vue:250`, PDF generation can pass 8 s). Timeouts are now per request.
- Critical, fixed: local first on the **milk session** could overwrite a value typed before the server answered (`fetchSession` clears and refills `records`). Merge rule added.
- Important, fixed: **health issues list has no offline fallback** (`healthIssues.fetchAll` throws); the plan assumed an existing filter. New `healthIssueListFilter` in 26.3.
- Important, fixed: **login** on a weak signal waits 15 s before the offline fallback; added to 26.1.
- Important, fixed: slices were horizontal (connection state first with nothing to see). Re-cut: 26.1 now ships the weak-signal check script and the first thing the farmer feels (instant saves), and every slice verifies with that script.
- Checked, no change needed: a timed-out update replayed from the queue already resolves quietly (`alreadyApplied` in `applyResult`); creates are idempotent by id; Playwright is a root devDependency; `offlineReady` is unused today; `isOnline` has 3 callers outside `syncManager`.
- Minor: Facts line numbers drift with Phase 24 commits; find functions by name.

## Progress Log

- 2026-12-17: Investigated at user's report from the dairy; reproduced font blocking and 15 s waits; 26.0 built and checked (not committed).
- 2026-12-17: 26.0 committed in its own worktree from origin/main (85c49b80); full backend + client tests, lint, knip, both typechecks and the weak-signal browser test pass. Edits removed from the shared tree.
- 2026-12-17: 26.0 checked against the real server (CSP, login, 8 main screens, offline reload: no blocked files, fonts from own server), pushed to main as 85c49b80 and deployed; live index hash matches, font served as font/woff2. Merging later work only conflicts in client/dist (rebuild).
- 2026-12-17: Plan audited against 1e81948c; open questions answered (2 min weak hold + Sync now always tries; header indicator only; weak counts as offline). Slices re-cut so 26.1 ships instant saves + the weak-signal check script.
- 2026-12-17: 26.1 built in worktree `../myherder.worktrees/phase-26` (branch `phase-26-weak-signal`, from origin/main a9a16f42), commit 61a24342: connection state, saves queued at once when not online, 8 s write / 60 s sync timeouts, offline login first, weak indicator (en/af), `npm run test:weak-signal` (8/8 pass). Client 1351 tests, backend 1195, lint, both typechecks, build pass; knip unchanged. Not merged or pushed; /code-review next.
- 2026-12-17: Added the sub-agent pipeline (orchestrator, builder, reviewer, tester), gates A-G (incl. MariaDB, production stack in Docker with 5 network profiles, data-truth checks) and slice 26.T (test harness) before 26.1. Phase 24 merged to main.
- 2026-12-17: 26.1 review fixes (two Opus reviews: NEEDS FIXES → SHIP WITH NOTES, all safety notes fixed). The browser check found the retyped-milking ordering bug the unit tests missed. Final run on the merged code: weak-signal scenarios 38/38 on SQLite and 38/38 on MariaDB, client 1377, backend 1195 + 48/48 files on MariaDB, lint, typechecks, knip baseline. Pushed f82ff804; CI caught an unhandled rejection in a test mock (local summary hid it), fixed in 1469c31f and deployed; live index hash matches, health OK.
- 2026-12-18: 26.2 built (builder, three Opus review rounds: NEEDS FIXES, NEEDS FIXES, SHIP WITH NOTES; 1 critical on withdrawal flags and 8 important findings fixed with tests). Client 1499 tests, backend 1195 + 48/48 files on MariaDB, lint, typechecks, knip baseline. Waiting for the farm to finish milking before the deploy.
- 2026-12-18: 26.2 deployed (main dfd56d5a) after the farm finished the morning milking (last save 06:53, none in the 30 minutes before the push). CI and deploy green, live index and service worker match the build, health OK, the day's 73 milk records unchanged after the deploy. Browser scenarios: SQLite 63/63; MariaDB 62/63, the one failure was the script comparing `14.00` with `14` as text (fixed, `late` re-run green, full MariaDB set not repeated). Not run: Docker prod-e2e (26.T not built), `test:push-e2e`.
- 2026-12-18: 26.2b fix round (three Opus review passes: SHIP WITH NOTES, NEEDS FIXES, SHIP WITH NOTES; all safety findings fixed with tests). Also fixed a herd test with a fixed clock time that would have failed CI from 07:00 UTC on. Client 1535 tests, backend 1195, push e2e 46/46, weak-signal scenarios incl. new `restart` 68/68 on SQLite and 68/68 on MariaDB. DEPLOYED (main 31d75a06, 10:05 SA time); live hash, service worker and health OK. The farm was not milking (confirmed by the user; milking is about 04:00-08:00 and 14:00-17:00 SA time). Server down about 8 s; access log shows no save and no failed app request in that time, the day's 73 records unchanged.
- 2026-12-18: 26.T built (255ab5a2), review fixes bd6516d3 and 9ad55e55 (one reviewer, three passes: SHIP WITH NOTES, SHIP WITH NOTES, SHIP). Final full run 144/144, exit 0, nothing of the project left in Docker. Proven to fail: Google font put back, a milking deleted from MariaDB, five fault injections (`--inject`). Client 1564 tests, backend 1202, lint, both typechecks; knip findings same as main. A stricter rule for cancelled requests was tried and undone: the app's own timeouts cancel unanswered requests, so it failed 9 correct checks. Baseline: milk and herd under 0.5 s on every profile; the 26.3 screens 8-23 s or never without an answer. Known limits: teardown on Ctrl+C not proven; the slow profile does not slow the service worker's own requests; two starts at the same moment share the build folder; the flapping column is two fixed switches, not random. `test:mysql` and `test:push-e2e` not run (no server change).
- 2026-12-18: App findings from 26.T. (a) Workers without `can_manage_animals` got the red "no permission" message on the milk screen: fixed separately on branch `fix/worker-herd-refused` (922909bd, from a0d40fdf, not pushed, `client/dist` not rebuilt; browser proof 79/79 with no 403; review SHIP WITH NOTES). When it is merged, remove the entry from `KNOWN_APP_BUGS` in `e2e/browser.js`. (b) For 26.3: treatments of one cow makes two requests one after the other (`AnimalTreatmentHistoryView.vue`), 23 s on a hanging line. (c) For 26.3: Milk History offline renders every kept record at once (about 9000 in the test, 1-2 s here).
- 2026-12-19: The worker herd fix (a) is DEPLOYED (main ca91c664, 08:04 SA time). Checked first on the Docker stack: 10 unsent milkings on the old version survive the update and arrive once, also when the app updates before it can send (16/16). This branch still has to merge main and drop the `KNOWN_APP_BUGS` entry.
- 2026-12-20: 26.3 built, with both server changes (milkers see the withdrawal warning; phones get every medicine of a treatment). Two reviews: SHIP WITH NOTES, SHIP WITH NOTES; report in `phase-26-reports/26.3-report.md`. origin/main cbf5976a merged. Docker full run 263/263, all ten screens under 0.5 s on every profile with the limit on (`26.3-after.md`). On the client build that would ship: update from the live version cbf5976a 36/36 (unsent milk and treatments arrive exactly once, also when the app updates before it can send), slice 26.3 71/71, `test:weak-signal` 68/68. Client 1793 tests, backend 1229, 50/50 files on MariaDB, lint, both typechecks; knip same as main. The update test found that the app did not sync when it opened: fixed (564973cf). Not run: `test:push-e2e` (push code not touched). Not pushed: ask about milking and unsent phones first.
- 2026-12-20: 26.3 DEPLOYED (main 6da938d9, about 11:58 SA time; the user confirmed nobody was recording milk). The first try stopped at the upload (GitHub could not reach the server, timeout); the old version kept running and a rerun of the same commit went through. Checked: health OK, live index matches the build, service worker lists the same 160 files, migration 050 ran, record counts and milk litres the same as before the push. The newest milk save on the server was 2026-12-18 11:21 SA time.
- 2026-12-20: 26.4 and 26.5 checked against 7942415f and rewritten. "Ready" now needs the app and the farm's data; message once per worker per farm, never on a form screen or next to the Update banner. Two sync problems found by reading the code: a farm switch during a download can put one farm's rows in the other farm's database, and an interrupted first download waits up to 5 minutes. Waiting for the user's approval.
- 2026-12-22: 26.4 + 26.5 built (be579d4e, 648fed90, 3ab8f14c, b9752d71). User texts say "device"/"toestel" instead of "phone"/"foon" (user's request: the app also runs on PCs); "Phone alerts"/"Foonwaarskuwings" names left for now. Both sync fixes proven with tests that fail before the fix: a sync stays with the farm and login it started for (pull writes, push answers and a push about to leave under the next farm's login), and an interrupted first download restarts after 2 s. Review: SHIP WITH NOTES (1 important: push sent with the next farm's token in one await window; fixed with a test), then SHIP. Client 1823 tests, backend 1229, lint, both typechecks, prettier; knip same as main. On the build that would ship: --slice 26.4 51/51 (first run 44/45: the milk-first scenario waited for cows before the download, a harness error), full prod-e2e 314/314, update from live 6da938d9 40/40 (message once after the update, never with the Update banner), test:weak-signal 68/68. Found: on the slow profile (20 kbit/s) a fresh device's first download does not finish in 4 minutes (60 s pull timeout, uncompressed answer); no message shows meanwhile and the panel says not ready, so nothing lies, but such a device needs better signal once. Not run: test:mysql and test:push-e2e (no server or push change). Not pushed.
- 2026-12-22: 26.4 + 26.5 DEPLOYED (main d8ae0c93, pushed 09:23 SA time; the user confirmed nobody was milking). CI and deploy green on the first try. Live index matches the build, health OK, the live service worker precaches the same 159 files, the live login page has no console errors; a fresh browser took about 38 s to save the app from the live server, then the service worker took over. No migration. Phase 26 COMPLETE.
