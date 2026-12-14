# Phase 20D: Breeding push notifications

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: NOT STARTED — decisions locked 2026-12-14
> Depends on: [20B Melk](melk-calving-phase.md) (calving rules in `server/services/writes/breedingEvents.ts`, used for mute reset)
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first; offline mute/unmute needs delete tombstones
> Siblings: [20A Quick wins](farmer-quick-wins.md) · [20C Bulk treatment](bulk-treatment.md)
> Ported from: mycultivar (`helpers/pushNotification.ts`, `routes/push.ts`, `composables/usePushNotifications.ts`, `public/sw-custom.js`)

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                                                              |
| ------------- | ---------------------------------------------------------------------------------- |
| Status        | NOT STARTED                                                                        |
| Current slice | —                                                                                  |
| Branch        | `phase-20d`                                                                        |
| Last commit   | —                                                                                  |
| Last updated  | —                                                                                  |
| Blockers      | Phase 19.5 unified write path (done on `feat/unified-write-path`) — merge it first |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Rules**

- **Who gets alerts:** active farm users with `can_log_breeding` (admins included) who tapped "Enable alerts on this device". The farm `breeding` feature flag must be on.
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

- [ ] **Foundation: Shared "what is due" query**
  - Why it can't be sliced: `/upcoming` and the cron sender must agree on what's due (DRY)
  - Files: `server/services/breedingDueService.ts` (new): `getDueByType(farmId, { today, daysAheadByType })` extracted from `breedingEvents.ts:88-180` (`dateRangeQuery`, `latestPerCow`, dry-off status filter); `/upcoming` calls it with current constants
  - Also add `heifer_ready` to `getDueByType` and to `/upcoming` as a new `heifersReady` array (additive, so existing keys are unchanged). `BreedingNotificationsView.vue` gets a matching filter chip + section, and `BreedingHubView` counts it in the badge.
  - Verify: `/upcoming` existing tests unchanged and green; new tests: a heifer at breeding age with no service → listed; after an insemination → gone; a cow (has calved) → never listed; a breed with breeding age 13 is respected

