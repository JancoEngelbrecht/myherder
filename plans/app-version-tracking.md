# Phase 35: See Each User's Devices and App Version

> Status: DEPLOYED (2026-12-30, main 475ee04c), all 4 slices; minimum version check (MIN_APP_VERSION) off. COMPLETE.

Branch `phase-35-app-versions`, worktree `C:/projects/myherder.worktrees/phase-35` (from origin/main 0bd765df).

## Why

When a feature doesn't work for a farmer, we can't tell if their device is still on an old version. The app has no version number (`package.json` says `1.0.0` forever), and the server keeps no device details.

What the server has today, checked on prod 2026-12-29 for Kirslee (ANGORA admin):

- `sync_log` has a random `device_id` per push, but **every pull is logged as `device_id = 'unknown'`**. The client never sends `deviceId` on `GET /api/sync/pull` (`syncManager.ts` ~line 727), only on push. So 601 of his rows can't be tied to a device.
- His pushes came from 3 different device ids (2026-12-15, 12-18 to 12-24, 12-21 to 12-28). We can't tell which is a phone and which is a PC. They may even be one device: the device id lives in the farm's IndexedDB, so a database rebuild (`indexedDB.ts` ~line 170) makes a new one.
- His last request was 2026-12-28 13:17 UTC. Phase 33, Phase 34 and the Reference generator screen went out 2026-12-29 ~12:42 UTC, so he has none of them. Whether he tapped Update on 12-28 is unknowable. That is the gap this phase closes.

## What changes

1. **Every build gets a version.** The build stamps a version like `2026-12-29.1442-0bd765df` (UTC build time + git short sha) into the app. It also writes `client/dist/version.json` so the server knows the newest version.
2. **The app reports itself.** Every API request carries `X-App-Version`, `X-Device-Id` and `X-App-Installed` headers.
3. **The server remembers each device.** `/api/sync/pull` and `/api/sync/push` save one row per (farm, user, device) in a new `app_devices` table: version, a short device description from the user agent ("Android 14 · Chrome 131", "iPhone · Safari", "Windows · Edge"), whether it runs installed (home-screen app) or in a browser tab, and first/last seen times.
4. **Old apps show up too.** A request with no version header comes from a build before this phase. It is saved with `app_version = null` and shown as "Old version". Right after deploy, every device that hasn't updated shows up this way.
5. **Admins see it.** User Management gets a "Devices" section per user: device, version, last seen, and an **Up to date / Behind / Old version** badge. Super admins get a cross-farm list in System Health, so any farm can be checked from one screen.
6. **Farmers can read it out.** The Profile screen shows "App version 2026-12-29.1442" at the bottom.
7. **Pull logs the device.** The client sends `deviceId` on pull, so `sync_log` stops saying `unknown`.

Not in scope: push messages about updates (user said no, 2026-12-29), device names chosen by users. Slice 4 adds a minimum version check for sync (off by default).

## Design decisions

- **Version format:** `YYYY-MM-DD.HHmm-<sha>`, built in `client/vite.config.js` with `define: { __APP_VERSION__ }`. Git sha from `git rev-parse --short HEAD`, `nogit` if git fails. A build with uncommitted changes carries the last commit's sha, which is fine. The `test` block lives in the same config, so Vitest gets the define automatically. Typed in `client/env.d.ts`: `declare const __APP_VERSION__: string`.
- **Newest version on the server:** a tiny Vite plugin writes `dist/version.json` (`{ "version": "..." }`) in `closeBundle`. `server/helpers/appVersion.ts` reads `path.join(__dirname, '../../client/dist/version.json')` (same base as `clientDist` in `server/app.ts:91`) with an mtime check, and returns `null` when the file is missing (dev/test). A deploy replaces `client/dist`, so the server picks up the new value without a restart.
- **Status** (`versionStatus(v, current)`): `app_version` null → `old`; current unknown → `unknown` (show the version, no badge); equal → `current`; **anything else → `behind`**. Inequality, not `<`: after a rollback a device must not count as "ahead".
- **Recording rule** (`recordDevice(req)`):
  - device id = `X-Device-Id` header, else the push body's `deviceId`, else `legacy-<sha256(user_id + user agent), 16 hex>` (old app pulls send neither).
  - `app_version` is written **only when `X-App-Version` is present**. A request without it (old app, or the service worker's background push in `client/public/sw-custom.js`, which Vite doesn't build) updates `last_seen_at` but never sets the version to null on an existing row. A new row without the header starts as null.
  - `platform`, `browser`, `user_agent` refresh on every write; `installed` only when the header is present.
