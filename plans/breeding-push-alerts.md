# Phase 20D: Breeding push notifications

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: IN PROGRESS — decisions locked 2026-12-14
> Depends on: [20B Melk](melk-calving-phase.md) (calving rules in `server/services/writes/breedingEvents.ts`, used for mute reset)
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first; offline mute/unmute needs delete tombstones
> Siblings: [20A Quick wins](farmer-quick-wins.md) · [20C Bulk treatment](bulk-treatment.md)
> Ported from: mycultivar (`helpers/pushNotification.ts`, `routes/push.ts`, `composables/usePushNotifications.ts`, `public/sw-custom.js`)

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                                           |
| ------------- | --------------------------------------------------------------- |
| Status        | IN REVIEW                                                       |
| Current slice | All slices built; release checklist done except prod items      |
| Branch        | `phase-20d`                                                     |
| Last commit   | —                                                               |
| Last updated  | 2026-12-16                                                      |
| Blockers      | — (20B/20C/20E on main; migration 044 free, checked 2026-12-16) |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Owns** (stage only these): `package.json`/`package-lock.json` (`web-push` only), `server/config/env.ts`, `.env.example`, `server/migrations/044_create_breeding_alerts.js`, `server/services/breedingDueService.ts`, `server/services/breedingAlertSender.ts`, `server/services/writes/breedingAlertMutes.ts`, `server/services/writes/index.ts` (one registry line), `server/services/writes/breedingEvents.ts` (mute reset only), `server/helpers/pushNotification.ts`, `server/routes/{push,breedingAlerts,breedingEvents}.ts`, `server/routes/farms.ts` (hard-delete list), `server/cron/{breedingAlerts,retention}.js`, `server/tests/architecture.test.ts` (`DOMAIN_TABLES` line), `client/public/sw-custom.js`, `client/src/composables/usePushNotifications.ts`, `client/src/stores/breedingAlerts.ts`, `client/src/services/offlineCrud.ts` (entity union only), `client/src/db/indexedDB.ts`, `components/molecules/AlertMuteToggles.vue`, `ProfileView.vue`, `admin/SettingsView.vue`, `AnimalReproView.vue`, `BreedingNotificationsView.vue`, `BreedingHubView.vue`, `client/src/i18n/{en,af}.json`, related tests, `docker/push-e2e/**`, `scripts/push-e2e.js` + its `package.json` script line, this plan file.

**Rules**

- **Who gets alerts:** active farm users with `can_log_breeding` (admins included) who tapped "Enable alerts on this device". The farm `breeding` feature flag must be on.
- **Shared phones: alerts follow the logged-in user; logout stops them** (decided by the user 2026-12-16). One phone = one user: every time the session user or farm changes (login, PIN, remember-me restore, switch farm, super-admin enter/exit) an already-granted phone is re-registered for the new user, or released when that user cannot get alerts; logout releases it (best effort, the browser subscription stays so the next login needs no prompt).
- **Admin farm-wide settings** (no per-user preferences):
  - master on/off
  - per type: on/off + days ahead. Types: `heat`, `preg_check`, `dry_off`, `calving`, `overdue`, `heifer_ready`
  - send times: 1–4 × `HH:MM`, default `06:00`
  - send days: default every day
- **One push per type** per send time, only if something is due:
  - the body shows ≤3 tags then "+N more"
  - tapping opens `/breed/notifications?type=<type>`
  - the `tag` replaces an older push of the same type
- **Per-cow per-type mute** (any `can_log_breeding` user). It stops phone alerts only; the in-app list shows 🔕. **It resets when a new cycle starts:** `calving`, `lambing`, `preg_check_negative`, `abortion`.
- **`heifer_ready`** (new type): a female cattle animal in phase `heifer`, not sold/dead, with **no** `ai_insemination`/`bull_service` event yet, whose age reaches the breed's **breeding age** (`breed_types.heifer_min_months`, relabelled in 20B; default 15) within `days_ahead`. She drops off automatically once her first insemination/service is logged.
- **Delivery (added 2026-12-16, user: "it must actually come through, at the time that was set"):**
  - Every push has a **TTL that ends at the farm's midnight** (an alert for today never shows tomorrow) and **`Urgency: high`** (Android Doze delivers it straight away).
  - A missed or late cron run still sends: a send time is due while it is **≤ 60 min in the past** and not yet delivered (catch-up window), not only in the last 15 min.
  - "Sent" is recorded **per phone** after the push service accepts it. A failed send (5xx, network) is retried on the next run inside the catch-up window; 404/410 removes the subscription.
  - "Today" for what's due is the **farm-local date** (Africa/Johannesburg), never the server's UTC date.
  - The phone reports back when it shows an alert (`shown_at`), so admins can see which phones really got it.
  - Phones that can't get web push are told so on the enable card instead of failing silently: no `PushManager` (e.g. Huawei without Google services), iPhone not opened from the Home Screen or below iOS 16.4, permission blocked.
