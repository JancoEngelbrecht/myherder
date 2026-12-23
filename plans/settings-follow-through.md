# Phase 27: Settings Follow Through: Medicine Withdrawal Times and Worker Permissions

> Status: DEPLOYED (2026-12-22, main 4dc6037f). Audited 2026-12-22 against origin/main cd478d3d; plan updated with the audit outcome (see Progress Log). Phase 25 covers the breeding settings; this phase covers the two other settings that don't reach existing records.

## Why

The user asked (2026-12-17) that changing a setting always carries through to the records it affects. A check of every setting in the app found:

| Setting                                                        | Today                                                                         | Phase         |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------- |
| Breed timing days (heat, preg check, gestation, dry-off)       | Stored on events at logging, never updated                                    | 25 (done)     |
| An animal's breed                                              | Same                                                                          | 25 (C3, done) |
| Breed ages (calf/heifer/bull months), voluntary waiting days   | Computed live ✅                                                              | —             |
| **Medicine withdrawal times**                                  | Stored on each treatment at logging, never updated                            | **27 A**      |
| **Worker permissions / role**                                  | Carried in the login token; only renewed on token refresh (PIN: up to 7 days) | **27 B**      |
| Feature flags, alert settings, farm name, medicine/issue names | Read live ✅                                                                  | —             |
| Breeding event date edit                                       | Dates recalculated ✅                                                         | —             |

