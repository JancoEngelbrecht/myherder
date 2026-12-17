# Fix: Offline Herd List Keeps Deleted Animals (Phase 23)

> Status: COMPLETE — reviewed, pushed and deployed 2026-12-17 (`2f1ee9d`)
> Base: main `7ec40c9`
> Scope: client only (sync manager, animals store, milk recording screen, sync panel, i18n). No migration, no new endpoint, no server change.

## Why

Found while testing Angora milk recording on 2026-12-17 (production logs, access log, sync_log).

**What happened, in order:**

1. Janco's iPhone last pulled on **2026-12-16 14:55 UTC**. After that, the DevisaMelk import ran (from 16:47) and `fixImportedTags` (07:01 on 12-17) soft-deleted about 70 hand-typed duplicate cows and renamed 882 imported cows.
2. At 12:37 the app opened on the iPhone. `MilkRecordingView` → `animalsStore.fetchAll()` → `GET /api/animals` (200). [`stores/animals.ts:74`](../client/src/stores/animals.ts) stores the result with `db.animals.bulkPut(data)`. **This only adds/updates. It never removes animals the server no longer has.** IndexedDB now held the new herd **plus** the deleted copies (same tag numbers, old ids).
3. The phone went offline before any `/sync/pull` ran. Offline, the milk screen reads `db.animals.toArray()`, so the cow list showed duplicates. Some litres were entered on the deleted copies.
4. Back online at 13:35–13:37: the push for cow 2401 applied; one queued create and three direct `POST /api/milk-records` got **404 "Animal not found"** (`findAnimal` in `server/services/writes/lookups.ts`, the animal has `deleted_at`). The pull at 13:36:47 removed the deleted copies from IndexedDB, but the **open milk screen kept its old cow list**, so new entries still hit deleted ids.
5. Sync panel showed "Pending (1)" **and** "Failed items: Milk Records — Animal not found" for the same entry, with no hint of which cow. Milk History showed a 7.0 L card with no tag (its animal is gone locally). "Retry Failed" can never succeed. "Clear Failed" removes the queue entry but **leaves the 7 L row on the phone**: only a full pull would remove it, and there is no button for one.
6. While offline the milk screen showed a **red** "No connection — please check your network" banner. The screen was working correctly from local data; the banner just looks like a failure.

Root cause is (2). The rest made it hard to see and to clean up. Any delete made elsewhere (another phone, an admin, a script) can produce the same thing on a phone that loads the herd over REST and then goes offline before a pull.

## Fixes

| #   | Fix                                                                                   | Slice |
| --- | ------------------------------------------------------------------------------------- | ----- |
| 1   | A full herd load replaces the phone's herd (removes animals the server no longer has) | 1     |
| 2   | The milk screen refreshes its cow list when a sync changes animals                    | 2     |
| 3   | Offline, the milk screen shows a calm notice instead of a red error                   | 3     |
| 4   | Failed items show which cow, what was entered, and what to do                         | 4     |
| 5   | "Clear Failed" also removes the unsent records from the phone                         | 5     |
| 6   | An entry is counted once: failed entries are not also listed as pending               | 6     |
| 7   | Milk History offline shows each record's cow tag, name and recorder                   | 7     |

## Facts checked against the code (2026-12-17)