- **Sender** = cPanel cron every 15 min (`*/15`), **not** in-process node-cron (LiteSpeed `lsnode` idles; see cpanel-deployment memory)

### Scope

**In scope**

- Device opt-in
- Admin settings
- Cron sender
- Per-cow mutes (online + offline)
- 🔕 badge
- Deep link to the filtered list

**Out of scope**

- Per-user preferences
- Withdrawal/health push
- Email/SMS

**Assumptions**

- `web-push` works on the server's Node 24 (it does in mycultivar)
- Farm timezone = Africa/Johannesburg for all farms (no per-farm timezone yet)

---

- [x] **Foundation: Shared "what is due" query** — `38de2eb6`
  - Why it can't be sliced: `/upcoming` and the cron sender must agree on what's due (DRY)
  - Files: `server/services/breedingDueService.ts` (new): `getDueByType(farmId, { today, daysAheadByType })` extracted from `server/routes/breedingEvents.ts` `GET /upcoming` (~lines 57–150) (`dateRangeQuery`, `latestPerCow`, dry-off status filter); `/upcoming` calls it with current constants
  - Also add `heifer_ready` to `getDueByType` and to `/upcoming` as a new `heifersReady` array (additive, so existing keys are unchanged). `BreedingNotificationsView.vue` gets a matching filter chip + section, and `BreedingHubView` counts it in the badge.
  - Verify: `/upcoming` existing tests unchanged and green; new tests: a heifer at breeding age with no service → listed; after an insemination → gone; a cow (has calved) → never listed; a breed with breeding age 13 is respected

