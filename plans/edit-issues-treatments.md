# Phase 28: Edit Health Issues and Treatments, Clear Delete Block

> Status: PLANNED (2026-12-17). Not audited yet. All 5 questions decided by the user 2026-12-17. Ready for the plan check (audit), then build.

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

## Facts checked against the code (2026-12-17)

**Health issues**
- Write service `server/services/writes/healthIssues.ts`: `createSchema` (animal_id, issue_types[], severity, affected_teats[], description, observed_at, status), `statusSchema`; `update()` validates `statusSchema` only, audits `status_change`. `remove()` (admin) throws `DomainError(409, 'Cannot delete: issue has linked treatments')` at :117, no code. JSON columns `issue_types`, `affected_teats` (`decodeJson`/`encodeJson`). Owner column `reported_by`.
- Routes `server/routes/healthIssues.ts` (167 lines): `PATCH /:id/status` (`can_log_issues`), `DELETE /:id` (`requireAdmin`). No general PATCH.
- Store `client/src/stores/healthIssues.ts`: `updateStatus()` uses `writeThrough({ action: 'update', baseUpdatedAt })` (:74). Copy that for a general `update()`.
- Views: `LogIssueView.vue` (321 lines, create only, prefill from `route.query.animal_id`); `IssueDetailView.vue`: `handleDelete()` catch sets page `error` (:297-299); "Teken Behandeling aan" links to `/log/treatment?animal_id=&health_issue_id=` (:151). No linked-treatment list.
- Router: `/log/issue`, `/issues/:id` (`client/src/router/index.ts` ~:153, :184).

**Treatments**
- Write service `server/services/writes/treatments.ts`: `update()` throws `'Treatments cannot be edited'` (:377). `createSchema` (:22), `loadMedications()` (:143, active only, 404 on inactive), `withdrawalEnds(date, meds, medMap, skipMilk)` (:158), `skipsMilkWithdrawal(ctx, animal)` (:77), `buildRows()` (:199: row keeps first medicine in `medication_id`/`dosage`, all medicines in `treatment_medications`). Owner column `administered_by`. `remove()` admin only.
- Routes `server/routes/treatments.ts` (298 lines): no PUT/PATCH. `GET /:id` adds `batch_size`.
- Store `client/src/stores/treatments.ts`: `buildLocalTreatment(payload)` (:140) computes withdrawal ends offline; `create`/`createBatch`/`remove`/`removeBatch`. No update.
- Views: `LogTreatmentView.vue` (657 lines, single + "treat a group" toggle, `health_issue_id` select :181); `TreatmentDetailView.vue` (417 lines, admin delete + delete batch).
- Milk discard is decided **at capture** (`flagWithdrawal()` in `server/services/writes/milkRecords.ts`); records already saved are never re-flagged.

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
  - if `medications` or `treatment_date` changed: load medicines **by id** (inactive allowed if already on this treatment, new ones must be active), recompute `withdrawal_end_milk/meat` with `withdrawalEnds()` + `skipsMilkWithdrawal()`; replace the `treatment_medications` rows; first medicine → `medication_id`/`dosage`.
  - a batch member edited alone keeps its `batch_id`; `cost` edits that row only.
  - audit `update` (old/new changed fields, `medications` included when changed).
  - **auto-discard (decided Q5):** after the ends are written, call new `discardForWithdrawal(ctx, animalId, fromDate, milkEnd)` in `server/services/writes/milkRecords.ts` (the only writer of `milk_records`; architecture test): every milk record of the animal with `recording_date` from the date of `treatment_date` to the date of `withdrawal_end_milk` (inclusive: edge days counted whole, the safe side) and `milk_discarded = false` → `milk_discarded = true`, `discard_reason = 'Medication withdrawal until <end date>'`, `updated_at = now` (so phones pull it), one audit `update` per record with `_treatment_edit: <treatment id>`. No owner check (system action). Never sets `milk_discarded = false`. Returns the changed rows.
  - returns `{ row, discardedMilk: [{ id, recording_date, session, litres }] }`.
