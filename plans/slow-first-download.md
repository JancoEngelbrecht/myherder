# Phase 31: First Download on a Slow Link

> Status: BUILT and gated (2026-12-27), review done, NOT pushed. Decisions answered 2026-12-24 (all three as recommended). Start with 31.T. Follow-up to Phase 26 ([weak-signal-local-first.md](weak-signal-local-first.md)), measured 2026-12-23.

## Why

A new device, or one asked for a full download, gets the whole farm in a single `GET /api/sync/pull?full=1`. On a weak signal this download never finishes:

- The app gives up after **60 s** (`SYNC_TIMEOUT_MS`, `client/src/services/syncManager.ts:25`), counting from the start, however much data is still arriving.
- After a timeout the connection counts as weak for 2 min, then the probe answers and the download **starts again from zero**. That repeats for as long as the signal stays slow. Every attempt downloads part of the answer and throws it away, which costs the farmer airtime.
- Seen live: on 2026-12-17 a PC at ANGORA started a full pull every 30 s, 7 times in 3 minutes, and each one stopped part way (355-734 KB sent, access log).
- The harness shows the same: on the slow profile (2 s latency, 20 kbit/s) a fresh device's first download never finishes (Phase 26 log, 2026-12-22).

## Measured on the live server (2026-12-23, read-only)

|                                                                                           | Size            |
| ----------------------------------------------------------------------------------------- | --------------- |
| ANGORA full pull, uncompressed (built on the server from database reads, no HTTP request) | 8.4 MB          |
| Same, gzip / brotli level 4 (computed)                                                    | 840 KB / 503 KB |
| Actually sent for real full pulls (access log, 19-20 Dec)                                 | ~740 KB         |

- **Production already compresses.** Express has no compression, but LiteSpeed (the web server in front of the app) compresses what Express sends: the front page and the JS come back `Content-Encoding: br`, and 8.4 MB goes out as 740 KB.
- **The Docker harness does not.** It has no LiteSpeed in front, so it sends the full 8.4 MB: about 11× worse than live.
- **Even compressed it takes about 5 minutes at 20 kbit/s** (740 KB ÷ 2.5 KB/s), five times the 60 s limit.
- **Breeding events are 82% of the answer:** 8,461 events, 6.8 MB uncompressed. 8,152 of them are older than a year (the history imported on 2026-12-17, back to 2009). Animals 675 KB, health issues 744 KB, the rest is small.
- Leaving empty (null) fields out saves almost nothing once compressed (503 → 486 KB). Not worth it.

## What changes for the farmer

- On a slow but working signal, the first download keeps going until it is done, however long that takes. The device becomes ready to work offline instead of trying forever.
- If the signal really stops (nothing arrives for 30 s), the app gives up as fast as today or faster and tries again later, as now.
- While it downloads, the sync panel says the farm's data is still downloading.

## Facts checked against the code (2026-12-24, main 713f6c00)

- `pullChanges()` (`syncManager.ts` ~:884) sends one `api.get('/sync/pull', { params, timeout: SYNC_TIMEOUT_MS, signal: running?.controller.signal })`. A pull is full when `full=1` is sent: first download (no `lastPullTimestamp`), `requestFullPull()` (`forceFullPull` key), or a call with `fullPull = true`. The server also answers a full pull when `since` is older than the tombstone retention (`tooOld`, `server/services/syncService.ts:131`).
- **Gotcha:** the pull's `catch` turns every cancel into `FarmLeftError` (`if (openFarm() !== farm || axios.isCancel(err)) throw new FarmLeftError()`), and `FarmLeftError` is not counted as "no answer". A stall that cancels the request with an `AbortController` would therefore look like "the farm was left": no weak state, no retry hold. The stall cancel must be told apart and handled as a timeout (`noteUnreachable()`).
- `noteUnreachable()` (~:1071) sets `weak` for `WEAK_HOLD_MS = 120_000`, then `checkConnection()` probes `/sync/health` (4 s) and syncs again when it answers.
- `running.controller` (the abort for farm switch / logout) must keep working. **No `AbortSignal.any`**: the access log shows Chrome 87 on Android (SM-A505F), and `AbortSignal.any` needs Chrome 116. Chain the two signals by hand.
- axios 1.13 in the browser uses the XHR adapter (no `adapter` set in `client/src/services/api.ts`); `onDownloadProgress` fires as bytes arrive. With a compressed answer and no `Content-Length`, `total` is unknown, so no percentage is possible.
- `initialSync()` (~:1313) and `sync()` both call `pullChanges()`; `isSyncing` stops a second sync from starting while the long one runs. The 26.5 open-sync restarts an unfinished first download 2 s after the app opens.
- The service worker never pulls (`sw-custom.js` has no `/sync/pull`). Push is small and keeps its 60 s timeout.
- Harness: `docker/prod-e2e/docker-compose.yml` (db + app; the app port is published, fixed when `E2E_APP_PORT` is set for the update test), `e2e/profiles.js` (slow = CDP throttling, 2 s latency, 20 kbit/s both ways), seed `e2e/seed.js` (one farm, ~150 animals, 9000 milk rows, a few breeding events: far smaller than ANGORA). `e2e/slice264.js` `slow()` currently accepts "download not finished".