- **Device id follows the farm database.** `ensureDeviceId()` reads from the current farm's Dexie DB, which is swapped on farm switch (`indexedDB.ts` ~line 110) and on recovery (~line 170). The interceptor keeps the id in a module variable **tagged with the DB name it came from**, and reloads it when the name changes. Never block a request on IndexedDB: if the id isn't loaded yet, send the request without `X-Device-Id` and start loading it.
- **Where it's saved:** only the two sync routes (they run every few minutes while the app is open), not a global middleware. That keeps writes low and away from the login path. Upsert with `onConflict(['farm_id','user_id','device_id']).merge()`, which works on SQLite and MySQL.
- **Throttle:** skip the write when the stored row has the same version and `last_seen_at` is under 5 minutes old (one read, usually no write).
- **User agent parsing:** a small home-made helper (`server/helpers/deviceLabel.ts`, about 40 lines, regex for Android/iOS/Windows/macOS/Linux + Chrome/Edge/Firefox/Safari/Samsung). No new dependency (safe-upgrades rule). The raw UA is kept, cut to 255 chars, for debugging.
- **Legacy rows in the list:** hide a `legacy-` row when the same user has a tracked (non-legacy) row with a later `last_seen_at`. Retention removes it later.
- **Not a farm record:** `app_devices` isn't in `DOMAIN_TABLES` of `server/tests/architecture.test.ts`, so writing it from `server/services/appDevices.ts` needs no allow-list change (same as `sync_log`, `push_subscriptions`).
- **Retention:** `cron:retention` deletes `app_devices` rows not seen for 180 days. The column holds ISO strings, so use an **ISO cutoff** (`new Date(...).toISOString()`), not the job's `toDbTimestamp()` `'YYYY-MM-DD HH:MM:SS'` format.
- **Permissions:** the farm list is admin-only (the `users` router already applies `requireAdmin` + `tenantScope`). The cross-farm list is super_admin only (the System Health router, mounted at `/api/system`, applies `requireSuperAdmin`). Workers see only their own version on Profile.
- **Privacy:** no IP addresses, no location. Device label + version + times only.

## Slices

Each slice ships something you can see working, with its own tests.

### Slice 1: The app reports its version, the server remembers the device

Client:

- `client/vite.config.js`: compute `APP_VERSION`, add `define`, add the `version.json` plugin.
- `client/env.d.ts`: declare `__APP_VERSION__`.
- `client/src/services/api.ts` request interceptor: set `X-App-Version`, `X-Device-Id` (DB-name-tagged cache, see Design), `X-App-Installed: 1` when `matchMedia('(display-mode: standalone)').matches`. **Safety rule 1:** this interceptor runs on every API call. All the new header code sits in its own `try/catch` that only drops the headers on error: the request always goes out, with its `Authorization` header, exactly as today. The interceptor stays synchronous (no `await`); the device id loads in the background (`ensureDeviceId().then(...).catch(() => {})`).
- `client/src/db/indexedDB.ts`: export the current DB name (or a "db changed" counter) so the interceptor can tell when its cached id is stale. Touch nothing else.
- `client/src/services/syncManager.ts` pull: add `deviceId` to `params` **only when it can be read**. **Safety rule 2:** `const deviceId = await ensureDeviceId().catch(() => null)`; set `params.deviceId` only if it is a string. A failing IndexedDB read never stops the pull: the server already accepts a pull without it (`pullQuerySchema`, `deviceId` optional) and logs `unknown` as today.
- `client/src/views/ProfileView.vue`: a muted line at the bottom, "App version {v}". i18n `profile.appVersion` en "App version {v}", af "Toep-weergawe {v}".

