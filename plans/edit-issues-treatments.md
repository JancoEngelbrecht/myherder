# Phase 28: Edit Health Issues and Treatments, Clear Delete Block

> Status: DEPLOYED 2026-12-23 (main 3ef92eb4). Audited 2026-12-23 against origin/main 4dc6037f (after Phases 26 + 27); plan updated with the outcome (see Progress Log). Built in worktree `C:/projects/myherder.worktrees/phase-28`, branch `phase-28-edit-issues-treatments`.

## Why

The user (2026-12-17, screenshots of a Metritis issue on cow 2213) found that:

1. **A health issue can't be edited.** Only its status changes (Merk as Opgelos / Behandel). A wrong issue type, severity, teats, notes or date can't be fixed.
2. **A treatment can't be edited at all.** A wrong medicine, dose, date, cost or vet can only be fixed by deleting and logging again, which loses the record and moves the withdrawal dates.
3. **Delete of an issue with a linked treatment fails badly.** The server refuses (on purpose: the treatment points at the issue), but:
   - the message is English only ("Cannot delete: issue has linked treatments"), no `code`, so the app can't translate it;
   - `IssueDetailView` puts the error in the page-level `error`, so the whole issue disappears behind "Probeer weer";
   - the farmer isn't told which treatments are linked, or what to do.

## What changes for the farmer

- **Issue detail** gets a **Wysig** (Edit) button. It opens the log-issue form filled in; save goes back to the detail. Works offline (synced later).
- **Issue detail** lists the **treatments already given for this issue** ("Behandelings"): date and time, medicines + dose, who gave it, milk withdrawal end (or "Klaar" when over), each opening the treatment. The farmer sees at a glance what was already given.
- **Delete an issue that has treatments:** the confirm dialog says "This also deletes 2 treatments for this issue." Confirm deletes the issue **and** its treatments together (all or nothing). An issue without treatments deletes as today. Errors show under the buttons; the issue never disappears behind "Probeer weer".
- **Treatment detail** gets a **Wysig** button. Medicines, doses, date and time, cost, vet visit, vet name, notes and linked issue can be changed. Withdrawal end dates are recalculated on save.
- **Group treatment** ("treat a group"): the detail offers **Wysig hierdie dier** (this animal only) and **Wysig hele groep** (whole group: date and time, medicines + doses, total cost (split again), vet, notes for every animal of the group at once).
- **Milk safety after an edit:** milk of the animal recorded from the treatment date up to the (new) milk withdrawal end that is not yet discarded is **marked discarded automatically** (reason "Medication withdrawal until …"), because withdrawal milk is never accepted. The farmer sees how many records were discarded. A shorter withdrawal never un-discards milk.

## Facts checked against the code (2026-12-17, re-checked 2026-12-23 on 4dc6037f)

**Health issues**

- Write service `server/services/writes/healthIssues.ts`: `createSchema` (animal_id, issue_types[], severity, affected_teats[], description, observed_at, status), `statusSchema`; `update()` validates `statusSchema` only, audits `status_change`. `remove()` (admin) throws `DomainError(409, 'Cannot delete: issue has linked treatments')` at :117, no code. JSON columns `issue_types`, `affected_teats` (`decodeJson`/`encodeJson`). Owner column `reported_by`.
- Routes `server/routes/healthIssues.ts` (167 lines): `PATCH /:id/status` (`can_log_issues`), `DELETE /:id` (`requireAdmin`). No general PATCH.
- Store `client/src/stores/healthIssues.ts`: `updateStatus()` uses `writeThrough({ action: 'update', baseUpdatedAt })` (:74). Copy that for a general `update()`.
- Views: `LogIssueView.vue` (321 lines, create only, prefill from `route.query.animal_id`); `IssueDetailView.vue`: `handleDelete()` catch sets page `error` (:297-299); "Teken Behandeling aan" links to `/log/treatment?animal_id=&health_issue_id=` (:151). No linked-treatment list.
- Router: `/log/issue`, `/issues/:id` (`client/src/router/index.ts` ~:153, :184).

