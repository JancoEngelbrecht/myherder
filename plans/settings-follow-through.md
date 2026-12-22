# Phase 27: Settings Follow Through: Medicine Withdrawal Times and Worker Permissions

> Status: PLANNED (2026-12-17). Not audited yet. Open questions answered 2026-12-17. Phase 25 covers the breeding settings; this phase covers the two other settings that don't reach existing records.

## Why

The user asked (2026-12-17) that changing a setting always carries through to the records it affects. A check of every setting in the app found:

| Setting | Today | Phase |
|---|---|---|
| Breed timing days (heat, preg check, gestation, dry-off) | Stored on events at logging, never updated | 25 |
| An animal's breed | Same | 25 (C3) |
| Breed ages (calf/heifer/bull months), voluntary waiting days | Computed live ✅ | — |
| **Medicine withdrawal times** | Stored on each treatment at logging, never updated | **27 A** |
| **Worker permissions / role / language** | Carried in the login token; only renewed on token refresh (PIN: up to 7 days) | **27 B** |
| Feature flags, alert settings, farm name, medicine/issue names | Read live ✅ | — |
| Breeding event date edit | Dates recalculated ✅ | — |

**A. Medicine withdrawal.** `treatments.withdrawal_end_milk` / `withdrawal_end_meat` are calculated once, in `server/services/writes/treatments.ts` (`withdrawalEnds()`, from all of the treatment's medicines, skipping milk for males / meat-only species via `skipsMilkWithdrawal()`). `server/services/writes/medications.ts` `update()` only updates the medicine row. So if a withdrawal time is made **longer** (e.g. a typo fixed, or a new label), cows already on that medicine come off withdrawal at the old, shorter time: milk recorded in between is not discarded (`flagWithdrawal()` in `milkRecords.ts` checks `withdrawal_end_milk > at` at capture). This is a milk-safety issue.

**B. Permissions.** `server/middleware/auth.ts` puts the decoded JWT on `req.user`, and `authorize()` checks `req.user.permissions`. The middleware already reads the user row on every request (`token_version`, `is_active`) but not `permissions`/`role`. `PATCH /api/users/:id` (`server/routes/users.ts:249`) updates the row and doesn't bump `token_version`. Tokens are renewed on app open only when < 1 h from expiry, or (remember-me) older than 24 h (`client/src/stores/auth.ts`). So a removed permission keeps working, and a granted one doesn't show, for up to 7 days (PIN login) unless the admin uses "revoke sessions".

## What changes for the farmer

- **Medicine:** when an admin changes a medicine's milk or meat withdrawal time, every cow **currently on withdrawal** from that medicine (or that would be under the new time) gets a new end date. After saving, the admin sees a summary: "Withdrawal updated for 3 cows" with the cows, their new end date, and **milk already recorded** in the newly added withdrawal days (date, session, litres), linked to Milk History so it can be marked discarded if it went in the tank.
- **Permissions:** a change to a worker's permissions, role or language takes effect on their **next action** (online): the server checks the current permissions, and the worker's app renews its login quietly so the menus update. No forced logout.

## Facts checked against the code (2026-12-17)

- Withdrawal calc: `treatments.ts` `loadMedications()` (active medicines only), `withdrawalEnds(treatmentDate, medications, medMap, skipMilk)`, `calcWithdrawalDates(date, milk_hours, milk_days, meat_hours, meat_days)`. Medicines of a treatment: `treatments.medication_id` (first) **and** `treatment_medications` junction (all) — use the junction, falling back to `medication_id` for old rows (CLAUDE.md "Dual medication sources", `batchMedications()`).
- `treatments.update()` throws (treatments are not editable); create, createBatch, remove, removeBatch exist.
- Medicine write: `medications.ts` `update(ctx, id, patch, { baseUpdatedAt, action })`, `changedFields`, audit. Route `PUT /api/medications/:id` (`can_manage_medications`). Medicines sync via `offlineCrud`; an offline edit is pushed through the same `update()`.
- Milk withdrawal check at capture: `milkRecords.ts` `flagWithdrawal()`; milk rows have `recording_date` + `session`, no stored capture time.
- Client offline withdrawal list: `client/src/stores/treatments.ts` reads `withdrawal_end_milk` of cached treatments (:54-123); offline-created treatments compute ends locally (:162) but the server recomputes on push.
- Auth: `server/middleware/auth.ts` (`req.user = decoded`; reads `token_version`, `is_active`). `authorize()` in `server/middleware/authorize.ts` → `hasPermission(req.user, perm)` (`services/writes/policy.ts`, admin/super_admin bypass). Token payload built in `server/routes/auth/helpers.ts`. `POST /api/auth/refresh` re-reads the user (helpers). Client interceptor `client/src/services/api.ts` (401 → logout, 403 → toast); refresh rules `client/src/stores/auth.ts:12-20, 117-128`.

## Contract (fixed: slices build against this)

### A. Medicine withdrawal follows the medicine
- New `recalcWithdrawals(ctx, medicationId, { dryRun? })` in `server/services/writes/treatments.ts`, returning `{ treatments: n, animals: [{ id, tag_number, old_end_milk, new_end_milk, old_end_meat, new_end_meat }], milkInNewWindow: [{ id, animal_id, tag_number, recording_date, session, litres }] }`.
- **Which treatments:** farm's treatments using the medicine (junction or `medication_id`), animal not deleted, where the stored milk or meat end is in the future **or** the recalculated one is. Recalculate with **all** the treatment's medicines at their current values (inactive ones included: read medicines by id, not through `loadMedications`) and the animal's current `skipsMilkWithdrawal`. Write only rows whose ends changed: new ends, `updated_at = now`, one audit entry per treatment (`update`, `new_values` = new ends + `_medication_change: <medication_id>`).
- **Both directions** (longer and shorter) apply (decided 2026-12-17).
- **Milk in the new window:** for each treatment whose milk end moved **later**, the animal's milk records with `recording_date` from the old end date to the new end date (inclusive) and `milk_discarded = false`. Listed only, never changed (decided 2026-12-17).
- Called from `medications.update()` in the same transaction when any of `withdrawal_milk_hours`, `withdrawal_milk_days`, `withdrawal_meat_hours`, `withdrawal_meat_days` changed. REST `PUT /api/medications/:id` response adds `withdrawal_recalc` (the object above); sync push ignores it.
- Architecture test stays green (treatments written only by the treatments write service).

### B. Permissions follow the user row
- `server/middleware/auth.ts`: select `role, permissions, language` with `token_version, is_active`. For `admin`/`worker` tokens, set `req.user.role`, `req.user.permissions` (parsed JSON, `[]` on bad JSON), `req.user.language` from the row. If any differs from the token, set response header `X-Session-Refresh: 1`. Super-admin tokens (incl. farm-entered ones) unchanged.
- CORS/expose: add `X-Session-Refresh` to exposed headers if the app sets CORS (same origin in prod; check dev proxy).
- Client `api.ts` response interceptor: on `X-Session-Refresh: 1`, call `authStore.refreshToken()` at most once per 60 s (module-level timestamp; failures ignored). `refreshToken()` already updates the stored token + `user` (menus follow).
- No change to `token_version` bumping (revoke-sessions stays the "log them out now" tool).

## Agent Protocol (read first)

1. **Claim** a slice: set its status on the board to `IN PROGRESS (<agent/session>)` before touching code.
2. Read this file's Contract and Facts. Don't re-explore the code beyond the files in your slice.
3. **Work only in the slice's Owns list.** If you need to change a file it doesn't list, stop and note it in the Progress Log.
4. **Tick each step** (`- [x]`) as it's done.
5. **Run the slice's Verify commands.** All must pass.
6. **Commit only your owned paths:** `git add <paths>` (never `git add -A` / `.`: the working tree may hold another plan's uncommitted work). Use the slice's commit message. Pre-commit runs lint + typecheck; don't skip hooks.
7. **Mark DONE:** status `DONE (<short sha>)`, one line in the Progress Log.

**Never touch:** files owned by Phase 24 (`plans/herd-search-dead-duplicate-tags.md`) or Phase 25 (`plans/dismiss-upcoming-alerts.md`) while those are in flight, `server/migrations/**` (no migration needed), the Dexie schema, `client/src/services/offlineWrite.ts`, `server/services/syncService.ts`, `dev.sqlite3`.

## Progress Board

| Slice | What | Depends on | Can run alongside | Status |
|---|---|---|---|---|
| A1 | Server: `recalcWithdrawals` + medicine hook | — | B1 | TODO |
| A2 | Admin UI: hint + summary after save | A1 | B1, B2 | TODO |
| B1 | Server: permissions from the user row + header | — | A1, A2 | TODO |
| B2 | Client: quiet token renewal on the header | B1 | A1, A2 | TODO |
| C | Docs + full gate + manual check | all | — | TODO |
| D | `/code-review` (separate session) + ship | C | — | TODO |

## Progress Log

- 2026-12-17: plan written after a settings follow-through check (see Why).
- 2026-12-17: Phase 28 decision: milk in a withdrawal is discarded automatically, not just listed. When building A1, use Phase 28's `discardForWithdrawal()` (milkRecords service) instead of listing `milkInNewWindow`.

---

## Slice A1: Server: medicine withdrawal follows the medicine

**Owns:** `server/services/writes/treatments.ts` (`recalcWithdrawals`), `server/services/writes/medications.ts` (hook), `server/routes/medications.ts` (response field), `server/tests/medications*.test.ts`, `server/tests/treatmentsRecalc.test.ts` (new).

- [ ] `recalcWithdrawals` per Contract A; reuse `withdrawalEnds`, `calcWithdrawalDates`, `skipsMilkWithdrawal` (with a shared lookup cache).
- [ ] Hook in `medications.update()` when a withdrawal field changed; pass the result back; route returns it as `withdrawal_recalc`.
- [ ] Tests: milk withdrawal 3 → 5 days moves a running treatment's `withdrawal_end_milk` 2 days later; a finished treatment (end in the past under both) unchanged; a treatment with two medicines keeps the later end of the two; a male's treatment keeps `withdrawal_end_milk` null; shortening moves the end earlier; milk recorded on the added days (not discarded) is listed, already-discarded milk isn't; meat-only change leaves milk ends; name-only edit runs nothing; other farm untouched; changed treatments come back on an incremental `/api/sync/pull`; a new milk record on an added day is now auto-discarded; same change pushed through `/api/sync/push` (offline edit) recalculates too.

**Verify:** `npm test -- --testPathPatterns="medications|treatmentsRecalc|treatments|architecture"` · `npm run test:mysql`

**Commit:** `feat(treatments): medicine withdrawal changes update running withdrawals (phase 27)`

## Slice A2: Admin UI

**Owns:** `client/src/views/admin/MedicationManagement.vue`, `client/src/stores/medications.*` (pass `withdrawal_recalc` through, if needed), `client/src/tests/MedicationManagement.test.*`, i18n `medications.withdrawalHint`, `medications.recalcTitle`, `medications.recalcCows`, `medications.recalcMilk`, `medications.recalcNone`, `medications.recalcQueued`.

- [ ] Under the withdrawal fields: "Changing a withdrawal time also updates cows that are on withdrawal from this medicine now." (af equivalent).
- [ ] After a save with `withdrawal_recalc.treatments > 0`: a summary card/dialog (reuse ConfirmDialog-style layout, single OK) listing cows (tag, old → new milk end, formatted with `formatDateTime`) and, if any, "Milk recorded in the extra withdrawal days" (date, session, litres, tag) with a link to Milk History filtered by that cow. Nothing changed → no dialog. Offline save (queued) → toast "Cows on withdrawal will update when this syncs."
- [ ] Tests: summary shows cows and milk rows from a mocked response; no dialog when 0; queued save shows the toast.

**Verify:** `cd client && npx vitest run src/tests/MedicationManagement` · `npm --prefix client run typecheck` · `npm run lint`

**Commit:** `feat(medications): show cows and milk affected by a withdrawal change (phase 27)`

## Slice B1: Server: permissions from the user row

**Owns:** `server/middleware/auth.ts`, `server/app.*` (only if CORS exposed headers need `X-Session-Refresh`), `server/tests/auth*.test.ts`, `server/tests/authorize*.test.ts`.

- [ ] Per Contract B.
- [ ] Tests: worker token with `can_record_milk`, permission removed in DB → next `POST /api/milk-records` 403 and response carries `X-Session-Refresh: 1`; permission added in DB → allowed at once; role worker → admin in DB → admin-only route allowed; unchanged permissions → no header; bad JSON in DB → treated as none; super-admin entered-farm token unaffected; sync push uses the fresh permissions.

**Verify:** `npm test -- --testPathPatterns="auth|authorize|sync"`

**Commit:** `fix(auth): permission changes apply on the worker's next request (phase 27)`

## Slice B2: Client: quiet token renewal

**Owns:** `client/src/services/api.ts` (interceptor), `client/src/stores/auth.ts` (only if `refreshToken` needs exporting/guarding), `client/src/tests/api*.test.*`, `client/src/tests/auth*.test.*`.

- [ ] On `X-Session-Refresh: 1` (success or 403 responses), call `refreshToken()` at most once per 60 s; never on the `/auth/refresh` response itself.
- [ ] Tests: header → one refresh; two responses within 60 s → one refresh; no header → none; refresh failure doesn't log out.

**Verify:** `cd client && npx vitest run src/tests/api src/tests/auth` · `npm --prefix client run typecheck`

**Commit:** `fix(auth): app renews its login when the server says permissions changed (phase 27)`

## Slice C: Docs + full gate + manual check

**Owns:** `CLAUDE.md` (Auth section, medications/treatments bullets), `PLAN.md` (Phase 27 status), this file.

- [ ] CLAUDE.md: permissions read from the user row each request + `X-Session-Refresh`; medicine withdrawal change → running treatments recalculated, `withdrawal_recalc` in the PUT response.
- [ ] Full gate: `npm test` · `cd client && npm run test:run` · `npm run lint` · `npm run format:check` · `npm run knip` · `npm --prefix client run typecheck` · `npm run test:mysql`.
- [ ] Manual (dev): treat a cow with a 3-day medicine, record milk on day 4 (accepted), change the medicine to 5 days → summary lists the cow and the day-4 milk; record milk on day 5 → auto-discarded. Log in as sipho on a phone-size window, remove `can_record_milk` in another window → sipho's next save is refused and the Milk menu disappears without logging out.

## Slice D: Review + ship

- [ ] `/code-review` in a separate session. Fix findings, rebuild `client/dist`, push.

## Not doing

- Changing milk records automatically (listed only, decided 2026-12-17).
- Recalculating finished withdrawals (history stays as it was given).
- Pushing global default medicine changes into farms' existing medicines (super-admin push skips existing ones today; unchanged).

## Open questions (answer before building)

1. ~~Shorter withdrawal~~ — **decided 2026-12-17:** both directions apply; a shorter time also ends running withdrawals earlier.
2. ~~Milk already recorded in the extra days~~ — **decided 2026-12-17:** list only, never changed automatically; the admin decides (e.g. marks it discarded in Milk History).
