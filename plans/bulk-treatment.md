# Phase 20C: Bulk treatment by group + batch undo

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: IN REVIEW — decisions locked 2026-12-14; plan checked 2026-12-15 (20B shipped as `0fe5ed4`)
> Depends on: [20B Melk](melk-calving-phase.md) (DONE: computed Melk, calving-based phases)
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first; batch undo needs delete tombstones
> Siblings: [20A Quick wins](farmer-quick-wins.md) · [20D Breeding alerts](breeding-push-alerts.md)

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value              |
| ------------- | ------------------ |
| Status        | IN REVIEW          |
| Current slice | all slices done    |
| Branch        | `phase-20c`        |
| Last commit   | see Handoff log    |
| Last updated  | 2026-12-15         |
| Blockers      | none (20B is DONE) |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Owns** (stage only these): `server/migrations/043_add_treatment_batch_id.js`, `server/services/writes/treatments.ts`, `server/routes/treatments.ts`, `client/src/services/offlineWrite.ts` (new batch-create helper only), `client/src/stores/treatments.ts`, `client/src/db/indexedDB.ts`, `client/src/composables/useAnimalGroupFilter.ts`, `client/src/composables/useToast.ts`, `components/molecules/{ChipMultiSelect,ToastMessage}.vue`, `components/organisms/AnimalGroupPicker.vue`, `LogTreatmentView.vue`, `TreatmentDetailView.vue`, `client/src/i18n/{en,af}.json`, help topic (`config/helpTopicData.ts`, `HelpLibraryView.vue`), `CLAUDE.md` (API + components notes only), `server/tests/architecture.test.ts` only if needed, related tests, this plan file.

**Rules**

- Group chips in two rows. Ticks within a row add animals together; ticks across rows narrow the selection:
  - Life phase: Calves · Heifers · Cows · Young bulls · Bulls (**cattle**). A sheep farm gets Lambs · Ewes · Rams: the chip codes come from the farm species' `life_phases` (`speciesStore.farmSpecies`), the labels from i18n `animalGroup` plurals
  - Status: Melk · Droog · Dragtig
    - **Melk** = `isInMilk()` (female, phase cow/ewe, status active/pregnant/sick), so a pregnant or sick cow in milk is both Melk and Dragtig
    - **Droog** = status `dry`; **Dragtig** = status `pregnant`
    - Melk and Droog show only when the `milkRecording` flag is on (same gate as the Melk badge); Dragtig always
  - A row with no chip ticked doesn't narrow. No chip ticked at all = no group selection (the list stays for hand-picking)