**Treatments**

- Write service `server/services/writes/treatments.ts`: `update()` throws `'Treatments cannot be edited'` (~:378). `createSchema`, `loadMedications()` (active only, 404 on inactive), `withdrawalEnds(date, meds, medMap, skipMilk)`, `skipsMilkWithdrawal(ctx, animal, cache)`, `buildRows()` ( row keeps first medicine in `medication_id`/`dosage`, all medicines in `treatment_medications`). Owner column `administered_by`. `remove()` admin only (~:383; an unknown id that is a batch id removes the batch). **From Phase 27:** `medicinesOf(ctx, treatments)` (junction, fallback `medication_id`) and `recalcWithdrawals()`, whose rule is: a treatment that was given with a milk withdrawal keeps one, whatever the animal's life phase is now (`skipMilk = !oldMilk && skipsMilkWithdrawal(...)`).
- Routes `server/routes/treatments.ts` (166 lines; reads in `services/treatmentReads.ts`): no PUT/PATCH. `GET /:id` adds `batch_size`.
- Store `client/src/stores/treatments.ts`: `buildLocalTreatment(payload)` (:140) computes withdrawal ends offline; `create`/`createBatch`/`remove`/`removeBatch`. No update.
- Views: `LogTreatmentView.vue` (657 lines, single + "treat a group" toggle, `health_issue_id` select :181); `TreatmentDetailView.vue` (417 lines, admin delete + delete batch).
- Milk discard is decided **at capture** (`applyWithdrawalFlag()` in `server/services/writes/milkRecords.ts`). **From Phase 27:** `discardForWithdrawal(ctx, { animalId, fromDate, milkEnd, source })` in the same file marks saved milk from `fromDate` to the day of `milkEnd` discarded (never un-discards, bumps `updated_at`, audits `_withdrawal_change: source`).
- Client: `buildLocalTreatment()` in `stores/treatments.ts` (~:205) uses `maxWithdrawalDates()` (`utils/withdrawal`) with the plain phase rule; `utils/splitCost.ts` mirrors the server split; `queueDeletes` exported from `offlineWrite.ts`. `LogTreatmentView.vue` is 657 lines, `IssueDetailView.vue` 613.

**Shared**

- Policy: `assertOwnerOrAdmin(ctx, row, ownerField)` in `server/services/writes/policy.ts:38` (milk records use it).
- Sync push calls the entity's write-service `update(ctx, id, patch, { baseUpdatedAt })`; `assertNotStale` gives conflicts. Offline queue folds updates per record (`client/src/services/offlineWrite.ts`).
- Edit-in-the-log-form pattern: breeding `/breed/edit/:id` → `LogBreedingView.vue` with `editMode = !!route.params.id` (:282), `meta.form: true`.
- Error codes: server `DomainError(status, msg, { code })`; client reads `err.response?.data?.code` (see `TAG_TAKEN` in `AnimalFormView.vue`). `resolveError()` only translates `errors.*` keys, so a code → i18n key mapping is done in the view.

## Contract (fixed: slices build against this)

### Health issue edit

- `healthIssues.ts`: new `editSchema` = `createSchema` fields **without** `id`, `animal_id`, `status`, all optional (`issue_types` min 1 when sent). `update(ctx, id, patch, opts)` accepts status **and** edit fields:
  - permission `can_log_issues`; edit fields need `assertOwnerOrAdmin(ctx, existing, 'reported_by')` **(decided, Q1)**; a status-only patch keeps today's rule (anyone with the permission).
  - `animal_id` in a patch → 400 `ANIMAL_LOCKED` **(decided, Q2)**.
  - writes only changed fields + `updated_at`; audit `update` with old/new of the changed fields (status change still audited as `status_change`).