Server:

- Migration `054_create_app_devices.js` (053 is the latest on main; recheck at build time): `id` uuid PK, `farm_id` NOT NULL (FK farms), `user_id` NOT NULL (FK users), `device_id` string(64) NOT NULL, `app_version` string(40) nullable, `platform` string(40), `browser` string(40), `installed` boolean default false, `user_agent` string(255), `first_seen_at` string(30), `last_seen_at` string(30) (ISO, like `push_subscriptions`). Unique `(farm_id, user_id, device_id)`, index `(farm_id, last_seen_at)`.
- `server/helpers/deviceLabel.ts`: `parseUserAgent(ua) → { platform, browser }`.
- `server/helpers/appVersion.ts`: `currentAppVersion()`, `versionStatus(v, current)`.
- `server/services/appDevices.ts`: `recordDevice(req)` (rules in Design); **never throws** (try/catch + `console.error`, like `logSync`), so a failed write never breaks a sync.
- `server/routes/sync.ts`: call `recordDevice(req)` in push and pull, inside the same try that guards `logSync`.
- `server/routes/farms.ts` hard delete (~line 543, next to `push_subscriptions`): `await trx('app_devices').where('farm_id', farm.id).del()`. Without it, MySQL refuses to delete a farm that has recorded devices (FK).

Tests:

- Server `server/tests/appDevices.test.ts`: pull with headers creates a row and logs the real deviceId in `sync_log`; a second pull within 5 min doesn't write; a version change writes; a headerless pull makes a `legacy-` row with null version; a headerless push with a known body `deviceId` keeps the stored version; a write failure doesn't fail the sync; `versionStatus` cases (null, unknown current, equal, older, newer → behind); `parseUserAgent` table test (Android Chrome, iPhone Safari, Samsung Internet, Windows Edge, Mac Safari, empty UA). Farm hard delete with an `app_devices` row succeeds (extend the existing farm delete test).
- Client: `apiSessionRefresh.test.ts` or a new `apiHeaders.test.ts`: headers set; `X-Device-Id` left out until loaded; the id reloads after a DB switch; **safety rule 1: when the header code throws (e.g. `matchMedia` or `ensureDeviceId` mocked to throw), the request still goes out with its `Authorization` header and no new headers.** `syncManager.test.ts`: pull sends `deviceId`; **safety rule 2: when `ensureDeviceId` rejects, the pull still runs and saves its data, with no `deviceId` param.** `ProfileView.test.ts`: shows the version.

**Verify (observable):** `npm run build` → `client/dist/version.json` exists. Start the server, log in, open Profile: it shows the same version. After one sync, `node -e` on `dev.sqlite3` shows one `app_devices` row with that version, a real platform/browser, and `sync_log` pull rows with the device id, not `unknown`. Then `npm test -- --testPathPatterns="appDevices|sync|farms|architecture"`, `cd client && npx vitest run src/tests/apiSessionRefresh.test.ts src/tests/syncManager.test.ts src/tests/ProfileView.test.ts`, `npm run lint`, `npm run typecheck`, `npm --prefix client run typecheck`.

Because `api.ts` changes, also run `npm run test:weak-signal` (build the client first) before the push.

**Commit:** `feat(devices): the app reports its version, the server remembers each device`

### Slice 2: Admins and super admins see the devices

Server:

- `GET /api/users/devices` in `server/routes/users.ts`, placed **before** `GET /:id` (~line 116): rows for `req.farmId`, joined to `users` with `users.deleted_at IS NULL` (deleted users left out). Response `{ current_version, devices: [{ user_id, device_id, platform, browser, installed, app_version, status, first_seen_at, last_seen_at }] }`, newest first, legacy rows hidden per the Design rule, `installed: Boolean(row.installed)` (MySQL returns 0/1).
- `GET /api/system/devices` in `server/routes/systemHealth.ts`: same rows across farms + `farm_name`, `username`; optional `?farm_id=` and `?status=behind|old`; capped at 500 rows.

Client:

- New `client/src/components/molecules/DeviceList.vue` (required: `UserManagement.vue` is already 665 lines). Props: devices, show user/farm columns. Badge per device: green Up to date, amber Behind, red Old version. Check `client/src/style.css` badge classes first (`role-badge` in ProfileView is one). Dates with `formatDateTime()`.
- `client/src/views/admin/UserManagement.vue`: fetch `/users/devices` once, group by `user_id`, a collapsible "Devices (n)" per user using `DeviceList`.
- `client/src/views/super/SystemHealthView.vue`: a "Devices" card listing behind/old devices across farms, using `DeviceList`.
- i18n en + af under `devices.*`: `title` ("Devices" / "Toestelle"), `upToDate` ("Up to date" / "Op datum"), `behind` ("Behind" / "Agter"), `old` ("Old version" / "Ou weergawe"), `installed` ("Installed app" / "Geïnstalleerde toep"), `browser` ("Browser tab" / "Blaaier-oortjie"), `lastSeen` ("Last seen" / "Laas gesien"), `none` ("No devices yet" / "Nog geen toestelle nie"). User texts say "device" / "toestel", never "phone".

Tests:

- Server (in `appDevices.test.ts`): farm isolation on `/api/users/devices`; worker gets 403; deleted user's devices left out; legacy row hidden once a newer tracked row exists; super_admin list on `/api/system/devices` with `?status=behind`; farm admin gets 403 there.
- Client: `DeviceList` badges (new test), `UserManagement.test.ts` shows a user's devices, `SystemHealthView.test.ts` shows the card.

**Verify (observable):** as admin, User Management shows the device from Slice 1 as "Up to date". Change `client/dist/version.json` by hand → it shows "Behind". As a worker, `GET /api/users/devices` → 403. Then the Slice 1 commands plus `cd client && npx vitest run src/tests/UserManagement.test.ts src/tests/SystemHealthView.test.ts src/tests/DeviceList.test.ts`.

**Commit:** `feat(devices): admins see each user's devices and whether they are behind`

### Slice 3: Retention, docs, MySQL

- `server/cron/retention.js`: delete `app_devices` with `last_seen_at < <ISO cutoff 180 days>` (`deleteInBatches` works: the table has `id`); count it in `--dry-run`; update the doc comment. `server/tests/retention.cron.test.ts`: a 181-day-old row goes, a 179-day-old row stays.
- `docs/reference/api.md`: the two new routes and the three headers. `docs/reference/offline-sync.md`: version stamp, `version.json`, how "behind" is worked out, the device id following the farm DB.
- `npm run test:mysql` (new table, upsert, FK on farm delete).

**Verify:** `npm run cron:retention -- --dry-run` prints the `app_devices` count; `npm test -- --testPathPatterns=retention`; `npm run test:mysql` green.

**Commit:** `chore(devices): trim old devices, document version tracking`

### Slice 4: Minimum version check (too-old devices told to update)

Added 2026-12-29 at the user's request, audited the same day (fixes below are in). Not built yet.

**Why:** a device that stays on an old version can still sync. The usual case: the farmer sits on the milking screen for an hour, and an update never applies on a form screen. If a later deploy changes what the server accepts, that old device could send data the new server refuses. The check turns old versions away _before_ that happens, while their data waits safely on the device. Any device that can reach the server can also download the update, so being refused only lasts until the update applies.

**Server rules:**