- [ ] **Slice 1: Device opt-in end-to-end (subscribe + test push)**
  - Files:
    - `package.json`: `web-push` (same version as mycultivar)
    - `server/config/env.ts`: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`; `.env.example`
    - `server/migrations/044_create_breeding_alerts.js`:
      - `push_subscriptions`: id, user_id, farm_id, endpoint TEXT, `endpoint_hash` CHAR(64) (sha256; MySQL can't UNIQUE a TEXT), p256dh, auth, created_at; UNIQUE (user_id, endpoint_hash)
      - `breeding_alert_settings`: farm_id PK, enabled, `types` JSON, `send_times` JSON, `send_days` JSON, updated_at
      - `breeding_alert_mutes`: id, farm_id, animal_id, event_type, muted_by, created_at; UNIQUE (animal_id, event_type)
      - `push_notifications_sent`: id, farm_id, `scope_key` UNIQUE, sent_at
    - `server/helpers/pushNotification.ts`: port (VAPID init, `sendPushToUser`, 410/404 cleanup)
    - `server/routes/push.ts`: `GET /vapid-key`, `POST /subscribe`, `POST /unsubscribe`, `GET /status`, `POST /test` (one test push to the caller), under tenantScope
    - `client/public/sw-custom.js`: `push` + `notificationclick` handlers
    - `client/src/composables/usePushNotifications.ts`: port, trimmed (no per-type toggles)
    - `ProfileView.vue`: "Breeding alerts on this device" card (enable, status, test button, iOS "Add to Home Screen first" hint, blocked-permission hint)
    - `server/routes/farms.ts` hard-delete: include new tables
    - tests: subscribe idempotent, unsubscribe, tenant isolation, worker without `can_log_breeding` → 403
  - Verify: Android Chrome → enable → "Send test" → notification arrives → tap opens app

- [ ] **Slice 2: Admin breeding alert settings**
  - Files:
    - `server/routes/breedingAlerts.ts`: `GET /api/breeding-alerts/settings` (`can_log_breeding`), `PUT` (admin; Joi: days_ahead 0–30, times `HH:MM`, 1–4 times, days 1–7); defaults returned when no row exists
    - `admin/SettingsView.vue`: "Breeding alerts" section with master toggle, per-type toggle + days-ahead input, send times (add/remove), day chips
    - i18n (en + af)
  - Verify: PUT persists; invalid time → 400; worker PUT → 403; a new farm gets defaults

- [ ] **Slice 3: Cron sender**
  - Files:
    - `server/cron/breedingAlerts.js`: entry like `retention.js` (own knex instance, `NODE_ENV=production`, `--dry-run`)
    - `server/services/breedingAlertSender.ts`. For each active farm with enabled settings + breeding flag:
      1. farm-local time
      2. a send time falls within `(now-15m, now]` and today is a send day
      3. per enabled type → `getDueByType`, minus muted (animal, type), minus deleted animals
      4. claim `scope_key = farmId:date:HH:MM:type` in `push_notifications_sent` (insert first; a unique violation means skip)
      5. build payload in each user's `language` (small en/af server string map)
      6. send to recipient subscriptions
    - `server/cron/retention.js`: trim `push_notifications_sent` > 30 days
    - tests with fixed clock: window hit/miss, dedup on overlapping runs, muted excluded, empty type sends nothing, ≤3 tags + "+N", Afrikaans payload, flag off → nothing
  - Verify: `--dry-run` on dev prints planned pushes per farm/type

- [ ] **Slice 4: Per-cow mute (online + offline) + cycle reset + 🔕 in list**
  - Mute ids are deterministic so two phones muting the same thing offline don't create duplicates: `id = uuidv5(`${animal_id}:${event_type}`, MUTE_NS)`. Shared namespace constant in `server/helpers/constants.ts` + a client mirror.
  - Files:
    - `server/routes/breedingAlerts.ts`:
      - `GET /api/breeding-alerts/mutes?animal_id=`
      - `POST /mutes` `{ id, animal_id, event_type }` (idempotent upsert)
      - `DELETE /mutes/:id` (`can_log_breeding`)
    - `server/services/writes/breedingAlertMutes.ts` (new write service, same shape as the others: `entityType`, `table`, `readPermission: 'can_log_breeding'`, `create`/`update`/`remove`) registered in `server/services/writes/index.ts` `SYNC_ENTITIES` — that alone wires REST, `/sync/push` and `/sync/pull`. Hard deletes (unmute + cycle reset) call `recordTombstone()`.
    - migration 044: `breeding_alert_mutes` also gets `updated_at` (needed for incremental pull / LWW)
    - `client/src/db/indexedDB.ts`: `breedingAlertMutes: 'id, animal_id, event_type, updated_at'` (new schema version)
    - `client/src/stores/breedingAlerts.ts` (new, pattern: `stores/breedTypes.js`): `mute()` / `unmute()` write Dexie first, then API, then fall back to `enqueue('breedingAlertMutes', …)` when offline
    - `server/services/writes/breedingEvents.ts` (`applyStatusTransition`, extended in 20B): on cycle-reset events (`calving`, `lambing`, `preg_check_negative`, `abortion`), delete that animal's mutes, using the same tombstone path. The client store mirrors this locally when it logs those events offline, so the 🔕 disappears immediately.
    - `getDueByType` / `/upcoming` response: `muted: boolean` per item; offline, the client computes the same from Dexie
    - `components/molecules/AlertMuteToggles.vue` (new) on `AnimalReproView.vue`: one toggle per type
    - `BreedingNotificationsView.vue`: 🔕 badge on muted rows; preselect filter from `?type=`
    - tests: mute → excluded from sender, still in `/upcoming` with `muted:true`; calving (online + sync) clears mutes **and** an incremental pull returns their tombstones; a heat mute doesn't affect the calving alert; offline mute → queued → synced → sender respects it; two devices muting the same cow+type → one row
  - Verify: phone in airplane mode → mute heat for cow 123 → 🔕 shows → reconnect → next send has no 123 under heats; log her calving on another phone → mute gone on both after sync

---

## Release

- [ ] CLAUDE.md: push + breeding-alerts endpoints, `muted` on `/upcoming`, `AlertMuteToggles`
- [ ] MEMORY.md: latest migration 044
- [ ] Full test suites, lint, typecheck, knip; rebuild `client/dist`
- [ ] Server (Claude via SSH): generate VAPID keys → `.env`; install crontab line `*/15 * * * *` for `breedingAlerts.js` (temp file → `crontab file`, never pipe), logging to `/home/myherder/logs/breeding-alerts.log`; `pkill lsnode`
- [ ] Help topic "Breeding alerts on your phone" (en + af), including the iOS Home Screen step

### Risks & Open Questions

- **iOS:** push needs iOS 16.4+ **and** the app added to the Home Screen
- **cPanel cron `*/15`:** standard on cPanel; confirm on install. If it's limited to hourly, send times round to the hour.
- **Offline mute conflicts:** deterministic ids + LWW on `updated_at`; mute-vs-unmute on two offline phones resolves to the latest change
- **`web-push`** is a new production dependency, but it's the same version already running in mycultivar

---

## Deviations

> Anything built differently from this plan, and why. An agent must record a deviation here **before** committing it. Unrecorded deviations are treated as bugs in review.

_None yet._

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

_No sessions yet._