- Route `PATCH /api/health-issues/:id` (`can_log_issues`) → `withWrite(req, ctx => service.update(ctx, id, req.body))`, returns the parsed row. `PATCH /:id/status` stays.
- `remove()` (admin, decided Q4): deletes the issue's linked treatments first through `treatments.remove(ctx, id)` (each: junction rows, tombstone, audit), then comments, issue, tombstone, audit (`oldValues` + `_deleted_treatments: [ids]`). One transaction. The 409 is gone.
- `GET /api/health-issues/:id` adds `treatment_count`; the client uses it for the confirm text (offline: count from the cached treatments).

### Treatment edit

- `treatments.ts`: `editSchema` = `createSchema` minus `id`, `animal_id`, `batch_id`, all optional (`medications` min 1 when sent). `update(ctx, id, patch, { baseUpdatedAt })`:
  - permission `can_log_treatments` + `assertOwnerOrAdmin(ctx, existing, 'administered_by')` **(decided, Q1)**; `animal_id`/`batch_id` in patch → 400 `ANIMAL_LOCKED`.
  - `health_issue_id` (or null) must be an issue of the same animal and farm.
  - if `medications` or `treatment_date` changed: load medicines **by id** (inactive allowed if already on this treatment, new ones must be active), recompute `withdrawal_end_milk/meat` through one shared helper `treatmentEnds(ctx, { treatmentDate, medIds, medMap, animal, oldMilk, cache })` pulled out of `recalcWithdrawals` (Phase 27 rule: given with a milk withdrawal → keeps one; decided 2026-12-23), used by edit and the medicine-change recalc; replace the `treatment_medications` rows; first medicine → `medication_id`/`dosage`.
  - a batch member edited alone keeps its `batch_id`; `cost` edits that row only.
  - audit `update` (old/new changed fields, `medications` included when changed).
  - **auto-discard (decided Q5):** after the ends are written, when the milk end is set, call the existing `discardForWithdrawal(ctx, { animalId, fromDate: <date of treatment_date>, milkEnd: withdrawal_end_milk, source: 'treatment:<id>' })` (Phase 27). Whole window from the treatment date (edge days counted whole, the safe side); never un-discards.
  - returns `{ row, discardedMilk: [{ id, recording_date, session, litres }] }`.
- **Whole group (decided Q3):** `updateBatch(ctx, batchId, patch)`: same `editSchema` but `health_issue_id` not allowed and `cost` replaced by `total_cost` (re-split with `splitCost`, remainder on the first row by `created_at, id`). Same permission rule against each row's `administered_by` (admin always). Runs `update()` per row in the transaction (all or nothing), one extra audit entry on the batch. Returns `{ batch_id, count, treatments[], discardedMilk[] }`.
- Routes: `PATCH /api/treatments/:id` and `PATCH /api/treatments/batch/:batchId` (`can_log_treatments`; register the batch route first). Response row(s) with `medications`, like `GET /:id`, plus `discarded_milk`. Sync push: per-row `update` only (an offline group edit is queued as one update per row with the same patch and its split cost); push ignores `discardedMilk`.
- `server/tests/architecture.test.ts` stays green.

### Client

