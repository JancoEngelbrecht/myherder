# Phase 20C: Bulk treatment by group + batch undo

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: NOT STARTED — decisions locked 2026-12-14
> Depends on: [20B Melk](melk-calving-phase.md) (Melk status chip + calving-based phases)
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first; batch undo needs delete tombstones
> Siblings: [20A Quick wins](farmer-quick-wins.md) · [20D Breeding alerts](breeding-push-alerts.md)

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                                                              |
| ------------- | ---------------------------------------------------------------------------------- |
| Status        | NOT STARTED                                                                        |
| Current slice | —                                                                                  |
| Branch        | `phase-20c`                                                                        |
| Last commit   | —                                                                                  |
| Last updated  | —                                                                                  |
| Blockers      | Phase 19.5 unified write path (done on `feat/unified-write-path`) — merge it first |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Rules**

- Group chips in two rows. Ticks within a row add animals together; ticks across rows narrow the selection:
  - Life phase: Calves · Heifers · Cows · Young bulls · Bulls
  - Status: Melk · Droog · Dragtig
- Individual animals can be unticked after group selection
- Sold, dead and deleted animals are never included
- Total cost is split evenly per animal, rounded to cents; the remainder goes on the first animal
- Each animal gets its own withdrawal dates (same rules as a single treatment)
- Undo = delete the whole batch, **admin only**, works offline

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

- [ ] **Slice 1: Batch create + delete API**
  - Files:
    - `server/migrations/043_add_treatment_batch_id.js`: nullable `batch_id` uuid + index `(farm_id, batch_id)`
    - `server/services/writes/treatments.ts`: `createBatch`, `deleteBatch` (one transaction, all-or-nothing; deleteBatch writes a tombstone per treatment)
    - `server/routes/treatments.ts`:
      - `POST /api/treatments/batch` (`can_log_treatments`). Body `{ batch_id, animal_ids[1..500], treatment_date, medications[], total_cost?, is_vet_visit?, vet_name?, notes? }`. 404 if any animal is missing or belongs to another farm. A retry with the same `batch_id` returns the existing batch (idempotent).
      - `DELETE /api/treatments/batch/:batchId` (`requireAdmin`): deletes treatments + `treatment_medications`, one audit entry
    - `server/services/writes/treatments.ts`: accept `batch_id` in the create schema (REST and sync push share it — there is no separate sync field list any more)
    - `server/tests/treatments-batch.test.js`
  - Verify: 3 animals + R100 → 33.34 / 33.33 / 33.33; male + heifer get no milk withdrawal; cross-farm animal → 404; worker DELETE → 403; 501 ids → 400; same `batch_id` twice → no duplicates

- [ ] **Slice 2: Group picker (reusable)**
  - Files:
    - `client/src/composables/useAnimalGroupFilter.ts` (new): pure logic; uses `computeLifePhase` + `isInMilk`
    - `components/molecules/ChipMultiSelect.vue` (new): one chip row, `v-model` array, per-chip counts (global `.chip` classes)
    - `components/organisms/AnimalGroupPicker.vue` (new): two `ChipMultiSelect` rows, search, tick list, "N selected", select all/none; `v-model` = animal id array
    - tests: composable truth table + picker interaction
  - Verify: Young bulls + Bulls → both groups; Cows + Droog → only dry cows; a manual untick survives chip changes for animals still in the selection

- [ ] **Slice 3: Bulk mode in the treatment form — online + offline**
  - Files:
    - `LogTreatmentView.vue`: "One animal / Many animals" toggle; bulk mode shows `AnimalGroupPicker`, hides the health-issue link, labels cost "Total cost, split across N (R x each)"
    - `client/src/stores/treatments.ts`:
      - `createBatch()`: generates `batch_id`, tries `POST /treatments/batch`; on offline error writes N local treatments (local withdrawal calc, same as single create) to Dexie and enqueues N `treatments` creates carrying `batch_id`
      - `removeBatch(batchId)`: online → DELETE; offline → `dequeueByEntityId` for unsynced rows, enqueue deletes for synced ones
    - `client/src/db/indexedDB.ts`: `batch_id` index (schema version 13)
    - `components/molecules/ToastMessage.vue`: optional action button ("Undo"), extending the existing toast
    - i18n (en + af)
  - Verify: online save of 50 → 1 request + Undo toast (admin only); offline save of 50 → 50 queued, synced on reconnect; offline Undo before sync → queue emptied, nothing reaches the server

- [ ] **Slice 4: Batch info on treatment detail**
  - Files: `TreatmentDetailView.vue`: "Part of a batch of N animals" + admin "Delete whole batch" via `ConfirmDialog`; `GET /api/treatments/:id` returns `batch_size` when `batch_id` is set
  - Verify: confirm → all N gone, return to list; non-admin sees info, no button

---

## Release

- [ ] CLAUDE.md: batch endpoints, components (`ChipMultiSelect`, `AnimalGroupPicker`)
- [ ] MEMORY.md: latest migration 043
- [ ] Full test suites, lint, typecheck, knip; rebuild `client/dist`
- [ ] Help topic "Treat a group" (en + af)

### Risks & Open Questions

- **Sync push size:** an offline batch of 500 = 500 queue items. Check the `/api/sync/push` body limit and `syncManager` chunking before Slice 3.
- **Batch undo relies on delete tombstones reaching other phones.** Covered by Phase 19.5: `treatments.remove()` writes a `sync_tombstones` row for every hard delete. Slice 1 adds a test that an incremental pull after `DELETE /treatments/batch/:id` returns a tombstone for every deleted treatment.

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