## Design

### A. The pull gives up only when it stalls

A pull is cancelled only when it stops making progress:

| Limit        | Value           | Counts from                                                                       |
| ------------ | --------------- | --------------------------------------------------------------------------------- |
| First answer | 60 s (as today) | the request leaving; covers the server building the answer and the link's latency |
| Stall        | 30 s            | the last bytes received (`onDownloadProgress`)                                    |
| Whole pull   | 20 min          | the request leaving; stops an endless trickle on a terrible link                  |

- Applies to **every pull**, not only full ones: a long-away device's incremental pull can be big too, and a hanging pull is found sooner (30 s instead of 60 s). Push keeps its 60 s timeout.
- Built as one small helper (e.g. `services/stallGuard.ts`): it owns an `AbortController`, its timers and a `stalled` flag, forwards an abort of `running.controller.signal` by hand, and clears every timer when the request ends (success, error or farm switch), so no timer from an old pull can cancel the next one.
- `pullChanges` passes the helper's `signal`, `onDownloadProgress` and **no axios `timeout`**.
- In the `catch`: if the helper says it stalled, the error counts as no answer (`noteUnreachable()`, then rethrow as an offline-type error), not as `FarmLeftError`. A real farm switch still gives `FarmLeftError` as now.
- Nothing else changes: after a stall the weak hold, probe and retry work as today. The retry still starts from zero (no resume; see Out of scope).

### B. The harness compresses like production

Decided: a small **nginx** container in front of the app in `docker/prod-e2e/docker-compose.yml`, with `gzip on; gzip_proxied any; gzip_types application/json text/javascript text/css;` and no buffering changes. The published port moves from `app` to the proxy, so every scenario, the update test's fixed port included, goes through it. Production is not changed: LiteSpeed already compresses there. Gzip (840 KB) is a bit bigger than live brotli (740 KB), so the harness stays slightly pessimistic.

### C. A farm as big as ANGORA in the harness

The current seed is too small to show the problem honestly. A second farm **BIG** is seeded straight into MariaDB (like the 9000 milk rows today): about 900 animals, 8,500 breeding events (most dismissed as imported history, spread over 15 years), 1,300 health issues, with its own admin. Only the new scenario uses it, so the other scenarios' data and timings stay as they are. A check compares its full pull size with ANGORA's (8.4 MB raw, ±20%) so the test can't drift into proving nothing.

### D. What the farmer sees while it downloads

Decided: SyncPanel's existing "not ready yet" line (26.4) gets a second line while a pull is running: "Downloading the farm's data. Keep the app open." (af: "Laai die plaas se data af. Hou die app oop."). No percentage (unknown size) and no kilobytes (means nothing to a farmer). The header indicator does not change.

## Decisions (answered 2026-12-24)

1. **Limits:** first answer 60 s, stall 30 s, whole pull 20 min. **Chosen.**
2. **Harness compression:** **nginx in front of the app in Docker**; production unchanged (LiteSpeed already compresses). Not compression in Express.
3. **Download line in SyncPanel:** **added** (31.2).

## Scope

**In scope:** the stall limit for pulls (A), harness compression (B), the big farm and its scenario (C), the SyncPanel line (D), docs.

**Out of scope:**

- Making the answer smaller (sending only recent breeding events and loading old history when needed). It would cut most of the 8.4 MB, but life phase, in milk and breeding history read those events, with parity tests on server and client. Its own phase if this one is not enough.
- Resuming a stopped download (paged or chunked pull).
- Saves made during the download: they behave as today (8 s, then kept on the device and sent later). The new scenario proves they are not lost.

**Assumptions:** LiteSpeed keeps compressing JSON from the app (checked 2026-12-23); `onDownloadProgress` fires on compressed answers in Chrome, Safari and Chrome 87 (checked in slice 31.1 on the harness, and Safari by reading the XHR spec: progress events fire for every network task).

## Agent Protocol