- [x] **Slice 1: Device opt-in end-to-end (subscribe + test push)** — `62578bb3`
  - Files:
    - `package.json`: `web-push` (same version as mycultivar)
    - `server/config/env.ts`: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`; `.env.example`
    - `server/migrations/044_create_breeding_alerts.js`:
      - `push_subscriptions`: id, user_id, farm_id, endpoint TEXT, `endpoint_hash` CHAR(64) (sha256; MySQL can't UNIQUE a TEXT), p256dh, auth, created_at; UNIQUE (user_id, endpoint_hash)
      - `breeding_alert_settings`: farm_id PK, enabled, `types` JSON, `send_times` JSON, `send_days` JSON, updated_at
      - `breeding_alert_mutes`: id, farm_id, animal_id, event_type, muted_by, created_at; UNIQUE (animal_id, event_type)
      - `push_deliveries` (delivery fix): id, farm_id, `scope_key`, subscription_id, status (`sent`/`failed`), attempts, sent_at, shown_at NULL; UNIQUE (scope_key, subscription_id). Replaces the earlier per-type `push_notifications_sent` table: "sent" is now tracked per phone.
      - `push_subscriptions` also gets `last_seen_at` (updated on every app open)
    - `server/helpers/pushNotification.ts`: port (VAPID init, `sendPushToUser`, 410/404 cleanup) **plus** send options `{ TTL, urgency: 'high', topic: <type> }` (mycultivar sends none, so web-push's default TTL of 4 weeks applies). `TTL` = seconds until the farm's next midnight. Returns the status per subscription (sent / failed / gone).
    - `server/routes/push.ts`: `GET /vapid-key`, `POST /subscribe`, `POST /unsubscribe`, `GET /status`, `POST /test` (one test push to the caller), `POST /shown` (`{ delivery_id }` → sets `shown_at`; no permission beyond auth, own deliveries only), under tenantScope
    - `client/public/sw-custom.js`: **add** `push`, `notificationclick` and `pushsubscriptionchange` listeners only. `push` **always** calls `showNotification` (iOS/Chrome revoke a subscription that receives silent pushes), with `tag` = type and `renotify: true`, then best-effort `fetch('/api/push/shown')` with the payload's `delivery_id` (failure ignored). `pushsubscriptionchange` re-subscribes and posts the new subscription. The file already has `message`, `install`, `activate` and `sync` listeners from the PWA update work (prompt-based updates). Do not port mycultivar's `activate`/`clients.claim` or add `skipWaiting`.
    - `client/src/composables/usePushNotifications.ts`: port, trimmed (no per-type toggles). On app open, if permission is granted, re-send the current subscription (`/subscribe` is idempotent; refreshes `last_seen_at`, heals a changed endpoint). `support()` returns one of `ok | no-push-api | ios-needs-home-screen | blocked`.
    - `ProfileView.vue`: "Breeding alerts on this device" card (enable, status, test button, iOS "Add to Home Screen first" hint, blocked-permission hint)
    - `server/routes/farms.ts` hard-delete: include new tables
    - tests: subscribe idempotent, unsubscribe, tenant isolation, worker without `can_log_breeding` → 403; send options carry `TTL` ≤ seconds to farm midnight + `urgency: 'high'`; `/shown` sets `shown_at` only for the caller's own delivery; SW `push` handler (vitest, mocked `self.registration`) always shows a notification, even for a malformed payload
  - Verify: unit tests green. (Real-phone check deferred: user chose Docker-only testing on 2026-12-16; Slice 5 covers delivery end to end.)

- [x] **Slice 2: Admin breeding alert settings** — `2082513b`
  - Files:
    - `server/routes/breedingAlerts.ts` (new, mounted under tenantScope like the others): `GET /api/breeding-alerts/settings` (`can_log_breeding`), `PUT` (admin; Joi: days_ahead 0–30, times `HH:MM`, 1–4 times, days 1–7); defaults returned when no row exists
    - `admin/SettingsView.vue`: "Breeding alerts" section with master toggle, per-type toggle + days-ahead input, send times (add/remove), day chips
    - i18n (en + af)
  - Verify: PUT persists; invalid time → 400; worker PUT → 403; a new farm gets defaults

- [x] **Slice 3: Cron sender** — `ffae8336`
  - Files:
    - `server/cron/breedingAlerts.js`: entry like `retention.js` (own knex instance, `NODE_ENV=production`, `--dry-run`)
    - `server/services/breedingAlertSender.ts`. For each active farm with enabled settings + breeding flag:
      1. farm-local time and **farm-local date** (`Africa/Johannesburg`; `getDueByType` gets this date as `today`)
      2. a send time falls within `(now-60m, now]` (catch-up window, see Delivery rules) and today is a send day
      3. per enabled type → `getDueByType`, minus muted (animal, type), minus deleted animals
      4. `scope_key = farmId:date:HH:MM:type`; per recipient subscription, skip if `push_deliveries` already has it with status `sent`; otherwise insert/claim the row (unique violation from an overlapping run = skip), send, then set `sent` or `failed` (+`attempts`). `failed` rows are retried by later runs inside the window.
      5. build payload in each user's `language` (small en/af server string map); payload carries `delivery_id`, `type`, `url`
      6. send to recipient subscriptions with the Delivery send options
    - `server/cron/retention.js`: trim `push_deliveries` > 30 days
    - `server/cron/breedingAlerts.js` accepts `--now=<ISO>` **only** when `ALLOW_FAKE_NOW=1` is set (Docker test clock; production ignores it)
    - tests with fixed clock: window hit/miss, dedup on overlapping runs, muted excluded, empty type sends nothing, ≤3 tags + "+N", Afrikaans payload, flag off → nothing; late run at 06:40 still sends the 06:00 alert, a run at 07:01 doesn't; a failed send is retried once and then marked sent; due list at 00:30 SAST (22:30 UTC the day before) uses the SAST date
  - Verify: `--dry-run` on dev prints planned pushes per farm/type

- [x] **Slice 4: Per-cow mute (online + offline) + cycle reset + 🔕 in list** (commit b6043571)
  - Mute ids are deterministic so two phones muting the same thing offline don't create duplicates: `id = uuidv5(`${animal_id}:${event_type}`, MUTE_NS)`. Shared namespace constant in `server/helpers/constants.ts` + a client mirror.
  - Files:
    - `server/routes/breedingAlerts.ts`:
      - `GET /api/breeding-alerts/mutes?animal_id=`
      - `POST /mutes` `{ id, animal_id, event_type }` (idempotent upsert)
      - `DELETE /mutes/:id` (`can_log_breeding`)
    - `server/services/writes/breedingAlertMutes.ts` (new write service, same shape as the others: `entityType`, `table`, `readPermission: 'can_log_breeding'`, `create`/`update`/`remove`) registered in `server/services/writes/index.ts` `SYNC_ENTITIES`, which alone wires REST, `/sync/push` and `/sync/pull`. Hard deletes (unmute + cycle reset) call `recordTombstone()` from `writes/tombstones.ts`. Add `breeding_alert_mutes` to `DOMAIN_TABLES` in `server/tests/architecture.test.ts`. The route handlers call the service via `withWrite`.
    - migration 044: `breeding_alert_mutes` also gets `updated_at` (needed for incremental pull / LWW)
    - `client/src/db/indexedDB.ts`: `breedingAlertMutes: 'id, animal_id, event_type, updated_at'` (new schema version)
    - `client/src/stores/breedingAlerts.ts` (new, pattern: `stores/breedTypes.ts`): `mute()` / `unmute()` via `offlineCrud` (add `'breedingAlertMutes'` to its `entityType` union) or `writeThrough`. **Never call `enqueue` directly.** Unmute is a real delete (no `deleteDeactivates`).
    - `server/services/writes/breedingEvents.ts` (`applyStatusTransition`, extended in 20B): on cycle-reset events (`calving`, `lambing`, `preg_check_negative`, `abortion`), delete that animal's mutes, using the same tombstone path. The client store mirrors this locally when it logs those events offline, so the 🔕 disappears immediately.
    - `getDueByType` / `/upcoming` response: `muted: boolean` per item; offline, the client computes the same from Dexie
    - `components/molecules/AlertMuteToggles.vue` (new) on `AnimalReproView.vue`: one toggle per type
    - `BreedingNotificationsView.vue`: 🔕 badge on muted rows; preselect filter from `?type=`
    - tests: mute → excluded from sender, still in `/upcoming` with `muted:true`; calving (online + sync) clears mutes **and** an incremental pull returns their tombstones; a heat mute doesn't affect the calving alert; offline mute → queued → synced → sender respects it; two devices muting the same cow+type → one row
  - Verify: phone in airplane mode → mute heat for cow 123 → 🔕 shows → reconnect → next send has no 123 under heats; log her calving on another phone → mute gone on both after sync

- [x] **Slice 5: Docker end-to-end delivery test** (commit b3af7d14) (user, 2026-12-16: "test with docker")
  - Why: unit tests prove what gets sent; this proves a real push leaves the real server, through real web-push encryption, at the right farm time, on the production engine (MariaDB, server on UTC).
  - Files:
    - `docker/push-e2e/docker-compose.yml`:
      - `db`: `mariadb:11.4`, same `--sql-mode` as `scripts/test-mysql.js`
      - `app`: `node:24`, repo mounted read-only, `TZ=UTC`, `NODE_ENV=production`, `ALLOW_FAKE_NOW=1`, test VAPID keys; runs migrations then the server
      - `fakepush`: tiny Node server standing in for Google/Apple/Mozilla push. `POST /push/:id` records headers (`TTL`, `Urgency`, `Topic`, `Authorization` VAPID JWT) and the body, decrypts it with that subscription's private keys (`http_ece`, already a web-push dependency), and can be told to answer 201/500/410 per id. `GET /received` lists what arrived.
    - `scripts/push-e2e.js`: drives the stack over HTTP. It creates two farms, users (en + af, with and without `can_log_breeding`), animals with heats/calvings due, and subscriptions whose endpoints point at `fakepush` (keys made with node `crypto` ECDH). It runs `node server/cron/breedingAlerts.js --now=…` inside `app` at chosen moments, then checks `fakepush`.
    - `package.json`: `"test:push-e2e"` (compose up, run, compose down -v; exit code = result)
  - Cases (each a fresh scenario):
    1. On time: send time 06:00 SAST. Run at 05:59 → nothing; at 06:00 → one push per due type per phone; again at 06:15 → nothing new.
    2. Missed run: first run at 06:40 → the 06:00 alert goes; a 07:05 first run → it doesn't (window passed).
    3. Push service down: `fakepush` answers 500 → status `failed`; next run → sent once (no double).
    4. Dead phone: 410 → subscription deleted; the other phones of that user still get it.
    5. Headers: `Urgency: high`; `TTL` ≤ seconds to SAST midnight (06:00 run → ≤ 64 800); VAPID JWT `aud` = fakepush origin.
    6. Content: decrypted payload title/body in the user's language (en + af), ≤3 tags + "+N more", `url` = `/breed/notifications?type=<type>`, `delivery_id` present.
    7. Midnight: a calving due "today" checked at 00:30 SAST (22:30 UTC the day before) is treated as today.
    8. Who gets it: farm B's alerts never reach farm A phones; a user without `can_log_breeding` gets nothing; breeding flag off or master switch off → nothing; muted cow missing from the tag list (after Slice 4).
    9. Shown receipt: posting `/api/push/shown` with a received `delivery_id` sets `shown_at`; another user's id → 404.
  - Verify: `npm run test:push-e2e` green twice in a row (deterministic); containers removed afterwards.
  - Out of scope (deferred by the user 2026-12-16): real phones via a public HTTPS tunnel.

---

## Release

- [ ] CLAUDE.md: push + breeding-alerts endpoints, `muted` on `/upcoming`, `AlertMuteToggles`
- [ ] MEMORY.md: latest migration 044
- [ ] Full test suites, lint, typecheck, knip; rebuild `client/dist`
- [ ] Server (Claude via SSH): generate VAPID keys → `.env`; install crontab line `*/15 * * * *` for `breedingAlerts.js` (temp file → `crontab file`, never pipe), logging to `/home/myherder/logs/breeding-alerts.log`; `pkill lsnode`
- [ ] Help topic "Breeding alerts on your phone" (en + af), including the iOS Home Screen step

### Risks & Open Questions

- **iOS:** push needs iOS 16.4+ **and** the app added to the Home Screen (the enable card says so)
- **Phones without Google services (Huawei) and aggressive battery savers (Tecno, Itel, Xiaomi):** the first can't get web push at all, the second may delay it. The enable card explains; the in-app list stays the full record. Docker can't test this: real phones only.
- **cPanel cron `*/15`:** standard on cPanel; confirm on install. If it's limited to hourly, send times round to the hour.
- **Offline mute conflicts:** deterministic ids make two offline mutes of the same cow+type converge on one row (creates are idempotent by id). Mute-vs-unmute across two offline phones follows the 19.5 sync rules: a create re-sent after a delete gets `code: DELETED` and lands in the phone's conflict list (SyncPanel). Accept that, and add a test that documents it.
- **`web-push`** is a new production dependency, but it's the same version already running in mycultivar

---

## Deviations

> Anything built differently from this plan, and why. An agent must record a deviation here **before** committing it. Unrecorded deviations are treated as bugs in review.

- **Plan check (2026-12-16, fresh eyes):** the plan matches the code except for the items below; none is design-level.
- **Cron entry is `server/cron/breedingAlerts.ts`, not `.js`:** production runs compiled code from `dist/` (`tsc` with `include: ./**/*.ts` does not compile a standalone `.js`), and the sender and push helper are TypeScript. Prod command: `NODE_ENV=production node dist/cron/breedingAlerts.js`. `retention.js` stays plain JS.
- **`getDueByType(db, farmId, { today, daysAhead, types })` takes the knex instance** (the cron has its own, like `retention.js`); same for the push helper and the sender. New `server/helpers/farmTime.ts` holds the farm-local clock (`farmClock`, `addDays`). `/upcoming` now also uses the farm-local date instead of the UTC date (what Delivery rules say for "today"); `breedingUpcoming.test.ts` uses the same date.
- **Per-type window:** `days_ahead` of `overdue` means days back (default 30, as the in-app list). Defaults (same as the in-app windows): heat 7, preg_check 7, dry_off 14, calving 14, overdue 30, heifer_ready 30.
- **`heifer_ready` needs a date of birth** (no dob = no breeding age to reach). Candidates are uncalved female cattle in phase calf or heifer, never inseminated/served, whose breeding age falls within the window; the offline mirror is `deriveHeifersReady` inside `deriveUpcoming` (breed types from Dexie). Items carry `ready_date`; the screen's `?type=heifer_ready` filter key is `heifersReady`.
- **Slice 1:** the card is its own molecule `components/molecules/PushAlertsCard.vue` (ProfileView stays small); `App.vue` calls `refreshPushSubscription()` after login (re-send on app open); `server/helpers/pushText.ts` holds the server-side alert wording (en/af). `pushNotification.ts` only sends and reports `sent | failed | gone`: deleting dead subscriptions is done by the callers, which own the DB handle. `GET /push/status` returns `{ configured, devices }`; `/push/vapid-key` and `/push/test` answer 503 when the VAPID env vars are missing. `farms.test.ts` also covers the hard delete of the new tables.
- **Shared phones (superseded 2026-12-16, user decision "the phone follows whoever is logged in"):** `POST /push/subscribe` removes any rows with that endpoint for other users (any farm) and answers 409 when the farm's breeding flag is off. New `POST /push/release { endpoint }` (any logged-in user, no farm needed) deletes rows with exactly that endpoint whoever owned them: used by logout and by a login that may not get alerts (no `can_log_breeding`, no farm, or a 403/409 from subscribe). Client: `followLoggedInUser(userId, mayGetAlerts)` runs from `App.vue` whenever the session user or farm changes (`id:farm_id` watch), never prompts, and needs permission already granted plus an existing browser subscription; `services/pushRelease.ts` (`releasePhone`) is called by `authStore.logout()` before the token is cleared (3 s cap, offline = silent). `localStorage.myherder_push_user` and `syncMeta.pushOwner` now mean "who the phone is currently registered for"; the Profile card shows On only for that user. Tests: route (takeover across farms, release for a user without the permission, 409 flag off, sender never reaches the old farm), client composable/auth store, Docker e2e (takeover + release).
- **Service worker:** a restarted worker no longer knows which farm database is open, so the shown-receipt and `pushsubscriptionchange` look for a stored login via `indexedDB.databases()` (payload `farm_id` first). Tapping an alert focuses and navigates an open window instead of opening a second one.
- **Slice 2:** the settings panel is its own organism `components/organisms/BreedingAlertSettings.vue` (own save button), shown in `admin/SettingsView.vue` when the breeding flag is on; the rules live in `server/services/breedingAlertSettings.ts` (defaults + read/write, shared with the sender). Defaults for a farm with no row: master on, all six types on with the windows above, one send time `06:00`, every day (days are 1 = Mon … 7 = Sun, farm time).
- **Slice 3:** a send time is live while it is 0–60 minutes in the past (inclusive: the Delivery rules say "≤ 60 min", Slice 3 said `(now-60m, now]`); the 07:00 run still retries a 06:00 failure, the 07:01 run does not. `push_deliveries.status` also uses `pending` (claimed, send in flight; a claim older than 10 min is retried, covering a crashed run); a send claims its row by an insert or an optimistic update, so overlapping runs send once. TTL is counted from the run's clock (fake or real) less the time the run has used. A mute row's `event_type` holds the alert type (`heat`, `preg_check`, `dry_off`, `calving`, `overdue`, `heifer_ready`); an `overdue` item is also hidden by a mute of its own type. `retention.js` also trims `push_deliveries` older than 30 days (`deliveriesDeleted` in its result).
- **Slice 4:** the client stores mutes through `writeThrough` directly (`stores/breedingAlerts.ts`) with the deterministic id, not `offlineCrud` (that generates random ids; `offlineCrud.ts` is not changed). `uuid` is ESM-only and breaks Jest, so the server uses a small `server/helpers/uuidV5.ts` (output pinned equal to the `uuid` package; a parity test reads `client/src/config/alertMutes.ts`). Because the id is deterministic, a re-mute after an unmute would collide with the old sync tombstone (a pull applies puts and then tombstone deletes, so the phone would drop the mute): `create` deletes the old tombstone for that id. A re-sent create after a delete is therefore not `DELETED` but simply re-mutes (last write wins). The cycle reset (`clearMutesForAnimal`) runs for any `PREGNANCY_END_EVENTS` event whatever its date, so a back-dated calving also resets. Dexie v15 adds `breedingAlertMutes` and deletes `syncMeta.lastPullTimestamp` so every phone does one full pull to fetch existing mutes. `AlertMuteToggles` (molecule) is used in `AnimalReproView`; switch ON = alerts on; `heifer_ready` is offered only before first service/calving. `/upcoming` and the offline `deriveUpcoming` flag every item `muted`; the notifications screen shows a bell-off icon and keeps the animal listed. `package.json` gets `cron:alerts` (`tsx server/cron/breedingAlerts.ts`).
- **Files outside Owns touched:** `App.vue`, `PushAlertsCard.vue`, `BreedingAlertSettings.vue`, `pushText.ts`, `breedingAlertSettings.ts`, `farmTime.ts`, `farms.test.ts`, `retention` test, `uuidV5.ts`, `alertMutes.ts`, `iconMap.ts`.
- **Alert tag order:** the sender sorts the tags (natural order) so the three shown and the `+N` are the same on every run and phone; found by the MariaDB run, where row order differs from SQLite.
- **Slice 5 (Docker):** `scripts/push-e2e.js` drives everything (`npm run test:push-e2e`): it compiles the server with `tsc` into `docker/push-e2e/build/` (git-ignored; the build context), builds one Linux image (`npm ci --omit=dev --ignore-scripts`; the repo's `node_modules` are Windows binaries) used for both the app (`node dist/index.js`) and `fakepush.js` (HTTPS with a throw-away self-signed certificate, because web-push always uses `https`; the app container sets `NODE_TLS_REJECT_UNAUTHORIZED=0` for that). Compose project `mh-push-e2e`, MariaDB 11.4 with the production sql-mode, random host ports, so `mh-rehearsal` is never touched. VAPID keys are generated on each run. Data is seeded straight into the database (not through the REST routes); migrations run from the host. The cron is the real compiled `dist/cron/breedingAlerts.js` run with `--now=` inside the app container (`ALLOW_FAKE_NOW=1`); the shown receipt goes through the real running server (login + `POST /api/push/shown`). Teardown (`down -v --rmi local`) runs even when a check fails. 42 checks, passed twice in a row.
- **Review fixes (2026-12-16, independent review):**
  - Sender: each farm runs in its own try/catch (logged, counted in `summary.errors`, others continue); the `sent` bookkeeping update is guarded so an accepted push is never counted as failed.
  - Subscribe: only https endpoints on known push services (`server/helpers/pushEndpoints.ts`: `fcm.googleapis.com`, `web.push.apple.com`, `*.push.apple.com`, `*.push.services.mozilla.com`, `*.notify.windows.com`, port 443, no userinfo). `PUSH_ENDPOINT_HOSTS_EXTRA` (comma list of host names) adds hosts, set only in the Docker test's compose file. Cap of 10 phones per user: the oldest are removed (and logged) rather than a 409, so a user who keeps re-installing is never locked out. `POST /push/test` is limited to 5 per 10 minutes per user.
  - Send times: 15-minute steps only (Joi, and a select in the settings form with a note that alerts can arrive up to 15 minutes late). Decision: a late-evening time is NOT caught up after midnight (the alert would be about yesterday's list and its push would live a full day); 23:45 is the last time and an on-time run catches it. A time saved after it had already passed today starts tomorrow (the settings' `updated_at` against the run's clock); editing any setting after a send time on the same day also drops that day's late catch-up for it, accepted.
  - Cron exits non-zero (and says why) when the VAPID variables are missing, unless `--dry-run`.
  - Notification tap on an open window: the worker focuses it and posts `{ type: 'NAVIGATE', url }` instead of `win.navigate()` (which reloaded the page). `composables/usePushNavigation.ts` (mounted in `App.vue`) does `router.push` unless the current route has `meta.form`; then nothing moves and a toast with an Open button appears (the worker chooses when). Only in-app paths are accepted. A closed app still opens through `clients.openWindow`.
  - `pushsubscriptionchange`: the app records who turned alerts on in `syncMeta.pushOwner` (set on enable and on each app-open refresh, removed on disable); the worker re-registers only when it finds a stored login of that same user, otherwise it skips (the app re-sends on next open). It no longer takes the first session it finds.
  - `/upcoming` reads the farm's saved `days_ahead` per type (as the sender does), so the in-app list and phone alerts agree online. The offline mirror (`deriveUpcoming`) still uses the default windows (the saved ones are not cached on the phone); the two differ only for a farm that changed a window, and only while offline.
  - Offline mirror: `deriveUpcoming`/`deriveHeifersReady` use the farm date (`client/src/utils/farmTime.ts`, parity-tested against `server/helpers/farmTime.ts`) instead of the UTC date, and `deriveHeifersReady` applies the same life-phase check (`computeLifePhase`) as the server.
  - Round-2 review: `breeding_alert_settings.send_times_changed_at` (in migration 044; set only when `send_times`/`send_days` really change, kept on other saves) replaces `updated_at` in the "starts tomorrow" rule, so saving only a window never suppresses today's retry. Coarse on purpose: when times change, every time that had already passed today is not caught up, not just the new one. The cron exits non-zero when any farm failed (`failOnErrors`). Subscribe's update path also refreshes `farm_id` (super-admin entering farm X then Y on one phone). `sendPush` never calls an endpoint that fails the allow-list and reports it as `gone` so the caller deletes the row. The offline `deriveUpcoming` still uses the default `days_ahead` windows (known limit, see above).
  - Round-2 client nits: `releasePhone` (logout) skips when offline or without a login, has one overall 3 s cap (finding the subscription and the request together) and sends with `fetch`, not the api client, so a 401 cannot run the api client's redirect and database close mid-logout. `followLoggedInUser` takes the session it started for: if the user logged out while the subscribe was in flight it records nobody and releases with the login it used; if another user took over it records nothing (that user's own follow decides). `usePushNavigation` drops a tap that arrives on the login screen or before the session is restored (a tap that opens a closed app goes through the normal login redirect).

## Handoff log

> Append-only, newest at the bottom. Add an entry at the end of every session, including unfinished or blocked ones.
>
> Format:
>
> ```
> ### YYYY-MM-DD HH:MM — <slice> — <DONE | PARTIAL | BLOCKED>
> - Done: …
> - Commit(s): …
> - Tests: BE x pass / FE y pass (or failing: …)
> - Next: …
> - Notes / open questions: …
> ```

### 2026-12-16 — plan update (no code) — DONE

- Done: added the Delivery rules (TTL to farm midnight, urgency high, 60-min catch-up, per-phone delivery + retry, farm-local date, shown receipts, support check), folded them into Slices 1 and 3, and added Slice 5 (Docker end-to-end delivery test). Real-phone testing deferred by the user.
- Found while checking: mycultivar's `sendPush` passes no TTL/urgency (web-push default TTL = 4 weeks); 20B/20C/20E are on main, so the old blocker is gone; migration 044 is free.
- Next: fresh-eyes plan check against the code, then build Foundation → Slice 5 on `phase-20d`.

### 2026-12-16 — Foundation, Slices 1-5, release checklist — DONE (IN REVIEW)

- Done: Foundation (shared due query, heifers ready), S1 device opt-in + test push, S2 admin settings, S3 cron sender, S4 per-animal mutes + cycle reset, S5 Docker end-to-end test. Release checklist run except the production-server items.
- Commit(s): 38de2eb6 (foundation), 62578bb3 (S1), 2082513b (S2), ffae8336 (S3), b6043571 (S4), b3af7d14 (S5), plus the closing docs/fix commit.
- Tests: BE 52 suites / 1136 pass, FE 94 files / 1224 pass; lint, both typechecks clean; `test:mysql` 47/47 files on MariaDB 11.4 (after the tag-order fix); `test:push-e2e` 42/42, run three times, no containers or volumes left; `dist/cron/breedingAlerts.js` is emitted by `build:server`.
- Next (production, not done here): set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`; run migration 044; rebuild client/dist; `pkill lsnode`; add the cPanel cron `*/15 * * * *` for `dist/cron/breedingAlerts.js` (see the header of `server/cron/breedingAlerts.ts`); write the Help topic (not written); test on a real phone.
- Notes / open questions: shared phones (logging out does not unsubscribe; a phone belongs to whoever enabled alerts on it last); a back-dated calving also clears mutes; Dexie v15 forces one full pull per phone.