- **Off by default.** Server env var `MIN_APP_VERSION` (e.g. `2026-12-29.1442`). Unset or empty = no check, so this slice changes nothing until we set it. We set it on prod only for a deploy that old versions must not sync with. On cPanel a changed env var needs a Passenger restart (`touch tmp/restart.txt`).
- **Never lock everyone out.** `minAppVersion()` in `server/helpers/appVersion.ts` returns the minimum only when it is not higher than `currentAppVersion()` (the live build). Minimum higher than the live build (typo, or a rollback after setting it), or live build unknown → check off, `console.warn` once per value. So a rollback can never refuse the build that is live.
- **Only the two sync routes:** `GET /api/sync/pull` and `POST /api/sync/push`. `/api/sync/health` stays unchecked (connection probing uses it). REST routes are **not** checked: a refused online save throws in `writeThrough` (`offlineWrite.ts` `queueOnNoAnswer`) and the typed form would fail to save. So a breaking change must still keep REST accepting the old shape; the check covers sync only.
- **Compare:** versions are `YYYY-MM-DD.HHmm-<sha>`. `isTooOld(v, min)`: a version that fails the existing `VERSION_RE` (from `server/services/appDevices.ts`, move it to `appVersion.ts` and import it back) is too old; otherwise compare the first 15 chars (`YYYY-MM-DD.HHmm`) as strings, older than the minimum = too old.
- **No header = too old** when the check is on. That catches apps from before Phase 35. The service worker's background push sends the header too (see Client), so its pushes are not refused for that reason.
- **Answer: `429` with `{ error, code: 'APP_UPDATE_REQUIRED', min_version }`.** Not 426 or 400, on purpose: every built version (`isBatchFault` in `syncManager.ts` ~line 520 and `sw-custom.js` ~line 239) treats any other 4xx as "this data is bad" and counts it toward `MAX_ATTEMPTS = 5`, after which the entries land in the failed list. 401 logs the user out (`api.ts` ~line 121), 5xx marks the server as down. Only 429 is left "queued untouched", so **old apps already in the field keep every unsent change** and retry later. The push rate limiter's own 429 has no `code`, which is how the client tells them apart. No `Retry-After` (no client reads it).
- **Placement** in `server/routes/sync.ts`: push: right after `authenticate`/`tenantScope` and body validation, **before** the transaction. Pull: after query validation, **before** `pullData`. On refusal, inside a try/catch like today's: `recordDevice(req, deviceId)` (so the admin Devices list shows the refused device and its version) and `logSync(..., 'failed', 'APP_UPDATE_REQUIRED', ...)` (`sync_log.status` only allows success/partial/failed; no migration), then answer 429. Nothing in the refused push is applied.

**Client (new builds):**

- **Version for the service worker.** Whenever a farm database opens (`client/src/db/indexedDB.ts`: first open, farm switch and recovery, next to how `deviceId` lives in `syncMeta`), write `syncMeta` key `appVersion` = `__APP_VERSION__`. `sw-custom.js` `pushWith()` reads it in the same read transaction as `deviceId` and sends `X-App-Version` when present. If it can't read it, it sends none: refused, data stays queued, the app sends it when opened.
- **Flag, not a call.** `syncManager.ts` exports an `updateRequired` ref (like the other sync state). Push or pull answered with 429 + `code: 'APP_UPDATE_REQUIRED'` → set it. A sync that gets through clears it. The push keeps its existing 429 path (entries untouched); the pull throws as today. syncManager does **not** call the update itself: the service worker registration lives in `useAppUpdate`.
- **Mark online.** That answer proves the server is reachable: call `markOnline()` so the app doesn't show "weak signal" while it is refused. Keep it out of `isOfflineError` and the `[sync] unexpected failure` log.
- **First download after login.** `initialSync` answered with `APP_UPDATE_REQUIRED`: set the flag and stop, no empty herd and no broken login. The banner explains.
- **Start the download.** `pollForUpdates()` in `client/src/composables/useAppUpdate.ts` also returns its `check` function; `useAppUpdate()` exposes `checkNow()` and `updateRequired`. `UpdateBanner` watches `updateRequired` and calls `checkNow()` once when it turns on.
- **Banner** (`client/src/components/molecules/UpdateBanner.vue`), a new `v-if` branch shown while `updateRequired` is set, checked before the normal `needRefresh` branch:
  - update not downloaded yet (`!needRefresh`): `sync.updateRequired` + `sync.updateDownloading`, no button (`applyUpdate()` does nothing before the download).
  - downloaded, form screen: `sync.updateRequiredForm`, no button (an update never applies on a form screen).
  - downloaded, other screen: `sync.updateRequired` + the existing Update button.