- Stores: `healthIssuesStore.update(id, patch)` and `treatmentsStore.update(id, patch)` via `writeThrough({ action: 'update', baseUpdatedAt })`. Offline treatment update recomputes the local withdrawal ends with the same code as `buildLocalTreatment` (extract a shared helper, don't copy), with the same keep-milk rule as the server (`skipMilk = !old withdrawal_end_milk && phase skip`).
- Offline group edit: one queued update per row with its split cost; rows sorted by `created_at, id` before `splitCost` so the remainder lands on the same row as on the server.
- `LogTreatmentView` first moves the shared form parts (medicines + doses, date/time, cost, vet, notes) into a molecule (`components/molecules/TreatmentFormFields.vue`), then gains the edit and group-edit modes (decided 2026-12-23).
- Routes: `/issues/:id/edit` → `LogIssueView`, `/treatments/:id/edit` → `LogTreatmentView`, both `meta.form: true`, same permission meta as the log routes.
- `LogIssueView` / `LogTreatmentView` edit mode: `editMode = !!route.params.id`; load the record (store, offline too), animal shown read-only, title "Wysig …", Save sends **only changed fields**, then `router.replace` to the detail. `LogTreatmentView` hides the "treat a group" toggle in edit mode.
- Edit button (`.action-btn`) on both detail views, shown to admin or the record's owner (`reported_by` / `administered_by` = `authStore.user.id`). On a batch treatment: two buttons, "this animal" (`/treatments/:id/edit`) and "whole group" (`/treatments/:id/edit?group=1`; shown to admin, or when every row of the batch is the user's own).
- `LogTreatmentView` group edit mode: animal list read-only (count shown), fields as single edit but **total cost**; save → `treatmentsStore.updateBatch(batchId, patch)` (REST; offline → per-row queued updates with the split cost, local ends recomputed per animal).
- `IssueDetailView`: "Behandelings" section listing linked treatments (`treatmentsStore.fetchByCow(animal_id)` filtered by `health_issue_id`, works offline): date + time, medicines + dose, given by, milk withdrawal end or "Klaar", each a link to `/treatments/:id`; empty text when none. Delete confirm message includes the treatment count when > 0 (`t('healthIssues.deleteWithTreatments', { n })`). Store `remove()` also drops the linked treatments from the local cache (offline, the queued issue delete makes the server delete them). A linked treatment that is still only in the queue (created offline) is removed from the queue too, with `queueDeletes` (`offlineWrite.ts` exports it: a create + delete drops both); otherwise its create would fail on the server with "Health issue not found". Delete errors show inline under the action row, never the page-level `error`.
- `TreatmentDetailView`: after an edit whose response has `discarded_milk.length`, a notice "N milk records marked discarded" with a link to `/milk/history?animal_id=…`.
- i18n (en + af): `healthIssues.edit`, `healthIssues.editTitle`, `healthIssues.linkedTreatments`, `healthIssues.noLinkedTreatments`, `healthIssues.deleteWithTreatments`, `healthIssues.withdrawalDone`, `treatments.edit`, `treatments.editThis`, `treatments.editGroup`, `treatments.editTitle`, `treatments.editGroupTitle`, `treatments.milkDiscarded`, `errors.animalLocked`.

## Agent Protocol (read first)

1. **Claim** a slice: set its status on the board to `IN PROGRESS (<agent/session>)` before touching code.
2. Read Contract and Facts. Don't re-explore beyond the slice's files.
3. **Work only in the slice's Owns list.** Need another file? Stop, note it in the Progress Log.
4. **Tick each step** (`- [x]`) as it's done.
5. **Run the slice's Verify commands.** All must pass.
6. **Commit only owned paths:** `git add <paths>` (never `-A` / `.`). Use the slice's commit message. Hooks don't run in the worktree: run lint + typecheck by hand.
7. **Mark DONE:** `DONE (<short sha>)` + one Progress Log line.

**Never touch:** files of Phase 24 (`plans/herd-search-dead-duplicate-tags.md`) while uncommitted, `server/migrations/**` (no migration needed), the Dexie schema, `client/src/services/offlineWrite.ts`, `server/services/syncService.ts`, `dev.sqlite3`.

**Phase 27 (deployed):** reuse `medicinesOf()`, `discardForWithdrawal()`; pull the shared `treatmentEnds()` helper out of `recalcWithdrawals()` (behaviour unchanged, its tests stay green).

**Clash with Phase 29 (`plans/usable-milk.md`):** its slice A1 adds `milk_records.milk_use` to `server/services/writes/milkRecords.ts`. Don't run B1 and 29-A1 at the same time. Once 29-A1 is in, `discardForWithdrawal()` must also set `milk_use = 'withdrawal'` and convert `calf` rows.

## Progress Board