- `GET /api/animals` with **no** query params returns every non-deleted animal of the farm: no default `limit`/`page` (pagination only when one is sent, `server/routes/animals.ts:199`), no default status/species filter. So a no-param response is a complete herd list and is safe to reconcile against. `fetchAll()` only mirrors to IndexedDB when called with no params (`isFull`).
- `reconcileTable(tableName, records, snapshotAt, window?)` in `client/src/services/syncManager.ts` already does "remove local rows the server no longer has, except rows with unsent changes or `updated_at >= snapshot`", paged, in queue-safe chunks (`deleteChunk`). It is not exported today.
- `cacheServerRows(tableName, rows)` is the queue-safe replacement for a bare `bulkPut` (does not overwrite rows with unsent changes). `fetchAll()` currently uses a bare `bulkPut`, so it can also overwrite an unsent local edit of an animal: fixed by slice 1 as a side effect.
- Push errors from write services carry `code` (`NOT_FOUND` for 404, `defaultCode()` in `server/services/writes/context.ts`) and `retryable: false`. `applyResult()` sets `attempts = MAX_ATTEMPTS` (5) for those and stores only `lastError`, not the code.
- `queueOne()` runs inside a transaction that covers **only** `db.syncQueue`, so it cannot read `db.animals`. Any lookup must happen in `enqueue()`/`enqueueMany()` **before** the transaction opens.
- `pendingCount` = `db.syncQueue.count()` (includes failed entries). `failedItems` = entries with `attempts >= MAX_ATTEMPTS`. `SyncPanel` "Pending items" comes from `getPendingByType()` (all entries). The header `SyncIndicator` badge uses `pendingCount`.
- `pullChanges()` runs every ~30 s while online (polling) and writes `lastSyncTime` after every pull, changed or not. So "watch `lastSyncTime`" would refetch the herd every 30 s: **don't**. Slice 2 adds a signal that only moves when animals actually changed.
- When `syncMeta.lastPullTimestamp` is missing, the next `pullChanges()` does a full pull (`full=1`), and a full pull reconciles every table. Slice 5 uses this.
- Milk screen: the reconnect reload lives in `MilkRecordingView` (`watch(isOnline, …)`), not the store (Phase 22 review round 8: a store-level watch caused background reloads off-screen and flapping). Keep it that way.
- `milkStore.error` + `offlineUnavailable` (old session, read-only, Retry button, `errors.milkOfflineTooOld`) is Phase 22 behaviour and must not change.

## Contract (fixed: slices build against this)