- Builds older than this slice show no special message: they just don't sync until they update, and keep their data.
- **i18n** en + af under `sync.*`:
  - `updateRequired`: "This version of the app is too old to sync. Your recordings are safe on this device. Update to send them." / "Hierdie weergawe van die toep is te oud om te sinkroniseer. Jou opnames is veilig op hierdie toestel. Dateer op om dit te stuur."
  - `updateDownloading`: "Downloading the update…" / "Laai die opdatering af…"
  - `updateRequiredForm`: "This version of the app is too old to sync. Your recordings are safe. Finish and leave this screen to update." / "Hierdie weergawe van die toep is te oud om te sinkroniseer. Jou opnames is veilig. Voltooi en verlaat hierdie skerm om op te dateer."

**Files (owns):** `server/helpers/appVersion.ts` (`minAppVersion`, `isTooOld`, `VERSION_RE`), `server/services/appDevices.ts` (import `VERSION_RE`), `server/routes/sync.ts` (the check), `client/src/db/indexedDB.ts` (write `syncMeta.appVersion` on open), `client/public/sw-custom.js` (send the header), `client/src/services/syncManager.ts` (`updateRequired`, 429 code handling, `markOnline`, `initialSync`), `client/src/composables/useAppUpdate.ts` (`checkNow`, `updateRequired`), `client/src/components/molecules/UpdateBanner.vue`, `client/src/i18n/{en,af}.json` (`sync.updateRequired*`, `sync.updateDownloading`), `.env.example` (`# MIN_APP_VERSION=`), `docs/reference/api.md` (429 `APP_UPDATE_REQUIRED` on push + pull), `docs/reference/offline-sync.md` (how and when to set it, the restart, the lock-out guard), and the tests below.

**Tests:**

- Server (`server/tests/appDevices.test.ts` or a new `minAppVersion.test.ts`): check off (env unset) → headerless and old pulls/pushes work as today; check on → older version refused with 429 + `APP_UPDATE_REQUIRED`, equal and newer allowed, headerless refused, malformed version refused; **minimum higher than the live version (and live version unknown) → check off**; a refused push applies nothing (no record written) and logs `sync_log` `failed` with `APP_UPDATE_REQUIRED`; a refused request still updates `app_devices`; `/api/sync/health` never refused; `isTooOld` table test.
- Client `syncManager.test.ts`: a refused push leaves every queue entry exactly as it was (`attempts`, `sent`, `lastError` unchanged) and sets `updateRequired`; a refused pull keeps local data, sets the flag and marks the connection online; the flag clears after a good sync; the rate limiter's plain 429 does **not** set the flag; `initialSync` refused → flag set, no crash.
- `UpdateBanner` / `useAppUpdate.test.ts`: the three banner states; `checkNow()` called once when the flag turns on.
- `swPush.test.ts`: the service worker sends `X-App-Version` from `syncMeta.appVersion` and leaves entries untouched on the 429. An `indexedDB` test (or `syncFarmSwitch.test.ts`): `appVersion` is written on open and after a farm switch.
- **Old-build safety (the key test), in `swParity.test.ts`:** both copies of `isBatchFault` (app and service worker) answer `false` for 429, so a 429 never raises `attempts`. If anyone later changes how 429 is treated, this test fails.

**Verify (observable):** `MIN_APP_VERSION` unset → sync works. Set it above the live version → sync still works and the server logs the warning (lock-out guard). Set it to the live version, then run an older build: record a milking offline, go online → banner says too old / downloading, connection shows online, the milking is still in the queue with `attempts` 0. Let the update apply → the milking syncs and the banner goes. Then the Slice 1 commands + `cd client && npx vitest run src/tests/swParity.test.ts src/tests/swPush.test.ts src/tests/useAppUpdate.test.ts` + `npm run test:weak-signal` (sync paths change).

**Commit:** `feat(devices): too-old app versions are told to update instead of syncing`

## Agent protocol

Claim a slice on the board → do it → run Verify → commit only the paths that slice owns → mark DONE with the sha.