- Individual animals can be unticked after group selection
- Sold, dead and deleted animals are never included (the picker's list excludes them; the server accepts any live animal of the farm)
- Total cost is split evenly per animal, rounded to cents; the remainder goes on the first animal
- Each animal gets its own withdrawal dates (same rules as a single treatment)
- Undo = delete the whole batch, **admin only**, works offline. Rows of the batch still unsent in the queue are dropped from the queue instead of deleted on the server

### Scope

**In scope**

- `batch_id` on treatments
- Batch create/delete API
- Reusable group picker
- Bulk mode in the treatment form
- Undo toast + "Delete whole batch"
- Offline support

**Out of scope**

- Bulk breeding/milk (the picker is reusable, but only treatments use it now)
- Linking a bulk treatment to health issues

**Assumptions**

- Existing treatments keep `batch_id = NULL` and behave exactly as today

---

- [x] **Foundation: treatment-building logic in one service** — done by Phase 19.5: `server/services/writes/treatments.ts` owns create/remove (life phase, med validation, withdrawal dates, junction rows, audit, tombstones) for REST and sync. Batch create must reuse its row-building, not copy it.

- [x] **Slice 1: Batch create + delete API** — `12300de`
  - Files:
    - `server/migrations/043_add_treatment_batch_id.js`: nullable `batch_id` uuid + index `(farm_id, batch_id)`
    - `server/services/writes/treatments.ts`: `createBatch`, `deleteBatch` (one transaction, all-or-nothing; deleteBatch writes a tombstone per treatment)
    - `server/routes/treatments.ts` (261 lines; thin handlers via `withWrite(req, (ctx) => treatmentWrites.x(ctx, …))`, like the existing POST/DELETE):
      - `POST /api/treatments/batch` (`can_log_treatments`). Body `{ batch_id, treatments: [{ id, animal_id }] (1..500), treatment_date, medications[], total_cost?, is_vet_visit?, vet_name?, notes? }`. Client ids per treatment let the offline fallback queue the same records. 404 if any animal is missing or belongs to another farm. A retry with the same `batch_id` returns the existing batch (idempotent).
      - `DELETE /api/treatments/batch/:batchId` (`requireAdmin`): deletes treatments + `treatment_medications`, one audit entry
    - `server/services/writes/treatments.ts`: add optional `batch_id` (uuid) to `createSchema` (REST and sync push share it; there is no separate sync field list any more). `createBatch` must reuse the same per-animal row building as `create()` (`skipsMilkWithdrawal`, medication validation, withdrawal dates, junction rows). Extract a private helper rather than copy it. Register the batch routes **before** `GET /:id` / `DELETE /:id` so `/batch` isn't read as an id.
    - Route note: `POST /batch` and `DELETE /batch/:batchId` can't collide with `POST /` / `DELETE /:id` (different path shape), so ordering is not critical; keep them above `/:id` anyway.
    - `GET /api/treatments/:id` returns `batch_size` (rows sharing the `batch_id`) when `batch_id` is set (used by Slice 4).
    - `server/tests/treatments-batch.test.js` (REST) + sync push of a whole batch (create + delete, tombstones) in the same file
  - Verify: 3 animals + R100 → 33.34 / 33.33 / 33.33; male + heifer get no milk withdrawal; cross-farm animal → 404; worker DELETE → 403; 501 ids → 400; same `batch_id` twice → no duplicates

- [x] **Slice 2: Group picker (reusable)** — `48e3471`
  - Files:
    - `client/src/composables/useAnimalGroupFilter.ts` (new): pure logic; uses `computeLifePhase` (`utils/lifePhase.ts`, with `speciesStore.lifePhasesFor(animal)` and the breed type) + `isInMilkPhase` (`utils/inMilk.ts`). Selection model: group set from the chips, minus hand-unticked ids, plus hand-ticked ids; a chip change keeps hand-unticks only for animals still in the group
    - `components/molecules/ChipMultiSelect.vue` (new): one chip row, `v-model` array, per-chip counts (global `.chip` classes)
    - `components/organisms/AnimalGroupPicker.vue` (new): two `ChipMultiSelect` rows, search, tick list, "N selected", select all/none; `v-model` = animal id array
    - tests: composable truth table + picker interaction
  - Verify: Young bulls + Bulls → both groups; Cows + Droog → only dry cows; a manual untick survives chip changes for animals still in the selection

- [x] **Slice 3: Bulk mode in the treatment form — online + offline** — `1d017c8`
  - Files:
    - `LogTreatmentView.vue`: "One animal / Many animals" toggle; bulk mode shows `AnimalGroupPicker`, hides the health-issue link, labels cost "Total cost, split across N (R x each)"
    - `client/src/services/offlineWrite.ts`: add `writeThroughCreateBatch({ entityType, creates: [{ id, data }], request })`, the create twin of the existing `writeThroughBatch` (which only queues updates). Online → one request; offline or any network failure → each record is queued as its own `create` with its client id. **Stores never call `enqueue` directly.**
    - `client/src/stores/treatments.ts`:
      - `createBatch()`: generates `batch_id` + one client uuid per animal, computes each row's cost share and local withdrawal (`maxWithdrawalDates` / `NON_MILKING_PHASES` from `client/src/utils/withdrawal.ts`, same as single create), writes the rows to Dexie, then `writeThroughCreateBatch` → `POST /treatments/batch` (body carries the client ids so a retry converges)
      - `removeBatch(batchId)`: online → `DELETE /treatments/batch/:id`; offline → `writeThrough({ action: 'delete' })` per treatment. Queue compaction already drops create+delete pairs that never synced, so unsynced rows never reach the server.
    - `client/src/db/indexedDB.ts`: `batch_id` index on `treatments` (**schema version 14**; current is 13)
    - `client/src/composables/useToast.ts` `show()` gains an optional `action: { label, onClick }`; `components/molecules/ToastMessage.vue` renders it as a button (today it only shows text)
    - i18n (en + af): `animalGroup.*` (phase plurals, Melk/Droog/Dragtig, counts, select all/none), `treatments.bulk*`
    - Help topic "Treat a group" moves here from Release (`config/helpTopicData.ts`, `HelpLibraryView.vue`, i18n `help.topics`)
    - `removeBatch`: rows with unsent changes (`hasPending`) go through per-row `writeThrough` delete (queue compaction drops them); the rest go in one `DELETE /treatments/batch/:id` online, or per-row queued deletes offline
  - Verify: online save of 50 → 1 request + Undo toast (admin only); offline save of 50 → 50 queued, synced on reconnect; offline Undo before sync → queue emptied, nothing reaches the server

- [x] **Slice 4: Batch info on treatment detail** — `b8cfc7d`
  - Files: `TreatmentDetailView.vue`: "Part of a batch of N animals" + admin "Delete whole batch" via `ConfirmDialog`; `GET /api/treatments/:id` returns `batch_size` when `batch_id` is set
  - Verify: confirm → all N gone, return to list; non-admin sees info, no button

---

## Release

- [x] CLAUDE.md: batch endpoints, components (`ChipMultiSelect`, `AnimalGroupPicker`)
- [ ] MEMORY.md: latest migration 043 (orchestrator: sub-plans may not edit MEMORY.md)
- [x] Full test suites, lint, typecheck, knip; rebuild `client/dist` (pre-commit hook)
- [x] Help topic "Treat a group" (en + af) — built in Slice 3

### Risks & Open Questions

- **Sync push size:** the server accepts max 100 changes per push and `pushChanges()` sends one slice of 100 per sync cycle. An offline batch of 500 therefore syncs over 5 cycles; other phones briefly see part of the batch. Acceptable, but Slice 3's test must cover a 150-animal offline batch (2 cycles).
- **Batch undo relies on delete tombstones reaching other phones.** Covered by Phase 19.5: `treatments.remove()` writes a `sync_tombstones` row for every hard delete. Slice 1 adds a test that an incremental pull after `DELETE /treatments/batch/:id` returns a tombstone for every deleted treatment.

---

## Deviations

> Anything built differently from this plan, and why. An agent must record a deviation here **before** committing it. Unrecorded deviations are treated as bugs in review.

- **Plan check 2026-12-15 (plan fixed, no code yet):**
  - 20B is DONE; blocker cleared. Chips: Melk is computed (`isInMilkPhase`), not a status; Melk/Droog hide when `milkRecording` is off; life-phase chips follow the farm species (sheep: Lambs/Ewes/Rams).
  - The plan said "register batch routes before `/:id`": harmless either way (different path shape); kept as a tidy-up.
  - `removeBatch` must handle batch rows still unsent in the queue (added).
  - `GET /:id` `batch_size` moved into Slice 1 (server) so Slice 4 is UI only.
  - Owns extended: help topic files, CLAUDE.md. Plan file itself holds the user's earlier uncommitted edits; they ride along in the first plan commit.
- **S1:** a batch writes ONE audit entry (`treatment_batch`) on create as well as delete, not one per animal. `POST /batch` answers `{ batch_id, count, treatments[] }` (rows joined like `GET /treatments`). MariaDB showed rows of one batch share a `created_at` second, so tests key by animal, not order.
- **S3 Dexie:** v7–v13 declare a `SCHEMA_V13` without `batch_id`; only v14 declares it, matching Dexie's documented model. (Review round 1 showed Dexie 4 reads the installed schema on upgrade, so the old shared object would also have worked; `indexedDBUpgrade.test.ts` now guards the v13 → v14 upgrade either way.)
- **S3 extra files:** `client/src/utils/splitCost.ts` (client copy of the server split, parity-tested in `server/tests/clientParity.test.ts`), `client/src/tests/treatmentsBatchOffline.test.ts` (real fake-indexeddb queue + `pushChanges`).
- **S3 offline undo of synced rows:** if the batch DELETE fails offline, `removeBatch` queues a delete per row passing `writeThrough` the error it already got, so no second request per row is attempted.
- **Plan names:** the test file is `server/tests/treatments-batch.test.ts` (this repo's tests are `.ts`); the service function is `removeBatch` (plan: `deleteBatch`).
- **Review round 1 (Opus auditor), fixed:**
  - _Undo after a save that timed out_ (important): `writeThroughCreateBatch` now reports `maybeOnServer` (the request failed while the device was online), the store flags those local rows `maybe_on_server`, and `removeBatch` also deletes them on the server (`DELETE /batch`, 404 = fine; offline = a queued delete per row, applied as a no-op if the row never arrived).
  - _Failed undo left unsyncable rows_ (important): `removeBatch` now sends the server DELETE first and drops queued creates only after it succeeded (or 404 / offline); a real server error changes nothing on the phone.
  - _Undone batch coming back_ (minor ×2): a treatment create (single, sync push, or batch) whose client id has a `sync_tombstones` row is refused `409 DELETED` (not retryable; shows in the Sync panel). Migration 043 adds index `(farm_id, entity_id)` on `sync_tombstones` for that lookup.
  - Migration 043 index steps are now idempotent (named-index check), down() too.
  - `TreatmentDetailView` delete-batch error text is the real error (`resolveError(extractApiError(err), t)`); it still replaces the card with the error + Retry state, like the existing single delete.
  - Misleading server test title fixed; new tests: DELETED on push/re-post, timeout + undo (online / 404 / offline), failed undo keeps queued creates, Dexie v13 → v14 upgrade.
- **Self-check after round 1 (Opus), fixed:** Enter in the picker's search box submitted the surrounding treatment form (saving the batch early); it is now swallowed. The bulk cost label leaves out "(R0.00 each)" until a cost is entered (new key `treatments.bulkCostNoTotal`).
- **Review round 1, not changed (recorded):**
  - _Any `batch_id` on a single create:_ needed so queued offline creates carry the batch. A user with `can_log_treatments` could attach a treatment to someone else's batch, so "Delete whole batch" (admin only, shows the count first) would remove it too. Low risk, same farm only.
  - _Audit shape:_ an online batch writes one `treatment_batch` create entry; a batch synced from the offline queue writes one `treatment` create entry per row (it goes through the single create path). Undo always writes one `treatment_batch` delete entry.
  - _Undo toast without ConfirmDialog:_ the plan asks for an Undo toast; tapping Undo is itself the explicit choice, and it only removes what was just saved. "Delete whole batch" on the detail screen does use ConfirmDialog.
- **Review round 2 (Opus auditor), fixed:**
  - _Undone batch partly coming back_ (important): round 1's tombstone check only covered rows the server had when the batch was undone. `removeBatch` now also writes a `treatment_batch` tombstone for the batch id, and `create()` / `createBatch` refuse `DELETED` for any row of an undone batch, including rows the server never saw (rest of a partly synced offline batch). That tombstone type is not a synced entity, so pull never sends it.
  - _Signal lost mid-save_ (important): `maybeOnServer` is now judged by whether the device was online when the request started (by the time a lost-signal error arrives, `navigator.onLine` is already false).
  - _Queueing 500 rows_ (minor): new `enqueueMany()` in `client/src/services/syncManager.ts` (outside Owns) queues a batch in ONE transaction (all or none, same folding rules, one count refresh); `enqueue()` now shares its per-item logic. `offlineWrite.ts` uses it in `writeThroughCreateBatch` and exposes `queueDeletes()` for undo, so the store still never calls the queue directly.
  - _Detail count_ (minor): online `batch_size` is the larger of the server count and this phone's rows of the batch, so "Delete whole batch" shows what it removes.
- **Review round 2, not changed:**
  - Undo tapped while the batch's creates are being pushed: the push result writes the rows back into IndexedDB briefly; the queued deletes remove them on the next push (converges, no data loss).
  - `PLAN.md` Phase 20 conventions still say Dexie is at version 13: PLAN.md is the orchestrator's; reported back (20C uses v14, so 20D's next is v15).
- **Review round 3 (Opus auditor, last round), fixed:**
  - _Offline undo skipped the batch tombstone_ (important): an undo made offline queued one delete per row, so rows of the batch still on another phone (or still in flight) could come back later. It now queues ONE `treatments` delete whose id is the batch id; the server's `remove()` sees no treatment with that id but rows with that `batch_id` and runs `removeBatch` (admin only, tombstones per row + batch tombstone). A worker's queued batch undo is refused like a REST one. Unsent rows still just drop out of the queue.
  - _Undo of a batch the server has no rows of yet_ (important): `DELETE /batch/:id` (and the queued batch delete) with no rows used to 404 and write nothing, so a save still under way could land after the undo. It now writes the batch tombstone and answers 200 `count: 0`; `createBatch` re-checks that tombstone after its inserts with a locking read (`FOR SHARE` on MySQL) and rolls back if an undo landed meanwhile. Another farm's batch id only gets a tombstone in the caller's own farm.
  - _Own undo racing a push_ (minor): a create refused as `DELETED` while this phone has its own delete for that record queued is now dropped quietly in `syncManager.applyResult` (outside Owns) instead of showing as a failed item.
- **Review round 3, not changed:**
  - Detail-screen batch count can be briefly stale while another phone's rows of the batch are still syncing: display only; "Delete whole batch" removes what the server has plus a tombstone for the rest.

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

### 2026-12-15 — plan check + S1–S4 + Release + review round 1 — DONE (IN REVIEW)

- Done: prerequisite check (BE 905 / FE 1011 green on `main` `0fe5ed4`); plan check (see Deviations); all four slices; CLAUDE.md; help topic; Opus auditor review round 1, fixes above.
- Commit(s): `12300de` S1, `48e3471` S2, `1d017c8` S3, `b8cfc7d` S4, then the review-fix commit. Branch `phase-20c`, not pushed.
- Tests: see the final summary of the session (BE + FE full suites, lint, both typechecks, knip clean on new code); MariaDB 11.4 (TZ=UTC) 37/37 after S1 and after the last server change.
- Production (read-only, 2026-12-15): MariaDB 11.4.14, migrations at 042, `treatments` empty, no `batch_id` column or index-name clash; 043 is safe.
- Review round 2 (Opus) + fixes, see Deviations. Self-check (Opus) between rounds: Enter in picker search submitted the form (fixed).
- Next: orchestrator `/code-review`, phone check, then merge + deploy. MEMORY.md: latest migration 043 (orchestrator). PLAN.md: Dexie v14.
- Notes: this plan file also carried the user's earlier uncommitted edits; they went in with the S1 commit.

### 2026-12-15 — review round 3 + fixes — DONE (IN REVIEW)

- Done: Opus auditor round 3 (max rounds reached); fixes in Deviations. Commits: `855c22d`, `94b7444` (round 2), then the round 3 commit.
- Tests: BE 952 / FE 1089 pass; lint, client vue-tsc and server tsc clean; MariaDB 11.4 (TZ=UTC) rerun after the last server change.
- Next: orchestrator review + phone check. Rebuild `client/dist` from a clean tree before pushing: a parallel session's uncommitted life-phase work was in the tree when the hook built dist.