### 2026-12-16 — review fixes + shared-phone decision — DONE (IN REVIEW)

- Done: all review items (per-farm error isolation, endpoint allow-list + 10-phone cap + test-push rate limit, no `win.navigate`, 15-minute send times + no late catch-up for a time saved after it passed, `/upcoming` saved windows, farm-date offline mirror, cron exit code, owner-only `pushsubscriptionchange`) and the user's "phone follows the logged-in user" decision. See Deviations.
- Commit(s): eac7b2b8, the allow-list commit, 51271d2c, the upcoming/farm-date commit, cfd44655, plus this entry.
- Tests: BE 53 suites / 1178 pass; FE 95 files / 1236 pass; lint, knip (nothing from these files) and both typechecks clean; `test:mysql` 48/48; `test:push-e2e` 46/46 twice, nothing left behind.
- Next: production install as in the previous entry; add `PUSH_ENDPOINT_HOSTS_EXTRA` to nothing in production (test only).
- Notes / open questions: the offline `deriveUpcoming` still uses default windows (saved ones are not cached).

### 2026-12-16 — round-2 review nits — DONE (IN REVIEW)

- Done: `send_times_changed_at` rule, cron exit code on farm errors, safer logout release, follow race, subscribe `farm_id` refresh, `sendPush` allow-list guard, dropped taps before login. Offline `deriveUpcoming` default windows stays a documented known limit.
- Commit(s): see git log (`fix(20D): only real send-time changes...`, `fix(20D): logout release...`).
- Tests: see the final report in the coordinator's message.
- Next: production install as in the earlier entries.

### 2026-12-16 — deployed (main session)

- Merged to main (`6fe6d73c`), CI fix for an unhandled load error in `AlertMuteToggles` (`8c130e8d`), deploy run green; live bundle checked.
- Prod: migration 044 ran; `web-push` installed; VAPID keys generated on the server and added to the CloudLinux Node selector env (`cloudlinux-selector set --env-vars`, existing vars kept; the nodevenv `node` wrapper injects them, so cron sees them too); `VAPID_SUBJECT=https://myherder.co.za`; app restarted (`pkill lsnode`).
- Cron installed (temp file → `crontab file`): `*/15 * * * * . …/activate && cd … && NODE_ENV=production node dist/cron/breedingAlerts.js >> /home/myherder/logs/breeding-alerts.log 2>&1`. Verified it runs on its own (briefly every minute, then back to */15).
- Left: real-phone "Send test" by the user; Help topic (en + af) still to write.