| Slice | What                                                  | Depends on                    | Can run alongside | Status |
| ----- | ----------------------------------------------------- | ----------------------------- | ----------------- | ------ |
| A1    | Server: issue edit; delete takes its treatments       | —                             | B1                | DONE (3ddc6634) |
| B1    | Server: treatment edit + withdrawal recalc            | — (not with 27-A1)            | A1                | DONE (5c21d6df) |
| A2    | Client: issue edit, linked treatments, delete message | A1                            | B1                | DONE (7d88720f) |
| B2    | Client: treatment edit + milk notice                  | B1, A2 (shared router + i18n) | —                 | DONE (45c87536) |
| E     | Docker harness `--slice 28` (`e2e/slice28.js`)        | A1, B1, A2, B2                | —                 | DONE (98d65dfa) |
| C     | Docs + full gate                                      | all                           | —                 | DONE   |
| D     | `/code-review` (separate session) + ship              | C                             | —                 | DONE (deployed 3ef92eb4) |

## Slices

### A1: Server: health issue edit

**Owns:** `server/services/writes/healthIssues.ts`, `server/routes/healthIssues.ts`, `server/tests/healthIssues.test.ts`

- [x] `editSchema`; `update()` handles edit fields + status (rules in Contract)
- [x] `PATCH /api/health-issues/:id`
- [x] `remove()` deletes linked treatments via `treatments.remove()`; `treatment_count` on `GET /:id`
- [x] Tests: owner edits; other worker 403; admin edits any; `animal_id` → 400; empty `issue_types` → 400; teats/issue types round-trip as arrays; stale `baseUpdatedAt` via sync push → conflict; status-only patch still allowed for non-owner; audit row; delete with 2 treatments → issue + both treatments + junction rows gone, 3 tombstones, pull on another phone drops them; delete via sync push does the same
- **Verify:** `npm test -- --testPathPatterns="healthIssues|treatments|architecture|sync"` · `npm run lint`
- **Commit:** `feat(28-A1): health issues can be edited; deleting one removes its treatments`
- Note: A1 calls `treatments.remove()` (read-only use of B1's file); no edit to `treatments.ts`.

### B1: Server: treatment edit

**Owns:** `server/services/writes/treatments.ts`, `server/routes/treatments.ts`, `server/tests/treatments.test.ts`, `server/tests/treatments-batch.test.ts`

- [x] `editSchema`; `update()` (rules in Contract), medicines replaced, withdrawal recomputed
- [x] `treatmentEnds()` shared helper (out of `recalcWithdrawals`); `update()` calls the existing `discardForWithdrawal()`
- [x] `updateBatch()` + `PATCH /api/treatments/batch/:batchId`; `PATCH /api/treatments/:id`
- [x] Tests: change medicine → new ends + junction rows; change date/time → ends move; male animal → no milk end, no discard; inactive medicine already on it stays allowed, new inactive → 404; issue of another animal → 400/404; one batch member edit leaves the others; `animal_id`/`batch_id` → 400; non-owner worker 403; milk from treatment date to new end gets discarded with reason + audit, already-discarded untouched, shorter withdrawal un-discards nothing; group edit: all rows changed, cost re-split, one bad row → nothing changed, worker with others' rows 403; sync push update applies; stale base → conflict
- **Verify:** `npm test -- --testPathPatterns="treatments|milkRecords|architecture|sync"` · `npm run lint`
- **Commit:** `feat(28-B1): treatments can be edited, alone or as a group; withdrawal milk discarded`

### A2: Client: issue edit and delete message

**Owns:** `client/src/stores/healthIssues.ts`, `client/src/views/LogIssueView.vue`, `client/src/views/IssueDetailView.vue`, `client/src/router/index.ts`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/LogIssueView.test.ts`, `client/src/tests/IssueDetailView.test.ts`, `client/src/tests/healthIssues.store.test.ts`

- [x] Store `update()` (writeThrough, offline queue)
- [x] Route `/issues/:id/edit`; `LogIssueView` edit mode
- [x] Edit button; "Behandelings" section; delete confirm names the treatment count; delete drops linked treatments locally (and from the queue); inline delete error
- [x] i18n keys (en + af)
- [x] Tests: edit prefill + only changed fields sent; offline edit queued; linked list (withdrawal end / Klaar); confirm text with count; delete removes local treatments + queued creates; delete error inline, issue stays; edit button hidden for a non-owner worker
- **Verify:** `cd client && npx vitest run src/tests/LogIssueView.test.ts src/tests/IssueDetailView.test.ts src/tests/healthIssues.store.test.ts` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(28-A2): edit a health issue; linked treatments shown, delete block explained`

### B2: Client: treatment edit

**Owns:** `client/src/stores/treatments.ts`, `client/src/views/LogTreatmentView.vue`, `client/src/components/molecules/TreatmentFormFields.vue` (new), `client/src/views/TreatmentDetailView.vue`, `client/src/router/index.ts`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/LogTreatmentView.test.ts`, `client/src/tests/TreatmentDetailView.test.ts`, `client/src/tests/treatments.store.test.ts`

- [x] `TreatmentFormFields.vue` molecule out of `LogTreatmentView` (no behaviour change; existing tests green)
- [x] Store `update()` + `updateBatch()`; shared local withdrawal helper (used by `buildLocalTreatment` too, keep-milk rule); group rows sorted `created_at, id` before `splitCost`
- [x] Route `/treatments/:id/edit` (+ `?group=1`); `LogTreatmentView` edit + group edit modes (group toggle hidden)
- [x] Edit buttons (this animal / whole group); "milk discarded" notice
- [x] i18n keys (en + af)
- [x] Tests: prefill incl. several medicines; only changed fields sent; offline edit recomputes local ends; group edit online (one call) and offline (one queued update per row, split cost); withdrawal list follows; notice shown; edit hidden for non-owner worker
- **Verify:** `cd client && npx vitest run src/tests/LogTreatmentView.test.ts src/tests/TreatmentDetailView.test.ts src/tests/treatments.store.test.ts src/tests/treatmentsBatchOffline.test.ts` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(28-B2): edit a treatment; milk recorded in the longer withdrawal is shown`

### E: Docker harness

**Owns:** `e2e/slice28.js` (new), one line in `e2e/slices.js`, the slice list in `scripts/prod-e2e.js`

- [x] On the prod build against MariaDB: edit a treatment's medicine on a device → new ends + milk discarded in MariaDB; delete an issue with a treatment → both gone, tombstones; group edit without signal → per-row updates sync, costs add up; an unsent edit after a medicine change → conflict shown, not lost. Leaves the seed as found (slice keys run "25", "27", "28" before "26.x").
- **Verify:** `npm run test:prod-e2e -- --dist client/dist --slice 28`

### C: Docs + gate

**Owns:** `docs/reference/api.md`, `docs/reference/offline-sync.md`, `PLAN.md`, this file

- [x] api.md: `PATCH /api/health-issues/:id`, `PATCH /api/treatments/:id`, `PATCH /api/treatments/batch/:batchId`, issue delete takes treatments, `treatment_count`; offline-sync.md: offline edits, group edit split
- [x] Full gate: lint, typecheck ×2, `npm test`, `test:mysql`, format:check, knip vs main, client tests, build, prod-e2e (full + `--update-from origin/main`), weak-signal
- **Commit:** `docs(28): edit issues and treatments`

### D: Review + ship

- [ ] One separate reviewer agent; fix findings
- [ ] Rebuild `client/dist`, push, check deploy

## Questions

1. **Who may edit?** DECIDED 2026-12-17: admin, or the person who logged it.
2. **Can the animal be changed?** DECIDED 2026-12-17: no, the animal stays locked (delete and log again).
3. **Treat-a-group treatments:** DECIDED 2026-12-17: edit one animal **or** the whole group (date/time, medicines, cost, vet, notes).
4. **Delete an issue with treatments:** DECIDED 2026-12-17: deleting the issue deletes its treatments too (confirm names the count).
5. **Milk in a longer withdrawal:** DECIDED 2026-12-17: marked discarded automatically ("withdrawal milk is never accepted"). Phase 27 built `discardForWithdrawal()` with the same rule.
6. **Withdrawal rule on edit:** DECIDED 2026-12-23: Phase 27's rule (given with a milk withdrawal → keeps one, whatever the phase now), one shared helper server + client.
7. **Docker harness `--slice 28`:** DECIDED 2026-12-23: yes.
8. **Split `LogTreatmentView`:** DECIDED 2026-12-23: shared form parts into a molecule first.

## Progress Log

- 2026-12-17: plan written after the user found issues and treatments can't be edited and the delete block hides the issue (see Why).
- 2026-12-17: user decided Q3 (group edit), Q4 (delete takes treatments), Q5 (auto-discard); linked-treatments list on the issue confirmed.
- 2026-12-17: user decided Q1 (admin or the person who logged it) and Q2 (animal locked). All questions closed.
- 2026-12-18: user decided to finish the whole of Phase 26 before starting this phase.
- 2026-12-23: audit vs origin/main 4dc6037f (Phases 26 + 27 in). Changes: reuse 27's `discardForWithdrawal()`/`medicinesOf()`, one `treatmentEnds()` helper with 27's keep-milk rule (server + client), dropped `HAS_TREATMENTS` (contradicted the contract), offline group edit sorts rows like the server before splitting cost, `TreatmentFormFields` molecule first, slice E (harness), docs in `docs/reference/`, facts and line refs refreshed. User said yes to all three picks.
- 2026-12-23: A1 done (3ddc6634): `PATCH /api/health-issues/:id`, delete takes treatments, `treatment_count`; tests in `server/tests/healthIssueEdit.test.ts` (new file, not the old one).
- 2026-12-23: B1 done: `edit()` (REST, returns discarded milk) + `update()` (sync, row only) + `updateBatch()`; milk is discarded only when the milk window moved (a dose-only change leaves milk alone); tests in `server/tests/treatmentEdit.test.ts`.
- 2026-12-23: A2 done: `healthIssuesStore.update()`, `/issues/:id/edit`, linked treatments card (only with `can_log_treatments`), delete text with count (device count or server `treatment_count`, the larger), inline delete error; `treatmentsStore.dropForIssue()` drops linked treatments and takes queued ones out of the queue.
- 2026-12-23: B2 done: `TreatmentFormFields` molecule (5604ba61), store `update()`/`updateBatch()`/`rowsOfBatch()` with one `localWithdrawalEnds()` (keep-milk rule), edit + group-edit modes (form-to-patch in `utils/treatmentEdit.ts` to keep the view under 500 lines), edit buttons, notice via `?discarded=N` on the detail. Outside the Owns list: `MilkHistoryView.vue` reads `?animal_id=` so the notice's link opens that animal's milk (2 test mocks got `useRoute`).
- 2026-12-23: E done: `e2e/slice28.js` 22/22 on the prod build (edit → milk discarded, issue delete takes its treatment, group edit offline, unsent edit → conflict kept). Gotcha: the harness's `db.rows` reads DATETIME in the machine's local zone (8 h off here), so take dates from the app's answers, not from `db.rows`, when a calendar day matters.
- 2026-12-23: reviewer agent: no critical; fixed teats wiped on edit load, `treatment_count` only with `can_log_treatments`, issue link needs `can_log_issues`, empty group guard (f45114f8). Kept as designed: UTC-day start of the discard window (safe side), local cent order for offline-made rows, no offline milk discard on the device.
- 2026-12-23: full gate green: lint, typecheck x2, jest 1322, MariaDB 57/57, client 1877, format, knip = main, build, prod-e2e 373/373, update-from-main 40/40, weak-signal 68/68. Deploy pending (ask about milking first).
- 2026-12-23: deployed at ~10:50 SA (outside milking): main 4dc6037f..3ef92eb4, CI run 51290670946 green; live index-aRz8zdsd.js matches the build, /api/sync/health ok, server dist has the new write code. No migration, no data fix.