- **Whole group (decided Q3):** `updateBatch(ctx, batchId, patch)`: same `editSchema` but `health_issue_id` not allowed and `cost` replaced by `total_cost` (re-split with `splitCost`, remainder on the first row by `created_at, id`). Same permission rule against each row's `administered_by` (admin always). Runs `update()` per row in the transaction (all or nothing), one extra audit entry on the batch. Returns `{ batch_id, count, treatments[], discardedMilk[] }`.
- Routes: `PATCH /api/treatments/:id` and `PATCH /api/treatments/batch/:batchId` (`can_log_treatments`; register the batch route first). Response row(s) with `medications`, like `GET /:id`, plus `discarded_milk`. Sync push: per-row `update` only (an offline group edit is queued as one update per row with the same patch and its split cost); push ignores `discardedMilk`.
- `server/tests/architecture.test.ts` stays green.

### Client
- Stores: `healthIssuesStore.update(id, patch)` and `treatmentsStore.update(id, patch)` via `writeThrough({ action: 'update', baseUpdatedAt })`. Offline treatment update recomputes the local withdrawal ends with the same code as `buildLocalTreatment` (extract a shared helper, don't copy).
- Routes: `/issues/:id/edit` → `LogIssueView`, `/treatments/:id/edit` → `LogTreatmentView`, both `meta.form: true`, same permission meta as the log routes.
- `LogIssueView` / `LogTreatmentView` edit mode: `editMode = !!route.params.id`; load the record (store, offline too), animal shown read-only, title "Wysig …", Save sends **only changed fields**, then `router.replace` to the detail. `LogTreatmentView` hides the "treat a group" toggle in edit mode.
- Edit button (`.action-btn`) on both detail views, shown to admin or the record's owner (`reported_by` / `administered_by` = `authStore.user.id`). On a batch treatment: two buttons, "this animal" (`/treatments/:id/edit`) and "whole group" (`/treatments/:id/edit?group=1`; shown to admin, or when every row of the batch is the user's own).
- `LogTreatmentView` group edit mode: animal list read-only (count shown), fields as single edit but **total cost**; save → `treatmentsStore.updateBatch(batchId, patch)` (REST; offline → per-row queued updates with the split cost, local ends recomputed per animal).
- `IssueDetailView`: "Behandelings" section listing linked treatments (`treatmentsStore.fetchByCow(animal_id)` filtered by `health_issue_id`, works offline): date + time, medicines + dose, given by, milk withdrawal end or "Klaar", each a link to `/treatments/:id`; empty text when none. Delete confirm message includes the treatment count when > 0 (`t('healthIssues.deleteWithTreatments', { n })`). Store `remove()` also drops the linked treatments from the local cache (offline, the queued issue delete makes the server delete them). A linked treatment that is still only in the queue (created offline) is removed from the queue too, with `queueDeletes` (`offlineWrite.ts` exports it: a create + delete drops both); otherwise its create would fail on the server with "Health issue not found". Delete errors show inline under the action row, never the page-level `error`.
- `TreatmentDetailView`: after an edit whose response has `discarded_milk.length`, a notice "N milk records marked discarded" with a link to `/milk/history?animal_id=…`.
- i18n (en + af): `healthIssues.edit`, `healthIssues.editTitle`, `healthIssues.linkedTreatments`, `healthIssues.noLinkedTreatments`, `healthIssues.deleteWithTreatments`, `healthIssues.withdrawalDone`, `treatments.edit`, `treatments.editThis`, `treatments.editGroup`, `treatments.editTitle`, `treatments.editGroupTitle`, `treatments.milkDiscarded`, `errors.animalLocked`.

## Agent Protocol (read first)

> **Don't start yet (user, 2026-12-18):** all of Phase 26 (`plans/weak-signal-local-first.md`) must be finished and on `main` first. 26.3 changes `stores/healthIssues.ts` and `stores/treatments.ts`, and 26.1 changed `offlineWrite.ts`. Then branch from `main` and re-check the Facts section.

1. **Claim** a slice: set its status on the board to `IN PROGRESS (<agent/session>)` before touching code.
2. Read Contract and Facts. Don't re-explore beyond the slice's files.
3. **Work only in the slice's Owns list.** Need another file? Stop, note it in the Progress Log.
4. **Tick each step** (`- [x]`) as it's done.
5. **Run the slice's Verify commands.** All must pass.
6. **Commit only owned paths:** `git add <paths>` (never `-A` / `.`). Use the slice's commit message. Don't skip hooks.
7. **Mark DONE:** `DONE (<short sha>)` + one Progress Log line.

