# Phase 20G: Delete milk records + no more 0 L records

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: DONE (deployed 2026-12-16) — planned 2026-12-16 (user request, decisions below)
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first
> **Build after 20F is merged** (same files: milk store, MilkEntryCard, MilkRecordCard, MilkHistoryView). No migration.

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                            |
| ------------- | ------------------------------------------------ |
| Status        | DONE (deployed 2026-12-16)                       |
| Current slice | —                                                |
| Branch        | `phase-20g`                                      |
| Last commit   | `c0a31296` (merged + deployed)                   |
| Last updated  | 2026-12-16                                       |
| Blockers      | — (20F merged + deployed 2026-12-16, `c333543b`) |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Owns** (stage only these):

- `server/services/writes/milkRecords.ts` (`remove` policy + sample-only `update` policy)
- `server/routes/milkRecords.ts` (`DELETE /:id` middleware only)
- `client/src/stores/milkRecords.ts`
- `client/src/components/molecules/MilkEntryCard.vue`
- `client/src/components/molecules/MilkRecordCard.vue`
- `client/src/views/MilkRecordingView.vue`
- `client/src/views/MilkHistoryView.vue`
- `client/src/i18n/{en,af}.json` (`milkRecording.*`, `milkHistory.*` keys only)
- tests:
  - `server/tests/milkRecords.test.ts`, `server/tests/sync.test.ts`, `server/tests/syncPersistence.test.ts` (milk cases only)
  - `client/src/tests/{MilkEntryCard,MilkRecordingView,MilkRecordCard,MilkHistoryView,milkRecords.store}.test.ts`
- `CLAUDE.md` (milk-records API notes + reports note, Slice 5)
- Slice 5: `server/services/reportService.ts`, `server/routes/reports/production.ts`, `server/tests/reports.test.ts`
- this plan file

**Never touch:** other plans' files, breeding/treatment files, `client/src/db/indexedDB.ts` (no new index needed).

## Why

Seen on prod (2026-12-16): Milk Records shows a **0.0 L** record for cow 1119 (Aand, 15/12/2026, recorded by a worker). Nobody can remove it from the app.

- The server can delete a milk record (`DELETE /api/milk-records/:id`, admin only, records a sync tombstone), but **no screen offers it**: history is read-only and the recording screen has no delete.
- **An empty litres box saves 0** (`MilkEntryCard.handleInput`: `val === '' ? 0 : …`). Typing a number and then clearing it first saves the number, then updates it to 0. Those fake 0 L milkings pull down the averages and the litres-per-cow analytics.

## How it works today (checked 2026-12-16, on `phase-20f`)

- **Server delete:** `writes/milkRecords.ts` `remove()` does `assertAllowed(ctx, { adminOnly: true })`, hard delete, `recordTombstone`, audit. The route `router.delete('/:id', requireAdmin, …)` (line ~229) also blocks non-admins. Sync push `delete` goes through the same `remove()`. Deleting a missing record is `applied`.
- **Client write path:** `writeThrough` accepts `action: 'delete'`. The sync queue folds it: create + delete → nothing (the create never reaches the server), update + delete → delete (`syncManager.ts` ~line 118–122).
- **Store:** `autoSave(cowId, { litres?, sampleNumber? }, ctx)` (20F). `savedIds` = ids the server has or that are queued, `pendingData`/`debounceTimers` per cow, `persistChains` keeps one cow's saves in order. There is no delete function.
- **Unique key:** one record per farm/animal/session/date. After a delete, re-entering litres must create a **new** record (new uuid), so the store must forget the old id.
- **History:** `MilkHistoryView` renders `MilkRecordCard` (no events). Every delete in the app must use `molecules/ConfirmDialog.vue` (CLAUDE.md rule).

## Decisions

Agreed with the user (2026-12-16):

- **D1** Two parts, one plan: (a) a delete button on Milk History; (b) clearing the litres box no longer saves 0.
- **D2** Typing **`0`** on purpose still saves 0 L (the cow gave no milk). Only an **empty** box means "no record".
- **D3** Delete is a **hard delete** with a sync tombstone (as today), so other phones drop the record on their next pull. No undo.

**Answered by the user 2026-12-16: Q1 = (a), Q2 = same as Q1.**