| Slice | Depends on | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Status        |
| ----- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 1     | -          | `client/vite.config.js`, `client/env.d.ts`, `client/src/services/api.ts`, `client/src/db/indexedDB.ts` (DB name export only), `client/src/services/syncManager.ts` (pull params only), `client/src/views/ProfileView.vue`, `client/src/i18n/{en,af}.json` (`profile.appVersion`), migration 054, `server/helpers/{deviceLabel,appVersion}.ts`, `server/services/appDevices.ts`, `server/routes/sync.ts`, `server/routes/farms.ts` (one line), their tests | DONE b13d3268 |
| 2     | 1          | `server/routes/users.ts` (new route), `server/routes/systemHealth.ts` (new route), `client/src/components/molecules/DeviceList.vue`, `client/src/views/admin/UserManagement.vue`, `client/src/views/super/SystemHealthView.vue`, `client/src/i18n/{en,af}.json` (`devices.*`), their tests                                                                                                                                                                | DONE 65072772 |
| 3     | 1          | `server/cron/retention.js`, `server/tests/retention.cron.test.ts`, `docs/reference/api.md`, `docs/reference/offline-sync.md`                                                                                                                                                                                                                                                                                                                              | DONE fda921e6 |
| 4     | 1, 2       | see Slice 4 "Files (owns)"                                                                                                                                                                                                                                                                                                                                                                                                                                | DONE 4dedddcc |

Slice 3 can run alongside Slice 2 (no shared files), but its docs should describe Slice 2's routes, so finish the docs after Slice 2.

**Never touch:** files owned by other in-flight branches (phase-25 to 32 worktrees, late-morning, fix/\* worktrees). The main checkout `C:/projects/myherder` holds another session's uncommitted work: build here, in the phase-35 worktree.

**Deploy:** ask the user right before the push (no deploy during milking). Rebuild `client/dist`. Old devices only show up once they sync after the deploy (as "Old version"); their first sync on the new build creates a tracked row, and the legacy row then hides.

## Open questions

- Should a worker see a "please update" hint on their own device when it's behind? (Not in scope; the update banner already offers it once the new build has downloaded.)

## Progress log