**Never touch:** files of Phase 24 (`plans/herd-search-dead-duplicate-tags.md`) while uncommitted, `server/migrations/**` (no migration needed), the Dexie schema, `client/src/services/offlineWrite.ts`, `server/services/syncService.ts`, `dev.sqlite3`.

**Clash with Phase 27 (settings follow-through):** its slice A1 adds `recalcWithdrawals` to `server/services/writes/treatments.ts`, the file B1 changes. Don't run B1 and 27-A1 at the same time. Whichever goes second reuses the other's withdrawal helper (one function computes a treatment's ends from its medicines, used by create, edit and the medicine-change recalc).

**Clash with Phase 29 (`plans/usable-milk.md`):** its slice A1 adds `milk_records.milk_use` to `server/services/writes/milkRecords.ts`. Don't run B1 and 29-A1 at the same time. Once 29-A1 is in, `discardForWithdrawal()` must also set `milk_use = 'withdrawal'` and convert `calf` rows.

## Progress Board

| Slice | What | Depends on | Can run alongside | Status |
|---|---|---|---|---|
| A1 | Server: issue edit + `HAS_TREATMENTS` | — | B1 | TODO |
| B1 | Server: treatment edit + withdrawal recalc | — (not with 27-A1) | A1 | TODO |
| A2 | Client: issue edit, linked treatments, delete message | A1 | B1 | TODO |
| B2 | Client: treatment edit + milk notice | B1, A2 (shared router + i18n) | — | TODO |
| C | Docs + full gate + manual check | all | — | TODO |
| D | `/code-review` (separate session) + ship | C | — | TODO |

## Slices

### A1: Server: health issue edit
**Owns:** `server/services/writes/healthIssues.ts`, `server/routes/healthIssues.ts`, `server/tests/healthIssues.test.ts`
- [ ] `editSchema`; `update()` handles edit fields + status (rules in Contract)
- [ ] `PATCH /api/health-issues/:id`
- [ ] `remove()` deletes linked treatments via `treatments.remove()`; `treatment_count` on `GET /:id`
- [ ] Tests: owner edits; other worker 403; admin edits any; `animal_id` → 400; empty `issue_types` → 400; teats/issue types round-trip as arrays; stale `baseUpdatedAt` via sync push → conflict; status-only patch still allowed for non-owner; audit row; delete with 2 treatments → issue + both treatments + junction rows gone, 3 tombstones, pull on another phone drops them; delete via sync push does the same
- **Verify:** `npm test -- --testPathPatterns="healthIssues|treatments|architecture|sync"` · `npm run lint`
- **Commit:** `feat(28-A1): health issues can be edited; deleting one removes its treatments`
- Note: A1 calls `treatments.remove()` (read-only use of B1's file); no edit to `treatments.ts`.

### B1: Server: treatment edit
**Owns:** `server/services/writes/treatments.ts`, `server/services/writes/milkRecords.ts` (new `discardForWithdrawal` only), `server/routes/treatments.ts`, `server/tests/treatments.test.ts`, `server/tests/treatments-batch.test.ts`
- [ ] `editSchema`; `update()` (rules in Contract), medicines replaced, withdrawal recomputed
- [ ] `discardForWithdrawal()` in milkRecords service; called by `update()`
- [ ] `updateBatch()` + `PATCH /api/treatments/batch/:batchId`; `PATCH /api/treatments/:id`
- [ ] Tests: change medicine → new ends + junction rows; change date/time → ends move; male animal → no milk end, no discard; inactive medicine already on it stays allowed, new inactive → 404; issue of another animal → 400/404; one batch member edit leaves the others; `animal_id`/`batch_id` → 400; non-owner worker 403; milk from treatment date to new end gets discarded with reason + audit, already-discarded untouched, shorter withdrawal un-discards nothing; group edit: all rows changed, cost re-split, one bad row → nothing changed, worker with others' rows 403; sync push update applies; stale base → conflict
- **Verify:** `npm test -- --testPathPatterns="treatments|milkRecords|architecture|sync"` · `npm run lint`
- **Commit:** `feat(28-B1): treatments can be edited, alone or as a group; withdrawal milk discarded`

### A2: Client: issue edit and delete message
**Owns:** `client/src/stores/healthIssues.ts`, `client/src/views/LogIssueView.vue`, `client/src/views/IssueDetailView.vue`, `client/src/router/index.ts`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/LogIssueView.test.ts`, `client/src/tests/IssueDetailView.test.ts`, `client/src/tests/healthIssues.store.test.ts`
- [ ] Store `update()` (writeThrough, offline queue)
- [ ] Route `/issues/:id/edit`; `LogIssueView` edit mode
- [ ] Edit button; "Behandelings" section; delete confirm names the treatment count; delete drops linked treatments locally (and from the queue); inline delete error
- [ ] i18n keys (en + af)
- [ ] Tests: edit prefill + only changed fields sent; offline edit queued; linked list (withdrawal end / Klaar); confirm text with count; delete removes local treatments + queued creates; delete error inline, issue stays; edit button hidden for a non-owner worker
- **Verify:** `cd client && npx vitest run src/tests/LogIssueView.test.ts src/tests/IssueDetailView.test.ts src/tests/healthIssues.store.test.ts` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(28-A2): edit a health issue; linked treatments shown, delete block explained`

### B2: Client: treatment edit
**Owns:** `client/src/stores/treatments.ts`, `client/src/views/LogTreatmentView.vue`, `client/src/views/TreatmentDetailView.vue`, `client/src/router/index.ts`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/src/tests/LogTreatmentView.test.ts`, `client/src/tests/TreatmentDetailView.test.ts`, `client/src/tests/treatments.store.test.ts`
- [ ] Store `update()` + `updateBatch()`; shared local withdrawal helper (used by `buildLocalTreatment` too)
- [ ] Route `/treatments/:id/edit` (+ `?group=1`); `LogTreatmentView` edit + group edit modes (group toggle hidden)
- [ ] Edit buttons (this animal / whole group); "milk discarded" notice
- [ ] i18n keys (en + af)
- [ ] Tests: prefill incl. several medicines; only changed fields sent; offline edit recomputes local ends; group edit online (one call) and offline (one queued update per row, split cost); withdrawal list follows; notice shown; edit hidden for non-owner worker
- **Verify:** `cd client && npx vitest run src/tests/LogTreatmentView.test.ts src/tests/TreatmentDetailView.test.ts src/tests/treatments.store.test.ts src/tests/treatmentsBatchOffline.test.ts` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(28-B2): edit a treatment; milk recorded in the longer withdrawal is shown`

### C: Docs + gate
**Owns:** `CLAUDE.md`, `PLAN.md`, this file
- [ ] CLAUDE.md API section: `PATCH /api/health-issues/:id`, `PATCH /api/treatments/:id`, `HAS_TREATMENTS`
- [ ] Full gate: `npm test`, `cd client && npm run test:run`, `npm run lint`, `npm --prefix client run typecheck`, `npm run knip`, `npm run test:mysql`
- [ ] Manual (dev, Afrikaans): edit the Metritis issue; try delete with a treatment → message, issue stays; edit the treatment's medicine → withdrawal list changes; same offline, then sync
- **Commit:** `docs(28): edit issues and treatments`

### D: Review + ship
- [ ] `/code-review` in a separate session; fix findings
- [ ] Rebuild `client/dist`, push, check deploy

## Questions

1. **Who may edit?** DECIDED 2026-12-17: admin, or the person who logged it.
2. **Can the animal be changed?** DECIDED 2026-12-17: no, the animal stays locked (delete and log again).
3. **Treat-a-group treatments:** DECIDED 2026-12-17: edit one animal **or** the whole group (date/time, medicines, cost, vet, notes).
4. **Delete an issue with treatments:** DECIDED 2026-12-17: deleting the issue deletes its treatments too (confirm names the count).
5. **Milk in a longer withdrawal:** DECIDED 2026-12-17: marked discarded automatically ("withdrawal milk is never accepted"). **Phase 27 A** (medicine withdrawal change) planned "list only": align it to auto-discard with the same `discardForWithdrawal()` when it is built.

## Progress Log

- 2026-12-17: plan written after the user found issues and treatments can't be edited and the delete block hides the issue (see Why).
- 2026-12-17: user decided Q3 (group edit), Q4 (delete takes treatments), Q5 (auto-discard); linked-treatments list on the issue confirmed.
- 2026-12-17: user decided Q1 (admin or the person who logged it) and Q2 (animal locked). All questions closed.
- 2026-12-18: user decided to finish the whole of Phase 26 before starting this phase.