- **Q1 Who may delete?** Today only admins can. Clearing the box on the recording screen is done by whoever records, usually a worker.
  - **(a) CHOSEN:** the record's owner or an admin, the same rule as editing (`PUT`). Server `remove()` uses `assertAllowed({ permission: 'can_record_milk' })` + `assertOwnerOrAdmin`. The route drops `requireAdmin` for `authorize('can_record_milk')`.
  - **(b)** Admin only. For a worker, clearing a saved record then can't delete it. The card would show "Ask an admin to remove this record", and the box goes back to the saved litres.
- **Q2 Who sees the delete button on Milk History?** **CHOSEN:** the same people as Q1 (the owner on their own records, and admins on all), so a worker can fix their own mistake. Alternative: admins only.

## Slices

- [x] **Slice 1: Server delete policy** (Q1) — `efb0f931`
  - If Q1 = (a): in `writes/milkRecords.ts` `remove()`, replace `adminOnly` with `assertAllowed(ctx, { permission: PERMISSION })` + `assertOwnerOrAdmin(ctx, existing, 'recorded_by', 'Not authorised to delete this record')`. In `routes/milkRecords.ts`, swap `requireAdmin` on `DELETE /:id` for `authorize('can_record_milk')`.
  - If Q1 = (b): no server change; skip to Slice 2 and note it here.
  - **Also (user, 2026-12-16, 20F follow-up):** a **sample-number-only** update may be made by anyone with `can_record_milk` on any milking of the farm (a worker labelling bottles for someone else's milking got 403). In `update()`: when the patch holds only `sample_number`, skip `assertOwnerOrAdmin`; litres/discard stay owner or admin. REST `PUT` and sync push both go through it. Check the client (store/MilkEntryCard) doesn't block the sample box on others' records.
  - Tests: owner worker deletes own → 200 + tombstone; worker deletes someone else's → 403; worker without `can_record_milk` → 403; admin deletes any → 200; sync push `delete` by owner → `applied`, by another worker → `error` (non-retryable); another worker sends a sample-only PUT → 200 (and via sync push → `applied`); another worker sends litres → 403.
  - Verify: `npm test -- --testPathPatterns="milkRecords|sync"`
  - Commit: `feat(20G-S1): milk record owner or admin may delete`

- [x] **Slice 2: Store `removeRecord`** (D3) — `36c4e134`
  - `stores/milkRecords.ts`: new `removeRecord(cowId)` for the recording screen, plus `deleteById(id)` for history (or one function with both forms).
    - A debounce is waiting for this cow → clear the timer and `pendingData` first.
    - The record isn't in `savedIds` (never sent, only a draft) → just drop `records[cowId]`; no write.
    - Otherwise, through `persistChains` (so it runs after a create in flight): `writeThrough({ entityType: 'milkRecords', action: 'delete', id, request: () => api.delete(...) })`, then `db.milkRecords.delete(id)`, `savedIds.delete(id)`, drop `records[cowId]`, status `'idle'`.
    - Offline: the queue folds create + delete to nothing, update + delete to delete. Dexie row removed locally either way.
    - On error (403 when Q1 = b, other errors): status `'error'`, `error.value` set, the record stays.
  - **A sample number without litres stays a draft** (20F D6): clearing litres on a record that has a sample number deletes the record but keeps `{ sample_number }` as a local draft, so the "Enter litres to save" hint shows.
  - Tests:
    - clear during the debounce of a new record → no write at all
    - clear a saved record → `api.delete` + Dexie delete; re-entering litres creates a new id
    - offline → `delete` queued (enqueue called with `'delete'`)
    - create in flight + clear → the delete runs after the create (chain order)
    - 403 → status error, record kept
    - sample number kept as a draft after clearing
  - Verify: `cd client && npx vitest run src/tests/milkRecords.store.test.ts`
  - Commit: `feat(20G-S2): milk store can remove a record, offline too`

- [x] **Slice 3: Empty litres box = no record** (D1b, D2) — `9f1eccf1`
  - `MilkEntryCard.vue` `handleInput`: an empty box emits `update` with `null` (not `0`); a typed `0` still emits `0`.
  - `MilkRecordingView.handleUpdate`: `litres === null` → `milkStore.removeRecord(cowId)`, otherwise `autoSave` as today.
  - Q1 = (b) and the user is a worker: show `milkRecording.clearNeedsAdmin` on the card and put the saved litres back on blur (the existing blur sync does this).
  - i18n: `milkRecording.recordRemoved` "Removed" / "Verwyder" (sync badge for a moment, optional); `milkRecording.clearNeedsAdmin` (only if Q1 = b).
  - Tests: card emits `null` on empty and `0` on "0"; view calls `removeRecord` on null; the summary count drops after a clear.
  - Verify: `cd client && npx vitest run src/tests/MilkEntryCard.test.ts src/tests/MilkRecordingView.test.ts`
  - Commit: `feat(20G-S3): clearing the litres box removes the record instead of saving 0`

- [x] **Slice 4: Delete button on Milk History** (D1a, Q2) — `bb2fa849`
  - `MilkRecordCard.vue`: prop `canDelete` → a small bin icon button (`AppIcon`, aria-label `milkHistory.deleteRecord`) that emits `delete`.
  - `MilkHistoryView.vue`: `canDelete(rec)` per Q2 (`authStore.isAdmin` or `rec.recorded_by === authStore.user.id`). `@delete` opens `ConfirmDialog` with the message `milkHistory.confirmDelete` ("Delete the {litres} L record of {tag} ({session}, {date})? This can't be undone."). On confirm, call the store's `deleteById`, then remove the row from the list, `total--`, and show a toast `milkHistory.deleted`. On error, show a toast with `resolveError(extractApiError(err), t)`.
  - Offline: works (queued); the row also disappears from `getUnsyncedLocal` results.
  - i18n en/af: `milkHistory.deleteRecord` "Delete record" / "Skrap rekord", `milkHistory.confirmDelete`, `milkHistory.deleted` "Record deleted" / "Rekord geskrap".
  - Tests: button shown only when `canDelete`; confirm calls the store and removes the card; cancel does nothing; error shows a toast and keeps the card.
  - Verify: `cd client && npx vitest run src/tests/MilkRecordCard.test.ts src/tests/MilkHistoryView.test.ts`
  - Commit: `feat(20G-S4): delete a milk record from Milk History`

- [x] **Slice 5: Empty report says so** (user, 2026-12-16, 20F follow-up) — `4f93b811`
  - Seen on prod: the Milk Samples report for a range with no sample numbers showed only "TOTAL 0.00 / 0 samples", which looks broken.
  - `reportService.ts`: when a report has no rows, PDF and Excel show "No records in this period." instead of the summary row (all reports).
  - `production.ts`: "1 sample" (singular), else "N samples".
  - Tests (`reports.test.ts`): empty range → the "no records" line and no TOTAL; one sample → "1 sample".
  - Verify: `npm test -- --testPathPatterns=reports`
  - Commit: `fix(20G-S5): empty report says "No records in this period."`

## Release checklist

- [x] Full `npm test` (1055), `cd client && npm run test:run` (1173), `npm run lint`, `npm --prefix client run typecheck` green (after S1–S5)
- [x] `npm run test:mysql` — 41/41 files on MariaDB 11.4 (TZ=UTC), after S1–S5
- [x] CLAUDE.md: `DELETE /api/milk-records/:id` = owner or admin (per Q1); an empty litres box removes the record; `PUT` with only `sample_number` = anyone with `can_record_milk`
- [x] Rebuild `client/dist`, push, deploy — `c0a31296`, deploy run green, live bundle checked
- [ ] (user) Tell the farm team: an empty report now says "No records in this period."
- [ ] (user) Tell the farm team: clear the box to remove a wrong entry; the bin on Milk Records deletes old ones.
- [x] 0.0 L record of cow 1119 (ANGORA, 15/12 Aand 16:45, by Kirslee Job) deleted on prod through `writes/milkRecords.remove` as admin Janco: tombstone + audit written. It was the only 0 L record on prod.

## Out of scope

- Bulk delete / "delete all 0 L records" (a few on prod; delete them one by one, or a one-off script if there turn out to be many)
- Undo after delete (D3)
- Editing litres from Milk History (still the recording screen, 20F D7)

## Progress log

| Date       | Who  | What                                                                |
| ---------- | ---- | ------------------------------------------------------------------- |
| 2026-12-16 | main | Plan written from user request                                      |
| 2026-12-16 | main | Q1 = owner or admin, Q2 = same                                      |
| 2026-12-16 | main | 20F merged; sample-only edits by any milk recorder added to Slice 1 |
| 2026-12-16 | main | Slice 5 (empty report message) added and built, from user request   |
| 2026-12-16 | 20G  | Slices 1–4 built; release checks green; IN REVIEW                   |

## Deviations

- **D-1 (plan check, Slice 1):** `server/tests/syncPersistence.test.ts` had a parity test pinning the old rule ("worker can't delete own milk record"). Flipped to the new rule; file added to **Owns** (milk case only).
- **D-2 (plan check, Slice 1):** "sample-only" = the patch's keys are exactly `sample_number` (raw patch, before validation). Litres sent alongside a sample number (even unchanged) still need owner or admin. The client already sends only dirty fields on update, so a sample edit on someone else's record is a sample-only patch. Client doesn't block the sample box on others' records (checked).
- **D-3 (plan check, Slice 4):** a record saved offline and still queued is cached by the store without `recorded_by` (the create payload has none), so `canDelete` would hide the bin from its own recorder. `MilkHistoryView.getUnsyncedLocal` fills `recorded_by` from the queue entry's `userId` when the row lacks it.
- **D-5 (Slice 2):** `removeRecord` always runs on the cow's `persistChains` step and checks `savedIds` there (not up front): a create still in flight isn't in `savedIds` yet. `_write` no longer puts a record back on screen when the card no longer shows that id (the box was cleared while its create was in flight). After a clear the sample-number draft gets a **new** id: the server refuses a create that reuses a deleted id (`DELETED`). New sync status `'removed'` (shown by the card in Slice 3). `deleteById(record)` takes `{ id, animal_id }` so it can wait on that cow's chain; a 404 counts as deleted.
- **D-6 (Slice 3):** the card ignores an empty value when the browser flags `validity.badInput` (a half-typed `-` or `e` also reads as `''`), so only a really empty box removes the record. `milkRecording.recordRemoved` ("✓ Removed" / "✓ Verwyder") is shown via the new `'removed'` status (green, like Saved). `clearNeedsAdmin` not needed (Q1 = a).
- **D-7 (Slice 4):** `canDelete(rec)` = admin, or `can_record_milk` + `rec.recorded_by === user.id` (mirrors the server, so a worker who lost the permission sees no bin). The bin passes the record to `deleteById`. The ConfirmDialog stays open with its spinner while deleting; on error it closes and a toast explains.
- **D-4 (plan check, Slice 1):** the route still imported `requireAdmin` only for DELETE; the import is removed with it.

## Handoff log

### 2026-12-16 — build session (Slices 1–4), status IN REVIEW

- **Done:** S1 `efb0f931`, S2 `36c4e134`, S3 `9f1eccf1`, S4 `bb2fa849` on `phase-20g` (S5 `4f93b811` was built by another session on the same branch). Release checks green: backend 1055, client 1173, lint, typecheck, MySQL 41/41. CLAUDE.md milk notes updated (committed with this entry).
- **Not done (by instruction):** rebuild `client/dist`, push, deploy; tell the farm team; delete the 0.0 L record of cow 1119.
- **Review hints for `/code-review`:**
  - Store (`stores/milkRecords.ts`): `removeRecord` runs on the cow's `persistChains` and checks `savedIds` there; `_write` no longer puts a record back on screen when the card shows another id (cleared mid-create). Look at races: clear → retype during the delete; clear while a create gets a 409.
  - Known edge, left as is: clearing the box while a create is in flight that then gets a 409 (another phone recorded the cow) leaves the other phone's record in place and the card empty until reload. It isn't ours to delete.
  - Server: sample-only = patch keys exactly `['sample_number']` (D-2).
- **Deviations:** D-1 … D-7 above.

### 2026-12-16 — review + ship (same session as the build)

- Independent review (auditor agent, fresh context): **no blockers**. 4 nits: (1) clear after a 409 shows "removed" while the other worker's record stays: correct, comment added; (2) an offline delete later rejected by the server leaves Dexie early: accepted (bin hidden for non-owners, record returns on next pull, shown in SyncPanel); (3) `fetchSession` could read the server before a running delete landed: **fixed**, it now awaits `persistChains` (+ test); (4) pre-existing: queue delete-fold drops another worker's create on a shared phone: left as is, not made worse by 20G.
- Merged to `main` from a worktree (the main tree had another session's uncommitted client edits; the pre-commit `client/dist` build must not pick them up).