1. Read this plan, `MEMORY.md` and `docs/reference/offline-sync.md`. Work in a worktree on branch `phase-31-slow-download` (`../myherder.worktrees/phase-31`; the branch holds this plan, merge `origin/main` into it first), with `node_modules` junctioned from the main folder and a **local** `client/node_modules` (`npm ci` in `client/`; the junction gives "Vitest failed to find the runner").
2. Claim a slice on the Progress Board (`IN PROGRESS (<who>, <date>)`) before starting.
3. Edit only the slice's **Owns** files and their tests. Never touch: `server/services/writes/**`, `client/src/services/offlineWrite.ts`, `offlineCrud.ts`, Dexie schema files, and the files of any other in-flight plan (check `git status` in the main folder).
4. Tick each step, run its Verify, commit only owned paths (`git add <paths>`, never `-A`) with the slice's commit message.
5. Mark the slice `DONE (<sha>)` and add a line to the Progress Log.
6. Then one separate review (`auditor`, diff mode), fix, and ship only after the user says so, asking first whether the farm is milking and all devices have synced.

## Progress Board

| Slice | What                                                                                        | Depends on | Can run alongside | Status                          |
| ----- | ------------------------------------------------------------------------------------------- | ---------- | ----------------- | ------------------------------- |
| 31.T  | Harness: compression in front of the app + BIG farm + first-download scenario (fails today) | -          | -                 | DONE (9c81ec82, fixes 84331faf) |
| 31.1  | Pull gives up only when it stalls                                                           | 31.T       | 31.2              | TODO                            |
| 31.2  | SyncPanel download line                                                                     | -          | 31.1              | TODO                            |
| 31.3  | Docs                                                                                        | 31.1, 31.2 | -                 | TODO                            |

## Slices

### 31.T Harness: compressed like production, a farm as big as ANGORA

The test first, so it fails on today's code for the right reason.

**Owns:** `docker/prod-e2e/docker-compose.yml`, `docker/prod-e2e/nginx.conf` (new), `e2e/stack.js`, `scripts/prod-e2e.js`, `e2e/seed.js`, `e2e/slice31.js` (new), `e2e/slices.js`, `e2e/slice264.js` (the `slow()` expectation only).

- [x] nginx proxy in the compose file (design B), port published from the proxy; `stack.js` waits for the proxy as well as the app.
- [x] Check (in the smoke run): `GET /api/sync/pull?full=1` through the stack answers with `Content-Encoding: gzip`.
- [x] BIG farm seeded straight into MariaDB (design C), with its own admin; check its raw full-pull size is 8.4 MB ±20%.
- [x] `e2e/slice31.js`, run by `npm run test:prod-e2e -- --slice 31`:
  - **big-slow:** fresh device, BIG farm, slow profile. The download finishes (time printed), the "ready" message shows once, the device holds every animal and breeding event of BIG (count against MariaDB).
  - **big-slow-save:** same, and a milking saved while the download runs. After the download and the signal back to good: the milking is on the server exactly once, queue empty, no conflicts.
  - **big-stall:** download starts on slow, then the link hangs (`link.mode = 'hang'`). The app gives up within about 30 s of the last bytes (not after the full 20 min), shows weak, and finishes the download once the signal is good again.
  - **requests:** count the `/api/sync/pull` requests the browser makes during big-slow: exactly one (no restart while bytes are still arriving).
- [x] `slice264.js` `slow()`: expect the download to finish (the small farm), not "not finished".
- [x] On today's code: big-slow, big-slow-save, big-stall and the changed `slow()` **fail** (download never finishes / gives up at 60 s). Write the numbers in the log.

**Verify:** `npm run test:prod-e2e -- --smoke` green; `--slice 31` fails exactly as expected on main.
**Commit:** `test(e2e): 31.T harness compresses like production; BIG farm first download (fails before 31.1)`

### 31.1 The pull gives up only when it stalls

**Owns:** `client/src/services/syncManager.ts` (pull request only), `client/src/services/stallGuard.ts` (new), `client/src/tests/stallGuard.test.ts` (new), `client/src/tests/syncManager.test.js` (pull cases).

- [x] `stallGuard.ts` (design A): `start({ firstMs, stallMs, totalMs, parent })` returns `{ signal, onProgress, stalled(), done() }`. Parent abort forwarded by hand; every timer cleared in `done()`.
- [x] `pullChanges`: use it for every pull, no axios `timeout`, `done()` in a `finally`.
- [x] `catch`: stalled → `noteUnreachable()` and an offline-type error; parent abort / farm left → `FarmLeftError` as now.
- [x] Unit tests (fake timers), each must fail before the change:
  - bytes keep arriving every 20 s for 5 minutes → no cancel, the pull completes;
  - no bytes for 30 s after some arrived → cancelled, connection `weak`, not `FarmLeftError`;
  - no first answer in 60 s → cancelled as no answer;
  - 20 min reached while bytes still trickle → cancelled as no answer;
  - farm switch during the pull → `FarmLeftError`, nothing written, no timer left (a later pull is not cancelled by an old timer);
  - push still uses 60 s.

