# Phase 26: Weak Signal: Show Saved Data First, Don't Wait on a Bad Connection

> Status: PLANNED (2026-12-17). Audited 2026-12-17 (PASS WITH CHANGES, applied). 26.0 (fonts) is deployed. 26.1 can start once Phase 24 is merged to main.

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
- After the first install: "Ready to use without signal" once, and the sync panel shows whether the offline copy is ready.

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

- `useAppUpdate` reads `offlineReady` (not used anywhere today): one toast "Ready to use without signal" (en/af) the first time; SyncPanel line "Offline copy: ready / not yet" (`navigator.serviceWorker.controller` present = ready).

## Agent Protocol

1. Claim a slice: set its Status to `IN PROGRESS (<agent/session>, date)` on the board and commit only that line.
2. Tick the slice's boxes as you go. Edit only the slice's **Owns** files.
3. Run the slice's Verify; all must pass, including the weak-signal check for its screens.
4. Commit only owned paths (`git add <paths>`; never `git add -A`; the working tree often holds another plan's uncommitted work). If another session has uncommitted work in `client/`, build and ship from a worktree (see memory `feedback_ship_from_worktree`).
5. Set Status to `DONE (<sha>)` and add a Progress Log line.

**Never touch** while their phases are in flight: Phase 25 (`plans/dismiss-upcoming-alerts.md`, server breeding files, `stores/breedingEvents.ts` dismiss code) and Phase 27 (settings follow-through). Slices editing `stores/animals.ts`, `stores/milkRecords.ts`, `views/MilkRecordingView.vue` start only after Phase 24 is merged to main.

## Progress Board

| Slice | What                                                                                        | Depends on            | Can run alongside                              | Status                                         |
| ----- | ------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------- | ---------------------------------------------- |
| 26.0  | Fonts shipped with the app, Google removed from CSP                                         | -                     | all                                            | DONE + DEPLOYED (85c49b80 on main, 2026-12-17) |
| 26.1  | Weak-signal check script + connection state + saves and login kept at once                  | 26.0, Phase 24 merged | 26.4                                           | DONE + DEPLOYED (1469c31f on main, 2026-12-17) |
| 26.2  | Milk screen + herd: saved data first                                                        | 26.1                  | 26.4                                           | TODO                                           |
| 26.3  | Other screens: health list offline filter, treatments, breeding, reference lists, dashboard | 26.1                  | 26.4 (not 26.2: shared `offlineRead.ts` tests) | TODO                                           |
| 26.4  | Offline-ready toast + SyncPanel line                                                        | -                     | 26.1, 26.2, 26.3                               | TODO                                           |
| 26.5  | Docs (CLAUDE.md Offline/PWA, help topic, MEMORY)                                            | 26.1-26.4             | -                                              | TODO                                           |

## Slices

### 26.0 Fonts (DEPLOYED)

**Owns:** `knip.json`, `client/src/style.css` (font imports), `client/vite.config.js` (globPatterns `woff2`), `client/package.json` + lock (`@fontsource/dm-sans`, `@fontsource/jetbrains-mono`), `server/app.ts` (CSP `styleSrc`/`fontSrc` without Google).

- [x] Latin subset, weights DM Sans 300-700, JetBrains Mono 400/600; 7 woff2 precached
- [x] Weak-signal test: page painted in ~0.5 s with Google hanging (was never); offline ~50 ms; DM Sans loaded
- [x] knip: the two packages are imported from CSS only, so they are in `ignoreDependencies` (`knip.json`)
- [x] Commit (85c49b80, branch `fix/self-hosted-fonts`)

**Commit:** `fix(pwa): ship fonts with the app so a weak signal can't block the first paint`

### 26.1 Connection state + saves kept at once (first slice the farmer feels)

**Owns:** `scripts/weak-signal-check.cjs` (new), `package.json` script `test:weak-signal`, `client/src/services/syncManager.ts` (connectivity section, `isOfflineError`, pull/push timeouts), `client/src/stores/sync.ts`, `client/src/components/atoms/SyncIndicator.vue`, `client/src/components/molecules/SyncPanel.vue` (weak line), `client/src/services/offlineWrite.ts`, `client/src/services/offlineCrud.ts`, `client/src/stores/auth.ts` (login order only), i18n `sync.weakSignal*` (en + af), tests `client/src/tests/connection.test.ts`, `offlineWrite` and `auth` store tests.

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

**Verify (observable):** `npm run test:weak-signal` with `/api` hanging: a milk save shows saved-on-phone in < 1 s; the header shows weak signal; after `/api` is released, the queue empties within 2.5 min. Plus `cd client && npm run test:run && npm run typecheck`, `npm run lint`.

**Commit:** `feat(sync): a weak signal counts as offline: saves are kept on the phone at once`

### 26.2 Milk screen + herd: saved data first

**Owns:** `client/src/services/offlineRead.ts` (new) + `client/src/tests/offlineRead.test.ts`, `client/src/stores/milkRecords.ts` (`fetchSession`, `fetchCowHistory`), `client/src/stores/animals.ts` (`fetchAll`, `fetchOne`), `client/src/views/MilkRecordingView.vue`, `client/src/components/organisms/AnimalGroupPicker.vue`, `client/src/components/molecules/AnimalSearchDropdown.vue`, their tests.

- [ ] `readLocalFirst` + tests (cache first, server replaces, stale answer dropped, not online skips remote, empty cache waits)
- [ ] Milk session merge rule (never overwrite a cow with a pending save/queued change; never clear `records`); read-only decision from the date
- [ ] Herd full load cache first by default; herd list local page first
- [ ] Tests for the merge rule: typed value survives a late server answer; server row for another cow is added

**Verify (observable):** `npm run test:weak-signal`: open milk screen with `/api` hanging → cows and today's records show in < 1 s; herd list shows in < 1 s. Online: a record made on another phone appears after the server answers. Plus unit tests, typecheck, lint.

**Commit:** `feat(offline): milk screen and herd show the phone's data at once`

### 26.3 Other screens: saved data first

**Owns:** `client/src/utils/healthIssueListFilter.ts` (new) + test, `client/src/stores/healthIssues.ts`, `treatments.ts`, `breedingEvents.ts` (reads only, not dismiss), `breedTypes.ts`, `issueTypes.ts`, `medications.ts`, `species.ts`, `featureFlags.ts`, `client/src/views/DashboardView.vue`, `MilkHistoryView.vue`, `LogBreedingView.vue` (edit load), their tests.

- [ ] Health issues list works offline (new filter) and shows local first
- [ ] Treatments (per cow, withdrawal list, detail), breeding (list, upcoming via `deriveUpcoming`), reference lists: local first
- [ ] Dashboard counts local first, per-card permission unchanged
- [ ] Milk History: local rows first inside the kept window

**Verify (observable):** `npm run test:weak-signal` with `/api` hanging: dashboard, health issues list, withdrawal list, breeding notifications each show data in < 1 s. Plus unit tests, typecheck, lint.

**Commit:** one per store group, e.g. `feat(offline): show saved <entity> first, refresh from the server after`

### 26.4 Offline-ready

**Owns:** `client/src/composables/useAppUpdate.ts`, `client/src/components/molecules/UpdateBanner.vue` (toast call), SyncPanel "offline copy" line (coordinate with 26.1 if run alongside: 26.1 owns the weak line, 26.4 adds one line below it), i18n `sync.offlineReady*`, `client/src/tests/useAppUpdate.test.ts`.

- [ ] Toast once on `offlineReady`; SyncPanel status

**Verify (observable):** fresh browser profile → first visit shows the toast once; second visit doesn't; SyncPanel says ready. Plus unit tests, typecheck.

**Commit:** `feat(pwa): tell the farmer when the app is ready to use without signal`

### 26.5 Docs

**Owns:** CLAUDE.md Offline/PWA paragraph (connection states, local-first reads, per-request timeouts, `test:weak-signal`), help topic for workers (en/af), MEMORY.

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
- 2026-12-17: 26.1 review fixes (two Opus reviews: NEEDS FIXES → SHIP WITH NOTES, all safety notes fixed). The browser check found the retyped-milking ordering bug the unit tests missed. Final run on the merged code: weak-signal scenarios 38/38 on SQLite and 38/38 on MariaDB, client 1377, backend 1195 + 48/48 files on MariaDB, lint, typechecks, knip baseline. Pushed f82ff804; CI caught an unhandled rejection in a test mock (local summary hid it), fixed in 1469c31f and deployed; live index hash matches, health OK.