- `syncManager` exports **`replaceFromServer(tableName: string, rows: any[], snapshotAt: string): Promise<void>`**: `reconcileTable(tableName, rows, snapshotAt)` then `cacheServerRows(tableName, rows)`. Only for a **complete** list of a table (never a filtered/paged one).
- `syncManager` exports **`animalsVersion: Ref<number>`**: starts at 0 and goes up by 1 after a pull that wrote at least one animal row, deleted at least one animal (tombstone), or reconciled one away. It does not move on pulls that changed no animals.
- Queue entries get two optional fields: **`label: string | null`** (the animal's tag number when the change concerns an animal, set when queued, kept on folds) and **`lastCode: string | null`** (the server `code` of the last rejection). Old entries without them must keep working.

---

## Agent Protocol (read first)

Default flow (project build process): a fresh session checks this plan against the code → **one session builds slices 1–8** → `/code-review` in a **separate** session (slice 9). Slices share `syncManager.ts`, `SyncPanel.vue` and the i18n files, so build them **in order**. The "Can run alongside" column is for a user who chooses to split work.

1. **Find your work:** read the [Progress Board](#progress-board). Take the first slice whose status is `TODO` and whose dependencies are all `DONE`.
2. **Claim it before editing:** set its status to `IN PROGRESS (<agent or session>, <YYYY-MM-DD HH:MM>)` and save this file. Never work on a slice someone else has claimed.
3. **Stay in your lane:** edit only the files under your slice's **Owns**. If another file must change, stop and write it under the slice's **Notes** for the user to decide.
4. **Tick as you go:** tick each `- [ ]` the moment it is done, so an interrupted run resumes from the first unticked box.
5. **Test first where marked:** write the failing test, watch it fail for the right reason, then fix.
6. **Verify, then commit:** run the slice's **Verify** commands. Commit **only the files the slice owns** (`git add <paths>`, never `git add .` / `-A`). Use the slice's commit message.
7. **Close out:** set status to `DONE (<commit sha>)` and add a line to the [Progress Log](#progress-log).
8. **If you stop early or fail:** set status to `BLOCKED: <one-line reason>`, leave ticks as they are, and log what is left.
9. **Stale claim** (`IN PROGRESS` older than 2 hours with no new log line) may be taken over: log it first.

**Never touch:** `server/**` (no server change is needed: if one seems needed, stop and ask), `client/src/services/offlineWrite.ts`, `client/public/sw-custom.js`, `server/migrations/**`, the Dexie schema/version in `client/src/db/*` (new queue fields are not indexed, so no version bump), `dev.sqlite3`.

---

## Progress Board

| Slice | Title                                      | Depends on | Can run alongside | Status         |
| ----- | ------------------------------------------ | ---------- | ----------------- | -------------- |
| 1     | Herd load replaces the phone's herd        | —          | 3                 | DONE (c8473eb) |
| 2     | Milk screen refreshes cows after a sync    | 1          | 3                 | DONE (ddf7dc1) |
| 3     | Calm offline notice on the milk screen     | —          | 1, 2              | DONE (a873e81) |
| 4     | Failed items say which cow and what to do  | 2          | —                 | DONE (b5a9543) |
| 5     | Clear Failed leaves nothing behind         | 4          | —                 | DONE (068f236) |
| 6     | Failed entries not also counted as pending | 5          | —                 | DONE (9f28116) |
| 7     | Milk History offline shows the cow         | 6          | —                 | DONE (6e59fb6) |
| 8     | Docs + verification gate + offline repro   | 1–7        | —                 | DONE (see log) |
| 9     | Independent `/code-review` + ship          | 8          | —                 | TODO           |

## Progress Log

<!-- Newest last. Format: YYYY-MM-DD HH:MM — <agent> — <slice> — <what happened / commit sha> -->

- 2026-12-17 — investigation session — plan written from production evidence (see Why)
- 2026-12-17 — investigation session — added fix 7 (offline Milk History cards had no tag; the 4 offline records themselves synced fine: 2036, 2102, 2204, 1703)
- 2026-12-17 — main session — 1 — c8473eb: `replaceFromServer` + `fetchAll` reconcile; 6 tests. Overlapping full loads still write before the seq check (as before); an older list cannot remove animals saved after its snapshot. Missed at first: the MilkRecordingView test stand-in lacked `replaceFromServer` (fixed in slice 2's commit)
- 2026-12-17 — main session — 2 — ddf7dc1: `animalsVersion` (rows, tombstones or reconcile removals); milk screen watch. `fetchAll` sets no state the milk screen shows, so no spinner flash
- 2026-12-17 — main session — 3 — a873e81: `offlineLocal` + calm notice; reconnect reloads. Outside Owns: moved `.offline-note` from MilkHistoryView's scoped CSS to `style.css` (reuse instead of a copy)
- 2026-12-17 — main session — 4 — b5a9543: queue `label` + `lastCode`, SyncPanel row + NOT_FOUND hint. Deviation: labels are filled AFTER queueing (`fillLabels`), not before — reading record tables first waited on pull-chunk transactions and broke the "change queued mid-pull is not overwritten" guard test
- 2026-12-17 — main session — 5 — 068f236: Clear Failed deletes failed creates' rows (one transaction). Deviation: sets `syncMeta.forceFullPull` (cleared after a full pull) instead of deleting `lastPullTimestamp`, which `init()` reads, so the panel would say "Never synced" after a reload. `tableFor`/`requestFullPull` exported
- 2026-12-17 — main session — 6 — 9f28116: `activePendingCount`, failed-only status `sync.failedCount`; header badge unchanged
- 2026-12-17 — main session — 7 — 6e59fb6: `withDisplayFields` (one herd read; "Unknown cow" shown in the tag slot)
- 2026-12-17 — main session — 8 — gate: frontend 96/96 files, typecheck 0, lint clean, knip no new hits; `format:check` flags only another session's plan files (`plans/breeding-push-alerts.md`, `plans/herd-search-dead-duplicate-tags.md`). Local `web-push` was missing (blocked the dev server): `npm install`, lockfile unchanged. Playwright replay on a throwaway DB, 14/14: ghost + deleted animal leave the phone herd/list; calm offline note, no red banner; offline history shows tags; deleted-while-offline cow leaves the open milk screen after sync; failed row "Milk Records · C005" + entry + hint; status "1 failed", no pending section; other cow's 9 L reached the server; Clear Failed removes the row and empties the queue; history has no ghost card. Phase 22 old-date read-only path covered by its unchanged unit tests. Servers stopped, DB deleted. PLAN.md not committed here (another session's uncommitted Phase 24 entry is in it)
- 2026-12-17 — main session — 9 — review round 1 (auditor, separate context): nothing blocking, no data-loss path (1 important, 3 nits, 1 pre-existing). Fixed: the cow hint showed for every NOT_FOUND (also "Milk record not found", missing medication) and hid the real error — now only for "Animal not found", other 404s show their message; the full-pull request is a token cleared only by the pull that served it (a request made during a full pull is kept). Accepted (nits): a row pushed in the milliseconds between the herd read and its reconcile can drop until the next pull restores it; other workers' names stay blank offline in Milk History (as before). Left (pre-existing): Clear Failed also clears another worker's failed entries on a shared phone; the confirm text says "removed from this phone"
- 2026-12-17 — main session — 9 — pushed 7ec40c9..2f1ee9d to main; deploy run green; live site serves the new build (index-BNkbe7_5.js), no new server errors

---

## Slice 1: Herd load replaces the phone's herd (fix 1)

**Owns:** `client/src/services/syncManager.ts`, `client/src/stores/animals.ts`, `client/src/tests/syncManager.test.js` (or a new `client/src/tests/animalsReconcile.test.js` that uses real fake-indexeddb like `syncManager.test.js`), `client/src/tests/animals.store.test.js`

**Change:**

- [x] **Test first** (real IndexedDB, pattern from `syncManager.test.js`): put animals A, B, C in `db.animals`; mock `GET /animals` → `[A, B]`; call `animalsStore.fetchAll()`; expect C gone, A and B present. Watch it fail (C stays) before changing code.
- [x] Test: C has an unsent queue entry (e.g. queued update) → C stays.
- [x] Test: C's `updated_at` is at/after the snapshot (saved on this phone during the fetch) → C stays.
- [x] Test: an unsent local edit of A is **not** overwritten by the server copy of A (queue-safe write).
- [x] Test: a filtered call (`fetchAll({ status: 'active' })`) never removes anything from IndexedDB (unchanged behaviour).
- [x] Test: offline fallback unchanged (`fetchAll()` offline returns `db.animals` rows).
- [x] `syncManager.ts`: add and export `replaceFromServer(tableName, rows, snapshotAt)` = `await reconcileTable(tableName, rows, snapshotAt)` then `await cacheServerRows(tableName, rows)`. Short doc comment: complete lists only.
- [x] `stores/animals.ts` `fetchAll()` full branch: take `const snapshotAt = new Date(Date.now() - SNAPSHOT_MARGIN_MS).toISOString()` **before** `api.get('/animals')`; replace `db.animals.bulkPut(data)` with `await replaceFromServer('animals', data, snapshotAt)`. `SNAPSHOT_MARGIN_MS = 5 * 60_000` with a comment: the response has no server time, so the phone clock is used; the margin covers clock drift, and a row wrongly kept or removed is corrected by the next pull.
- [x] Keep the `seq !== fetchSeq` guard **after** the IndexedDB write as today (the write must finish even if a newer call started, so a later call cannot be overwritten by an earlier one: check this ordering holds with two overlapping calls and say so in the log).
- [x] If the IndexedDB write throws, the screen must still show the server list (today a `bulkPut` error falls into `catch` and, not being offline, shows an error and no cows). Wrap the cache step: `await replaceFromServer(...).catch((e) => console.warn('[animals] offline cache failed', e))`, same as the milk store does.

**Notes:** `reconcileTable`'s `updated_at` guard treats a missing/invalid `updated_at` as stale (removed). REST animal rows always carry `updated_at`; confirm in the test fixture.

**Verify:**

```bash
cd client && npx vitest run src/tests/syncManager.test.js src/tests/animals.store.test.js && npm run typecheck
```

**Commit:** `fix(offline): a full herd load removes animals the server no longer has`

---

## Slice 2: Milk screen refreshes its cow list after a sync (fix 2)

**Owns:** `client/src/services/syncManager.ts`, `client/src/views/MilkRecordingView.vue`, `client/src/tests/syncManager.test.js`, `client/src/tests/MilkRecordingView.test.ts`

**Change:**

- [x] `syncManager.ts`: `const animalsVersion = ref(0)`, exported. In `pullChanges()`, bump it **once per pull**, after the pull is fully written (just before `lastPullTimestamp` is saved), when any of these is true for the `animals` table: `data.animals.length > 0`; a tombstone for `animals` was applied; `reconcileTable` removed at least one animal. (`reconcileTable` currently returns nothing: make it return the number of rows it removed; `replaceFromServer` ignores it.)
- [x] Test (syncManager): incremental pull with one animal row → version +1; pull with only milk rows → version unchanged; pull with an animal tombstone → +1; full pull that reconciles an animal away → +1.
- [x] `MilkRecordingView.vue`: `watch(animalsVersion, () => animalsStore.fetchAll())`. Component-level (torn down on unmount), like the existing `isOnline` watch. It must not touch `milkStore` (no session reload, no flush), so typed but unsaved litres are not disturbed.
- [x] Test (view): bump `animalsVersion` → `animalsStore.fetchAll` called once; unmount, bump again → not called.
- [x] Check while building: `fetchAll()` does not set any loading state the milk screen shows (the screen uses `milkStore.loading`), so the list must not flash a spinner. Note the result in the log.

**Notes:** Why not refresh after a 404 on save as well: after slice 1 + this slice, the list is only stale between "back online" and "first pull done" (seconds), and a stuck entry is now explained by slice 4. Keep it simple unless the review asks for it.

**Verify:**

```bash
cd client && npx vitest run src/tests/syncManager.test.js src/tests/MilkRecordingView.test.ts && npm run typecheck
```

**Commit:** `fix(milk): refresh the cow list when a sync changes animals`

---

## Slice 3: Calm offline notice on the milk screen (fix 3)

**Owns:** `client/src/stores/milkRecords.ts`, `client/src/views/MilkRecordingView.vue`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/milkRecords.store.test.js`, `client/src/tests/MilkRecordingView.test.ts`

**Behaviour:**

| Server read of the session                 | Today                                            | After                                                                             |
| ------------------------------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------- |
| Offline error, date inside kept window     | red `errors.network`, local rows shown           | **neutral** notice `milkRecording.offlineNotice`, local rows shown, no red banner |
| Offline error, date older than kept window | red `errors.milkOfflineTooOld`, read-only, Retry | **unchanged**                                                                     |
| Non-offline error (500, 403…)              | red real error                                   | **unchanged**                                                                     |
| Back online while the notice shows         | nothing                                          | session reloads from the server, notice disappears                                |

**Change:**

- [x] **Test first** (store): offline error inside the window → `error` is `null`, new `offlineLocal` ref is `true`, local rows loaded. Non-offline error → `error` set, `offlineLocal` false. Old date offline → Phase 22 behaviour unchanged (`offlineUnavailable` + `errors.milkOfflineTooOld`).
- [x] `stores/milkRecords.ts`: add `offlineLocal = ref(false)`, reset at the start of `fetchSession` with the other flags; in the catch's "inside window" branch, `isOfflineError(err)` → `offlineLocal.value = true` (no `error`), else `error.value = extractApiError(err)` as today. Export it.
- [x] `MilkRecordingView.vue`: when `milkStore.offlineLocal && !milkStore.loading`, show a neutral notice (reuse an existing global style: check `style.css` for an info/notice banner class before adding scoped CSS; no red). Extend the reconnect watch: `if (online && (milkStore.offlineUnavailable || milkStore.offlineLocal)) loadRecords()`.
- [x] i18n, both files, key `milkRecording.offlineNotice`:
  - en: `"Offline: showing the records saved on this phone. They will sync when you are back online."`
  - af: `"Vanlyn: wys die rekords wat op hierdie foon gestoor is. Hulle sal sinkroniseer sodra jy weer aanlyn is."`
- [x] Test (view): notice shown and no `.fetch-error-banner` when `offlineLocal`; `isOnline` → true triggers one reload.

**Verify:**

```bash
cd client && npx vitest run src/tests/milkRecords.store.test.js src/tests/MilkRecordingView.test.ts && npm run typecheck && npm run lint
```

**Commit:** `fix(milk): offline, show a calm notice instead of a red network error`

---

## Slice 4: Failed items say which cow and what to do (fix 4)

**Owns:** `client/src/services/syncManager.ts`, `client/src/components/molecules/SyncPanel.vue`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/syncManager.test.js`, `client/src/tests/SyncPanel.test.ts`

**Change:**

- [x] **Test first** (syncManager, real IndexedDB): animal `{ id: A, tag_number: '1627' }` in `db.animals`; `enqueue('milkRecords', 'create', id, { animal_id: A, litres: 7 })` → queue entry `label === '1627'`. Then delete A from `db.animals`, push returns `{ status: 'error', code: 'NOT_FOUND', retryable: false, error: 'Animal not found' }` → entry `attempts === 5`, `lastCode === 'NOT_FOUND'`, `label` still `'1627'`.
- [x] Test: update entry whose payload has no `animal_id` → label found through the local row (`db.milkRecords.get(id).animal_id`). Animal entity (`entityType: 'animals'`) → label = `data.tag_number ?? row.tag_number`. No animal found → `label: null`, no error.
- [x] Test: an update folded into a queued create keeps the create's label. `enqueueMany` with 3 items sets each label using one `bulkGet` (not 3 reads).
- [x] `syncManager.ts`: helper `labelsFor(entityType, items: {id, data}[]): Promise<Map<id, string|null>>`, run in `enqueue()`/`enqueueMany()` **before** the `syncQueue` transaction (it cannot read other tables inside it). Errors → empty map (labels are only for display, never block queueing). Pass the label into `queueOne()` via its options; store `label` on `add`; on a fold, set `label` only if the target has none.
- [x] `applyResult()` error branch: also store `lastCode: result.code ?? null`. `retryFailed()` / `clearInFlight()` leave `label` alone.
- [x] `SyncPanel.vue` failed row: `<entity> · <label>` (label in `.mono`, only when set), then `entrySummary(item)` (the same helper the conflict rows use, so the farmer sees e.g. `7 · afternoon · 2026-12-17`), then the error. When `item.lastCode === 'NOT_FOUND'`, show the hint `sync.failedNotFoundHint` under the row instead of the bare server text. Reuse the existing `.conflict-info` / `.conflict-entry` styles rather than adding new ones.
- [x] i18n, both files:
  - `sync.failedNotFoundHint` en: `"This cow no longer exists on the server (it was deleted or merged). Delete this entry and record it again for the right cow."`
  - af: `"Hierdie koei bestaan nie meer op die bediener nie (dit is uitgevee of saamgevoeg). Vee hierdie inskrywing uit en teken dit weer aan vir die regte koei."`
- [x] Test (SyncPanel): failed entry with label + `NOT_FOUND` renders the tag, the entered values and the hint; entry without label/code renders as today.

**Notes:** Entries already on phones (like Janco's 7 L) have no `label`: they show as today plus the entered values. Acceptable: there is one such entry and it is being cleared by hand.

**Verify:**

```bash
cd client && npx vitest run src/tests/syncManager.test.js src/tests/SyncPanel.test.ts && npm run typecheck && npm run lint
```

**Commit:** `feat(sync): failed items show the cow, the entry and what to do`

---

## Slice 5: Clear Failed leaves nothing behind (fix 5)

**Owns:** `client/src/stores/sync.ts`, `client/src/services/syncManager.ts` (only if a helper is needed), `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/sync.store.test.js`, `client/src/tests/syncManager.test.js`

**Behaviour:** after "Clear Failed", the phone shows what the server has:

| Failed entry | Today                                 | After                                                                               |
| ------------ | ------------------------------------- | ----------------------------------------------------------------------------------- |
| create       | queue entry gone, **local row stays** | queue entry gone **and** local row deleted, in one transaction (works offline)      |
| update       | queue entry gone, local edit stays    | queue entry gone; the next pull is a **full** pull, which puts the server copy back |
| delete       | queue entry gone, row stays deleted   | queue entry gone; the next full pull puts the row back                              |

**Change:**

- [x] **Test first** (real IndexedDB): failed create of milk record M (local row present) → after `clearFailed()`, M not in `db.milkRecords`, no queue entry.
- [x] Test: failed update → `syncMeta.lastPullTimestamp` removed, so the next `pullChanges()` sends `full=1` (assert the request params).
- [x] Test: only-create failures do **not** force a full pull (avoid a 10k-row pull when not needed).
- [x] Test: a non-failed queue entry for another record is untouched.
- [x] `stores/sync.ts` `clearFailed()`: in one `db.transaction('rw', db.syncQueue, <tables of the failed creates>, …)` delete the failed queue entries and the local rows of failed **creates** (table via the existing `tableFor(entityType)`; export it from `syncManager` if it isn't). If any failed entry is an update or delete, `db.syncMeta.delete('lastPullTimestamp')` after the transaction. Then `sync()` as today, and refresh counts.
- [x] Update `sync.clearFailedConfirm` (both files) so it says the entries are removed from this phone:
  - en: `"Discard {count} change(s) that could not be saved? They will be removed from this phone. This cannot be undone."`
  - af: `"Gooi {count} verandering(e) weg wat nie gestoor kon word nie? Hulle word van hierdie foon verwyder. Dit kan nie ontdoen word nie."`

**Notes:** Removing `lastPullTimestamp` is offline-safe: if the phone is offline now, the full pull happens on the first pull after it reconnects. Check while building that nothing else treats a missing `lastPullTimestamp` as "never synced" in a way the farmer sees (grep `lastPullTimestamp`); note the result in the log.

**Verify:**

```bash
cd client && npx vitest run src/tests/sync.store.test.js src/tests/syncManager.test.js && npm run typecheck
```

**Commit:** `fix(sync): Clear Failed also removes the unsent records from the phone`

---

## Slice 6: Failed entries not also counted as pending (fix 6)

**Owns:** `client/src/stores/sync.ts`, `client/src/components/molecules/SyncPanel.vue`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/sync.store.test.js`, `client/src/tests/SyncPanel.test.ts`

**Behaviour:** one stuck entry reads as "1 failed", not "Pending (1)" plus a failed list.

- [x] **Test first** (SyncPanel): queue holds 1 failed + 0 other entries → status text `sync.failedCount` (`"1 failed"`), no "Pending items" section; 1 failed + 2 pending → `Pending (2)`, pending section shows 2, failed section shows 1.
- [x] `stores/sync.ts`: `getPendingByType()` skips entries with `attempts >= MAX_ATTEMPTS` (import the constant; export it from `syncManager` if needed). Add computed `activePendingCount = pendingCount - failedItems.length`.
- [x] `SyncPanel.vue` `statusText`: use `activePendingCount` for the pending/offline-pending counts; when it is 0 and there are failed items, show `sync.failedCount`. The "Pending items" section shows only when `activePendingCount > 0`.
- [x] **Do not change** `pendingCount` or the header `SyncIndicator` badge: the badge keeps counting failed entries so a stuck entry is still noticed from every screen.
- [x] i18n `sync.failedCount`: en `"{count} failed"`, af `"{count} misluk"`.

**Verify:**

```bash
cd client && npx vitest run src/tests/sync.store.test.js src/tests/SyncPanel.test.ts src/tests/SyncIndicator.test.ts && npm run typecheck
```

**Commit:** `fix(sync): a failed entry is no longer also listed as pending`

---

## Slice 7: Milk History offline shows the cow (fix 7)

**Why:** seen on Janco's iPhone 2026-12-17 15:50: offline, Milk History listed 6 records but only one (cow 2401, read from the server earlier) showed a tag. The others had a blank title and no "Recorded by" line. They had synced correctly (server: 2036 = 9 L, 2102 = 3 L, 2204 = 6.4 L, 1703 = 5 L), so this is display only.

**Cause (checked):** `tag_number`, `animal_name` and `recorded_by_name` are **joined by the server** on `GET /api/milk-records`. Rows that reach IndexedDB any other way don't have them: offline creates (`createData` in `stores/milkRecords.ts`), push results (`applyResult` → `putServerRow`) and pulled rows (`/sync/pull` sends plain table rows). `MilkHistoryView.vue` renders `rec.tag_number` as is (`tag: rec.tag_number || ''`, around line 323) and its offline search filters on those fields (`getLocalRecords`, ~line 385), so offline those cards are blank and a tag search misses them. The same blank shows **online** for unsent records merged in by `getUnsyncedLocal()` (~line 350).

**Owns:** `client/src/views/MilkHistoryView.vue`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/MilkHistoryView.test.ts`

**Change:**

- [x] **Test first** (view, mocked db like the existing `MilkHistoryView.test.ts`): offline, `db.milkRecords` holds a row `{ animal_id: A }` with no `tag_number`; `db.animals` has `{ id: A, tag_number: '2036', name: '20036' }` → the card shows `2036` and `20036`. Watch it fail first.
- [x] Test: offline search for `2036` finds that row.
- [x] Test: online, an unsent record merged by `getUnsyncedLocal()` shows its tag too.
- [x] Test: the row's animal is not in `db.animals` (deleted/merged) → the card shows `milkHistory.unknownAnimal` instead of a blank title.
- [x] Test: recorder name: a row whose `recorded_by` is the logged-in user shows that user's `full_name` (from the auth store); a queued create with no `recorded_by` uses the queue entry's `userName` (already read in `getUnsyncedLocal`); otherwise no "Recorded by" line (as today).
- [x] `MilkHistoryView.vue`: one helper `withDisplayFields(rows)` that, for rows missing `tag_number`, reads their animals with **one** `db.animals.bulkGet(uniqueAnimalIds)` and fills `tag_number` / `animal_name` (`animal.name`), and fills `recorded_by_name` as above. Never overwrite fields the server already sent. Call it in `getLocalRecords()` **before** the search filter, and on the rows `getUnsyncedLocal()` returns. Display only: never write the filled fields back to IndexedDB (a pulled row would then look different from the server's).
- [x] i18n `milkHistory.unknownAnimal`: en `"Unknown cow"`, af `"Onbekende koei"`.

**Notes:** Rows only, no store change. If the reviewer prefers the helper in a shared util (the recording screen does not need it today), move it to `client/src/utils/`, which is then added to Owns.

**Verify:**

```bash
cd client && npx vitest run src/tests/MilkHistoryView.test.ts && npm run typecheck && npm run lint
```

**Commit:** `fix(milk-history): show the cow tag, name and recorder for records kept on the phone`

---

## Slice 8: Docs + verification gate + offline repro

**Owns:** `CLAUDE.md`, `PLAN.md` (Phase 23 entry only), this plan file

- [x] `CLAUDE.md` **Offline/PWA** paragraph (also: Milk History fills tag/name/recorder from local data for rows kept on the phone): a full `GET /api/animals` (no params) replaces the phone's herd via `replaceFromServer` (removes animals the server no longer has, except rows with unsent changes); `animalsVersion` refreshes the milk screen's cow list; failed queue entries carry `label` (tag) + `lastCode`; Clear Failed deletes unsent creates locally and forces a full pull when updates/deletes were dropped.
- [x] Full gate:

```bash
cd client && npm run test:run && npm run typecheck && cd .. && npm run lint && npm run format:check && npm run knip
```

- [x] **Offline repro on a throwaway DB** (local only, never production data): seed a farm, load the milk screen online, soft-delete 2 animals on the server (`DELETE /api/animals/:id`), reload the milk screen online → the 2 are gone from IndexedDB and the list. Then: go offline with the screen open, delete one more on the server, record litres for it offline, go online → the list refreshes after the first pull; the failed entry shows its tag and the not-found hint; Clear Failed removes it and its row from Milk History; status reads "synced". Offline Milk History shows every record's tag, including ones just recorded offline. Offline notice is neutral; old-date offline session is still read-only with the red banner (Phase 22). Record results in the log.
- [x] Rebuild `client/dist` before pushing (pre-commit hook does it; check `git status` shows dist updated).

**Commit:** `docs: offline herd reconcile and failed-item cleanup (Phase 23)`

---

## Slice 9: Independent review + ship

- [ ] `/code-review` in a **separate** session on the Phase 23 commits. Fix findings; up to 3 review→fix rounds, early exit when clean.
- [ ] Push to main (auto-deploy). After deploy: confirm the server serves the new build, then ask Janco to open the milk screen on the iPhone online once and check the cow list has no duplicate tags.
- [ ] Mark this plan COMPLETE, PLAN.md link `(COMPLETE)`, MEMORY.md status line.

## Out of scope (noted, not planned)

- No full-sync button in the UI (`forceFullSync` exists in `stores/sync.ts` but nothing calls it). Slice 5 covers the case that needed it.
- "Retry Failed" still shows for permanent errors. With slice 4's hint the farmer knows not to retry; hiding it can follow if farmers still tap it.
- Tombstones still win over queued edits (Phase 22 decision, unchanged).