**Verify:** gates A + B (lint, knip, both typechecks, both unit suites); `npm run test:prod-e2e -- --slice 31` all green on the build; full `test:prod-e2e`; update from the live version (`--slice update`): unsent milk arrives exactly once.
**Commit:** `fix(sync): a pull gives up only when nothing arrives for 30 s, so a slow first download can finish`

### 31.2 SyncPanel: "still downloading"

**Owns:** `client/src/components/molecules/SyncPanel.vue`, `client/src/stores/sync.ts` (expose "pull running" if not already), `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/SyncPanel.test.ts`.

- [x] Reuse what SyncPanel already shows for "not ready yet" (26.4); add the line only while a pull runs and the device is not ready.
- [x] Text in en and af, "device"/"toestel" words only.
- [x] Test: line shows during a pull on a not-ready device, hides after.

**Verify:** gates A + B; the big-slow scenario takes a screenshot of the panel during the download.
**Commit:** `feat(sync): sync panel says the farm's data is still downloading`

### 31.3 Docs

**Owns:** `docs/reference/offline-sync.md`, this plan, `PLAN.md` (Phase 31 status), `MEMORY.md` status line.

- [x] offline-sync.md: pull limits (first answer, stall, whole pull) and why there is no fixed timeout; harness runs behind a compressing proxy; the BIG farm.
- [ ] Mark the phase `(COMPLETE)` in `PLAN.md` once deployed.

**Commit:** `docs(sync): pull stall limit, compressed harness`

## Risks & Open Questions

- **Progress events on compressed answers:** if a browser fired `onDownloadProgress` only at the end, the stall limit would cancel a working download after 30 s. 31.T proves it on Chromium through gzip; for Safari and old Android Chrome the 60 s first-answer limit does not depend on progress, so the worst case equals today. If in doubt, the stall limit can start counting only after the first progress event (already the design).
- **Saves during a 5-minute download:** they compete for the same thin link and will mostly be kept on the device after 8 s and sent later. That is the Phase 26 design; big-slow-save proves nothing is lost. It may make the device show "weak" during the download: acceptable, and correct for the save.
- **Airtime:** a download that stalls at 90% still starts again from zero. Only a paged pull fixes that (out of scope); the stall limit at least stops the endless restarts while data flows.
- **Server time to build the answer:** not measured. If building 8.4 MB took near 60 s on the shared host, the first-answer limit would need to grow. 31.T logs the harness time; a read-only timing on the live server (same method as 2026-12-23) can confirm before 31.1 ships.
- **Smaller answer later:** if farms grow past ANGORA, even a working slow download gets long. Windowing old breeding events is the next step, as its own phase.

## Progress Log

- 2026-12-23: Measured on the live server, read-only (pull built from database reads; access log for bytes sent). Production compresses (LiteSpeed), ANGORA 8.4 MB → ~740 KB; breeding events 82%. User: plan after Phase 29.
- 2026-12-24: Plan written against main 713f6c00.
- 2026-12-24: User chose all three recommendations (limits 60 s / 30 s / 20 min; nginx compression in the harness, production unchanged; SyncPanel download line). Ready to build.
- 2026-12-24: 31.T on today's code (before 31.1), numbers: BIG farm full pull 8.41 MB raw / 927 KB gzip (ANGORA 8.4 MB / 840 KB). big-slow: never finished in 741 s, 5 pull requests, each cut at 60 s with ~139 KB on the wire. big-slow-save: not finished after 742 s, 4 pull requests (the milking still arrived once). big-stall: gave up while bytes still arrived (0 s after the last bytes). 26.4 `slow()`: not finished after 241 s.
- 2026-12-27: 31.1 + 31.2 + 31.3 built. With the build: big-slow finishes in 412 s with exactly 1 pull request, 927 KB on the wire; big-slow-save finishes in 391 s, milking once, no conflicts; big-stall gives up 30 s after the last bytes, shows weak, finishes on good signal; 26.4 `slow()` passes. Update test (unsent milk exactly once) 40/40.
- 2026-12-27: Harness findings: (1) the slow profile (CDP throttle) cannot stall a download already running: Chrome throttles per request, and a freeze of the proxy leaves ~750 KB buffered that keeps arriving; big-stall now uses a trickle relay that slows and stops the data at the source. (2) Two worktrees running the stack shared the Docker project name and wrecked each other's runs: the project name, build folder and live-src folder are now per project (`E2E_PROJECT`, default mh-prod-e2e-31). (3) `npm run test:prod-e2e:parallel` runs the whole suite as 7 groups at once (~20 min instead of 60-90).
- 2026-12-27: Review (auditor, diff mode): no blocker. Fixed: download line only when the farm never finished a download here; nginx client_max_body_size; parallel logs ignored. Not changed: stall timer uses wall clock, so a device that sleeps >30 s mid-download restarts (same as before, not a regression); "push keeps 60 s" is covered only by the unchanged push test in syncManager.test.ts.