**A. Medicine withdrawal.** `treatments.withdrawal_end_milk` / `withdrawal_end_meat` are calculated once, in `server/services/writes/treatments.ts` (`withdrawalEnds()`, from all of the treatment's medicines, skipping milk for males / non-milking phases via `skipsMilkWithdrawal()`). `server/services/writes/medications.ts` `update()` only updates the medicine row. So if a withdrawal time is made **longer**, cows already on that medicine come off withdrawal at the old, shorter time: milk recorded in between is not discarded (`applyWithdrawalFlag()` in `milkRecords.ts` checks `withdrawal_end_milk > at` at capture). This is a milk-safety issue.

**B. Permissions.** `server/middleware/auth.ts` puts the decoded JWT on `req.user`, and `authorize()` checks `req.user.permissions`. The middleware already reads the user row on every request (`token_version`, `is_active`) but not `permissions`/`role`. `PATCH /api/users/:id` updates the row and doesn't bump `token_version`. Tokens are renewed on app open only when < 1 h from expiry, or (remember-me) older than 24 h (`client/src/stores/auth.ts`). So a removed permission keeps working, and a granted one doesn't show, for up to 7 days (PIN login) unless the admin uses "revoke sessions".

## What changes for the farmer

- **Medicine:** when an admin changes a medicine's milk or meat withdrawal time, every animal **currently on withdrawal** from that medicine (or that would be under the new time) gets a new end date. Milk already recorded in the **added** withdrawal days is **marked discarded automatically** (withdrawal milk is never accepted, same rule as Phase 28). After saving, the admin sees a summary: the cows with their new end date, and the milk records that were discarded.
- **Permissions:** a change to a worker's permissions or role takes effect on their **next action** (online): the server checks the current permissions, and the worker's app renews its login quietly so the menus update. A newly granted permission also downloads the records it opens up. No forced logout.

## Facts checked against the code (2026-12-22, origin/main cd478d3d)

- Withdrawal calc: `treatments.ts` `loadMedications()` (active medicines only, 404 on inactive), `withdrawalEnds(treatmentDate, medications, medMap, skipMilk)`, `skipsMilkWithdrawal(ctx, animal, cache)` (male, or life phase in `NON_MILKING_PHASES` = heifer/calf/lamb; dry cows are _not_ skipped), `calcWithdrawalDates()` in `server/services/withdrawalService.ts`. Medicines of a treatment: `treatment_medications` junction (all), `treatments.medication_id` (first) as fallback for old rows. Live Angora 2026-12-22: 72 treatments, all have junction rows, 1 multi-medicine, 1 running withdrawal.
- `treatments.update()` throws (treatments are not editable; Phase 28 adds edit).
- Medicine write: `medications.ts` `update(ctx, id, patch, { baseUpdatedAt, action })` returns the updated row; route `PUT /api/medications/:id` (`can_manage_medications`) returns it as is. Sync push stores the write's returned row on the device as `serverData`.
- **Phase 25 pattern to copy:** `codedReference.ts` `afterUpdate` returns extras, merged into the answer **only when `ctx.source === 'rest'`**. Client `offlineCrud({ responseExtras })` keeps those fields off the device copy; `updateWithInfo()` returns `{ row, queued, extras }`; `BreedTypeManagement.vue` shows a toast from the extras or a "will update when this syncs" toast when queued.
- Milk withdrawal check at capture: `milkRecords.ts` `applyWithdrawalFlag()` (reason `Medication withdrawal until YYYY-MM-DD`); milk rows have `recording_date` + `session`.
- Auth: `server/middleware/auth.ts` (`req.user = decoded`; reads `token_version`, `is_active`). One user row per farm (switch-farm issues a token for the target farm's row), so the row of `decoded.id` is the right farm's. `authorize()` → `hasPermission(req.user, perm)` (`services/writes/policy.ts`, admin/super_admin bypass). `POST /api/auth/refresh` re-reads the user. Prod + dev are same-origin (Vite proxy): no CORS exposed-header change needed.
- Client: `api.ts` interceptor (401 → logout, 403 → toast); the auth store imports `api.ts`, so `api.ts` must load the store lazily. `refreshToken()` drops a stale answer when the session changed meanwhile. `requestFullPull()` (syncManager) makes the next pull a full one; incremental pulls never bring records older than `since`, so a newly granted read permission needs it.
- The UI language does not follow `user.language` (device setting), so language is left out of B.

## Contract (fixed: slices build against this)

### A. Medicine withdrawal follows the medicine

- **Shared helpers in `treatments.ts`** (Phase 28 reuses them for treatment edit): `medicinesOf(ctx, treatments)` → `Map<treatmentId, medication_id[]>` (junction, falling back to `medication_id`), and `withdrawalEnds()` as today.
- New `recalcWithdrawals(ctx, medicationId)` in `treatments.ts`, returning `{ treatments: n, animals: [{ id, tag_number, treatment_id, old_end_milk, new_end_milk, old_end_meat, new_end_meat }], discarded_milk: [{ id, animal_id, tag_number, recording_date, session, litres }] }`.
- **Which treatments:** farm's treatments using the medicine (junction or `medication_id`), animal not deleted, where the stored milk or meat end is in the future **or** the treatment is recent enough that the new time could reach the future (`treatment_date > now − new max withdrawal hours`). Recalculate with **all** the treatment's medicines at their current values (inactive ones included: read medicines by id, not through `loadMedications`) and the animal's current `skipsMilkWithdrawal` (shared cache). Write only rows whose ends changed, and only if the new or old end is in the future (finished history stays): new ends, `updated_at = now`, one audit `update` per treatment with `_medication_change: <medication_id>`.
- **Both directions** (longer and shorter) apply (decided 2026-12-17).
- **Milk in the added days (decided 2026-12-22: auto-discard, aligned with Phase 28):** for each treatment whose milk end moved **later**, call new `discardForWithdrawal(ctx, { animalId, fromDate, milkEnd, source })` in `server/services/writes/milkRecords.ts` (the only writer of `milk_records`): every milk record of the animal with `recording_date` from `fromDate` to the date of `milkEnd` (inclusive, whole edge days: the safe side) and `milk_discarded = false` → `milk_discarded = true`, `discard_reason = 'Medication withdrawal until <end date>'`, `updated_at = now`, one audit `update` per record with `_withdrawal_change: <source>`. `fromDate` = date of the old milk end (or of the treatment date when there was none). Never sets `milk_discarded = false`; a shorter withdrawal un-discards nothing. Returns the changed rows. No owner check (system action).
- Called from `medications.update()` in the same transaction when any of `withdrawal_milk_hours`, `withdrawal_milk_days`, `withdrawal_meat_hours`, `withdrawal_meat_days` changed. REST answer adds `withdrawal_recalc` (the object above) **only when `ctx.source === 'rest'`**; the sync push row stays a plain medicine.
- Architecture test stays green (treatments written only by the treatments service, milk only by the milk service).

### B. Permissions follow the user row

- `server/middleware/auth.ts`: select `role, permissions` with `token_version, is_active`. When neither the token nor the row is `super_admin`: set `req.user.role` and `req.user.permissions` (parsed JSON, `[]` on bad JSON) from the row. If role or the permission set differs from the token, set response header `X-Session-Refresh: 1`. Super-admin tokens (incl. farm-entered ones) unchanged.
- Client `api.ts` response interceptor (success and error): on `X-Session-Refresh: 1`, lazily import the auth store and call `refreshToken()` at most once per 60 s (module-level timestamp; failures ignored; never for the `/auth/refresh` answer itself).
- `refreshToken()`: when the new user may read something the old one couldn't (gained permission, or worker → admin), call `requestFullPull()` and start a sync, so the newly allowed records arrive. Lost permissions need nothing: `mayRead()` already hides them.
- No change to `token_version` bumping (revoke-sessions stays the "log them out now" tool).

## Agent Protocol (read first)

1. **Claim** a slice: set its status on the board to `IN PROGRESS (<agent/session>)` before touching code.
2. Read this file's Contract and Facts. Don't re-explore the code beyond the files in your slice.
3. **Work only in the slice's Owns list.** If you need to change a file it doesn't list, stop and note it in the Progress Log.
4. **Tick each step** (`- [x]`) as it's done.
5. **Run the slice's Verify commands.** All must pass (judge by exit code).
6. **Commit only your owned paths:** `git add <paths>` (never `git add -A` / `.`). Build happens in the worktree `C:/projects/myherder.worktrees/phase-27`, where git hooks don't run: run lint + typecheck by hand.
7. **Mark DONE:** status `DONE (<short sha>)`, one line in the Progress Log.

**Never touch:** `server/migrations/**` (no migration needed), the Dexie schema, `client/src/services/offlineWrite.ts`, `server/services/syncService.ts`, `dev.sqlite3`. **Leave for Phase 28:** `treatments.update()`, `server/routes/treatments.ts`, `client/src/stores/treatments.ts`, the treatment/issue edit screens.

## Progress Board

| Slice | What                                                                      | Depends on | Status                   |
| ----- | ------------------------------------------------------------------------- | ---------- | ------------------------ |
| A1    | Server: `recalcWithdrawals` + `discardForWithdrawal` + medicine hook      | —          | DONE (4adaea89)          |
| A2    | Admin UI: hint + summary after save                                       | A1         | DONE (417e73c0)          |
| B1    | Server: permissions from the user row + header                            | —          | DONE (2a86ffd8)          |
| B2    | Client: quiet token renewal on the header, full pull on gained permission | B1         | DONE (3a950035)          |
| E     | Docker harness `--slice 27` (`e2e/slice27.js`)                            | A1, B1     | DONE (df1089aa)          |
| F     | Flaky `MilkHistoryPhoneFirst.test.ts`: wait for state, not 40 ms          | —          | DONE (0cfaac32)          |
| C     | Docs + full gate                                                          | all        | DONE (3a851810)          |
| D     | Separate reviewer agent + fixes + ship                                    | C          | DONE (deployed 4dc6037f) |

## Progress Log

- 2026-12-17: plan written after a settings follow-through check (see Why).
- 2026-12-17: Phase 28 decision: milk in a withdrawal is discarded automatically, not just listed.
- 2026-12-22: audit vs origin/main cd478d3d. Changes: auto-discard (user confirmed) via new `discardForWithdrawal()` built here, Phase 28 reuses it and `medicinesOf()`; 27 goes before 28; REST-only extras + `responseExtras` copied from Phase 25; full pull on gained permission; lazy store import in `api.ts`; language dropped from B; docs in `docs/reference/`; slices E (harness) and F (flaky test) added. Phase 25 overlap: none in behaviour (049, dismiss, heat window, breed timings untouched).
- 2026-12-22: built in worktree `phase-27` (branch `phase-27-settings-follow-through`, base 717beb97). Deviations from the contract: the result shows as a summary card on the medicine page, not a dialog (ConfirmDialog takes only a message); the auth store's `refreshToken` had to be exposed. B1 ripple: tests that minted worker tokens with made-up permissions now need a matching row: `workerTokenWith()` is async and seeds one row per permission set (`workerIdFor()`), permissions/medications/animals/push tests adjusted.
- 2026-12-22: review (separate agent): no blockers. Fixed: a treatment given with a milk withdrawal keeps one whatever the animal's phase is now. Kept as designed: extending an already-finished withdrawal whose new end is in the future discards the milk from the old end on (listed in the summary); a device's unsent edit of a just-discarded milk record comes back as a conflict in the sync panel (record-level stale check, same as any concurrent edit).
- 2026-12-22: gate: lint, typecheck ×2, jest 1290, MariaDB 55/55, client 1847, knip same as main, build, prod-e2e `--slice 27` 16/16.
- 2026-12-22: on the final build: full prod-e2e 351/351 (first run 332/350: slice 27 left C050 on withdrawal and keys "25"/"27" run before "26.x"; fixed by cleaning up, a032f4e5), `--update-from origin/main` 40/40 (its Phase 25 dismiss check expected the pre-25 way; fixed), weak-signal 68/68. Push e2e not run (push alerts unchanged).
- 2026-12-22: pushed to main (fast-forward cd478d3d..4dc6037f) at ~19:00 SA, outside milking. Deploy run green; live index `index--HepEdJ2.js` matches the build, `/api/sync/health` ok, new auth middleware on the server. No migration.

---

## Slice A1: Server: medicine withdrawal follows the medicine

**Owns:** `server/services/writes/treatments.ts` (`medicinesOf`, `recalcWithdrawals`), `server/services/writes/milkRecords.ts` (`discardForWithdrawal` only), `server/services/writes/medications.ts` (hook), `server/tests/medications.test.ts`, `server/tests/treatmentsRecalc.test.ts` (new).

- [x] `medicinesOf` + `recalcWithdrawals` per Contract A; reuse `withdrawalEnds`, `calcWithdrawalDates`, `skipsMilkWithdrawal` (shared lookup cache).
- [x] `discardForWithdrawal` per Contract A.
- [x] Hook in `medications.update()` when a withdrawal field changed; REST-only `withdrawal_recalc`.
- [x] Tests: milk withdrawal 3 → 5 days moves a running treatment's `withdrawal_end_milk` 2 days later; a finished treatment unchanged; two medicines keep the later end; a male keeps `withdrawal_end_milk` null; shortening moves the end earlier and un-discards nothing; milk on the added days gets discarded with reason + audit, already-discarded untouched, milk outside the window untouched; meat-only change leaves milk ends; name-only edit runs nothing; inactive medicine on the treatment still counts; other farm untouched; changed treatments + milk come back on an incremental `/api/sync/pull`; a new milk record on an added day is discarded at capture; same change through `/api/sync/push` recalculates too and its `serverData` has no `withdrawal_recalc`.

**Verify:** `npm test -- --testPathPatterns="medications|treatmentsRecalc|treatments|milk|architecture"` · `npm run test:mysql`

**Commit:** `feat(treatments): medicine withdrawal changes update running withdrawals (phase 27)`

## Slice A2: Admin UI

**Owns:** `client/src/views/admin/MedicationManagement.vue`, `client/src/components/molecules/MedicationFormFields.vue` (hint, edit only), `client/src/stores/medications.ts` (`responseExtras: ['withdrawal_recalc']`, expose `updateWithInfo`), `client/src/tests/MedicationManagement.test.ts`, `client/src/tests/MedicationFormFields.test.ts`, i18n `medications.withdrawalHint`, `medications.recalcTitle`, `medications.recalcCows`, `medications.recalcMilk`, `medications.recalcQueued`.

- [x] Under the withdrawal fields (edit only): "Changing a withdrawal time also updates animals on withdrawal from this medicine now. Milk from the extra days is marked discarded." (af equivalent).
- [x] After a save with `withdrawal_recalc.treatments > 0`: a summary dialog (single OK) listing cows (tag, old → new milk end, `formatDateTime`) and, if any, the discarded milk records (tag, date, session, litres). Nothing changed → no dialog. Queued save → toast "Animals on withdrawal will update when this syncs."
- [x] Tests: summary shows cows and milk rows from a mocked answer; no dialog when 0; queued save shows the toast; hint only when editing.

**Verify:** `npx vitest run src/tests/Medication` (from client/) · `npm --prefix client run typecheck` · `npm run lint`

**Commit:** `feat(medications): show animals and milk affected by a withdrawal change (phase 27)`

## Slice B1: Server: permissions from the user row

**Owns:** `server/middleware/auth.ts`, `server/tests/authFreshPermissions.test.ts` (new).

- [x] Per Contract B.
- [x] Tests: worker token with `can_record_milk`, permission removed in DB → next milk POST 403 with `X-Session-Refresh: 1`; permission added in DB → allowed at once with the header; role worker → admin in DB → admin-only route allowed; unchanged → no header; bad JSON in DB → none; super-admin entered-farm token unaffected; sync push uses the fresh permissions.

**Verify:** `npm test -- --testPathPatterns="auth|sync"`

**Commit:** `fix(auth): permission changes apply on the worker's next request (phase 27)`

## Slice B2: Client: quiet token renewal

**Owns:** `client/src/services/api.ts` (interceptor), `client/src/stores/auth.ts` (`refreshToken` full pull on gained read), `client/src/tests/apiSessionRefresh.test.ts` (new), `client/src/tests/auth.store.test.ts`.

- [x] On `X-Session-Refresh: 1` (success or error answers), refresh at most once per 60 s; never on the `/auth/refresh` answer.
- [x] `refreshToken()`: gained read permission → `requestFullPull()` + sync.
- [x] Tests: header → one refresh; two answers within 60 s → one refresh; no header → none; refresh failure doesn't log out; gained permission → full pull requested; lost permission → none.

**Verify:** `npx vitest run src/tests/apiSessionRefresh src/tests/auth` (from client/) · `npm --prefix client run typecheck`

**Commit:** `fix(auth): app renews its login when the server says permissions changed (phase 27)`

## Slice E: Docker harness

**Owns:** `e2e/slice27.js` (new), the slice registry in `e2e/` (one line).

- [x] On the prod build against MariaDB: medicine withdrawal longer → treatment end moves, milk in the added days discarded, REST answer has `withdrawal_recalc`; worker permission removed → next request 403 + `X-Session-Refresh`, granted → allowed.

**Verify:** `npm run test:prod-e2e -- --dist client/dist --slice 27`

## Slice F: Flaky MilkHistoryPhoneFirst test

**Owns:** `client/src/tests/MilkHistoryPhoneFirst.test.ts`.

- [x] Replace the fixed 40 ms `settle()` with waiting for the actual state (`vi.waitFor` / `flushPromises` until the expected rows), especially "after a delete the page is filled up again" and "only the newest read counts" (failed on GitHub 2026-12-22).

**Verify:** the file passes 20 runs in a row.

## Slice C: Docs + full gate

**Owns:** `docs/reference/auth.md`, `docs/reference/api.md`, `docs/reference/offline-sync.md`, `PLAN.md` (Phase 27 status), this file.

- [x] auth.md: permissions read from the user row each request + `X-Session-Refresh`; api.md: `withdrawal_recalc` in `PUT /api/medications/:id`; offline-sync.md: medicine change rewrites treatments + milk (pulled like any change), full pull on gained permission.
- [x] Full gate (see the phase brief): lint, typecheck ×2, `npm test`, `test:mysql`, format:check, knip vs main, client tests, build, prod-e2e ×2, weak-signal.

## Slice D: Review + ship

- [x] One separate reviewer agent. Fix findings, rebuild `client/dist`, ask before push, push, check the deploy.

## Not doing

- Recalculating finished withdrawals (history stays as it was given).
- Un-discarding milk when a withdrawal gets shorter.
- Pushing global default medicine changes into farms' existing medicines (super-admin push skips existing ones today; unchanged).
- Language follow-through (the UI language is a device setting).

## Decisions

1. Shorter withdrawal: both directions apply (2026-12-17).
2. Milk in the extra days: discarded automatically (2026-12-22, aligned with Phase 28; replaces the 2026-12-17 "list only").
3. 27 goes before 28; 28 reuses `medicinesOf()` and `discardForWithdrawal()` (2026-12-22).
4. Language left out of B (2026-12-22).