- 2026-12-29: plan written. Prod check for Kirslee: last seen 2026-12-28 13:17 UTC, before today's deploys; pulls logged as `unknown` device.
- 2026-12-29: audited against origin/main 0bd765df. 3 must-fix items added: farm hard delete clears `app_devices`, System Health route is `/api/system/devices`, device id cache follows the farm DB. Also: simpler legacy/version rule, status = inequality, `DeviceList` molecule required, deleted users left out, re-cut into 3 vertical slices with tests per slice, af "Toep-weergawe", ISO retention cutoff, `Boolean(installed)`, unique key includes `farm_id`.
- 2026-12-29: two safety rules added at the user's request: the new header code in `api.ts` is wrapped so it can never stop a request; the pull sends `deviceId` only if it can be read, so it can never stop a pull. Tests for both; weak-signal run added before the push.
- 2026-12-29: Slice 1 DONE (b13d3268). Device id cache keyed by a DB "generation" counter (`currentDbGeneration()`, raised on farm switch, recovery and logout), not the DB name: recovery keeps the name but makes a new id. The interceptor never opens a closed DB to read the id. `eslint.config.js` got `__APP_VERSION__` as a global. `APP_VERSION_FILE` env lets tests point the server at their own version.json (client/dist is committed). The pull also logs the `X-Device-Id` header when the query has none.
- 2026-12-29: Slice 2 DONE (65072772). Both routes share `listDevices()` in `server/services/appDevices.ts`. A legacy row stays when its last sighting equals the tracked one's (hidden only when the tracked row is strictly later). Extra i18n: `devices.unknownDevice`, `systemTitle`, `systemHint`, `allUpToDate`. The System Health card loads with its own request, so a failure leaves only the card out. Badges reuse `.badge-active` / `.badge-dry` / `.badge-sick`.
- 2026-12-29: Slice 3 DONE (fda921e6). `npm run test:mysql` needs `TZ=UTC` set in the shell on a SAST machine (without it 8 date-heavy files fail by 2 h, none device-related); with it 63/63. Note: the pre-commit hook rebuilds and stages `client/dist` when client files change, so the Slice 1 and 2 commits also carry a dist build.
- 2026-12-29: all checks green (npm test 1466, client 2055, lint 0 errors, both typechecks 0, test:mysql 63/63 with TZ=UTC, test:weak-signal 67/67 PASS). client/dist rebuilt. Status: BUILT, /code-review pending, not pushed.
- 2026-12-29: Slice 4 (minimum version check) added at the user's request, after deciding against push-to-update. Answers 429 so builds already in the field keep their unsent changes. Needs an audit, then build, before the /code-review of the phase.
- 2026-12-29: Slice 4 audited, PASS WITH CHANGES, fixes written in: lock-out guard (minimum above the live build = check off), check runs before any work (push before the transaction, pull before `pullData`) and logs `failed`, form-screen wording, banner without a button until the update has downloaded, syncManager sets a flag and the banner starts the download, `syncMeta.appVersion` written on every farm DB open, refused = online, `initialSync` handled, i18n under `sync.*`, the 429 key test lives in `swParity.test.ts`.
- 2026-12-30: Review fixes 40afe875 + c920a766: device id single-flight + rw transaction; deterministic app version; deploy fetch-depth 0.
- 2026-12-29: Slice 4 BUILT. Checks: npm test 1489, client 2069, lint 0 errors, both typechecks 0. Not yet run: test:weak-signal, test:mysql. Changes from the plan: the stamp check is its own strict rule in `appVersion.ts` (`stampOf`), not the loose `VERSION_RE`, so a `src-<hash>` version (the other session's new no-git fallback) counts as no stamp: live build like that = check off; an app sending one = refused. The UpdateBanner reads `updateRequired` from syncManager directly; `useAppUpdate` only adds `checkNow()`. Version-for-SW is written by a Dexie `ready` hook in `createDb`. SW tests live in `swLaterChanges.test.ts` (its harness runs the background push), not `swPush.test.ts`.
- 2026-12-30: Slice 4 committed 4dedddcc. Found + fixed: the pre-commit build stamped a wrong version (2026-12-16.0922-62578bb3) because the hook sets GIT*DIR and git then read `client/src` as the root's `src`; `vite.config.js` now drops GIT*\* for its git calls (3303bc6c), dist rebuilt e5505540 (`2026-12-30.0710-3303bc6c`). The deploy build was never affected (CI builds outside a hook). Checks: npm test 1489, client 2071, lint 0 errors, both typechecks 0, test:mysql 64/64 (TZ=UTC), test:weak-signal 68/68 PASS. Status: phase BUILT, one /code-review of the whole phase pending, not pushed.
- 2026-12-30: /code-review of the whole phase: 2 findings, both fixed in 34b19b0e (dist 59697e72). (1) the Dexie `ready` handler that saves `syncMeta.appVersion` is now sticky: a plain one ran only on the first open, so after logout + login to the same farm background pushes went without a version. (2) `listDevices` filters status and hides legacy rows in SQL before the 500 cap; new `status=stale` (behind or old), sent by System Health, so long-unseen devices that are behind are never cut. Checks: npm test 1492, client 2072, lint 0 errors, typechecks 0, test:mysql 64/64. test:weak-signal not re-run (last run 68/68 before these fixes). Status: reviewed, ready to push.
- 2026-12-30: full test round before the push. Weak-signal got a `tooold` scenario (93185cf2; real browser, X-App-Version rewritten for page + service worker: refused push and pull, queue untouched, banner, header settles on pending, sent once after the update) and every scenario now runs with MIN_APP_VERSION = the build (an up-to-date app is never refused); its test server lifts the login limit (8a92ccd5). origin/main (calf tags, 3e01f446) merged 7559a12b, dist a5a1977f (`2026-12-30.1011-7559a12b`). On the merged code: npm test 1492, client 2080, lint 0 errors, typechecks 0, test:mysql 64/64, test:weak-signal 81/81, test:prod-e2e 436/436, test:prod-e2e --update-from origin/main 40/40 (unsent work on the live app survives the update). Ready to push.
