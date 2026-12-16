# Phase 20F: Milk sample number (monster nommer)

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: DONE (deployed 2026-12-16) — planned 2026-12-16 (discussion with the user, decisions below)
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first
> Siblings: [20B Melk](melk-calving-phase.md) · [20C Bulk treatment](bulk-treatment.md) · [20D Breeding alerts](breeding-push-alerts.md) · [20E Breeding backfill](breeding-backfill-fixes.md)
> Independent of 20D/20E (no shared files). Migration **045** (043 = 20C, 044 reserved for 20D).

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value        |
| ------------- | ------------ |
| Status        | DONE         |
| Current slice | — (all done) |
| Branch        | `phase-20f`  |
| Last commit   | `91483be9`   |
| Last updated  | 2026-12-16   |
| Blockers      | —            |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Owns** (stage only these):

- `server/migrations/045_add_milk_sample_number.js` (new)
- `server/services/writes/milkRecords.ts`
- `server/routes/milkRecords.ts` (search filter only)
- `server/routes/reports/production.ts` (new `milk-samples` route only; the existing reports stay untouched)
- `client/src/views/admin/ReportsView.vue` (one `reportTypes` entry)
- `client/src/components/molecules/MilkEntryCard.vue`
- `client/src/components/molecules/MilkRecordCard.vue`
- `client/src/views/MilkRecordingView.vue`
- `client/src/views/MilkHistoryView.vue` (offline search only)
- `client/src/stores/milkRecords.ts`
- `client/src/i18n/{en,af}.json` (`milkRecording.*`, `milkHistory.*`, `reports.types.milkSamples` keys only)
- tests:
  - `server/tests/milkRecords.test.ts`, `server/tests/reports.test.ts`, `server/tests/sync*.test.ts` (milk cases only)
  - `client/src/tests/{MilkEntryCard,MilkRecordingView,MilkRecordCard,milkRecords.store,ReportsView}.test.*`
- `CLAUDE.md` (milk-records + reports API notes only)
- this plan file

**Never touch:** another plan's files, breeding files (20D/20E), treatments files (20C), `client/src/db/indexedDB.ts` (no new index needed).

## Why

Farm-team request (Dec 2026): on milk recording (test) days each cow's milk sample goes into a numbered bottle for the lab. The farmer needs to record that bottle's number (the "monster nommer") with the cow's litres, and send the lab a simple sheet: per milking, the cow, her litres and the sample code, so lab results can be matched back to the cow and session.

## How it works today (checked 2026-12-16)

- `milk_records`: one row per farm/animal/session/date (`session` morning/afternoon/evening, `session_time` HH:MM, `litres`, `milk_discarded`, `discard_reason`, `notes`, `recorded_by`).
- All writes go through `server/services/writes/milkRecords.ts` (`createSchema` / `updateSchema` Joi, line ~33–57), for REST and `/api/sync/push` alike.
- `server/routes/milkRecords.ts` selects `mr.*` in `milkQuery()`, so a new column is returned by every GET without changes. `search` does a LIKE on tag/name/recorder (line ~68).
- Sync pull returns whole rows, and Dexie stores whole rows (`milkRecords: 'id, animal_id, session, recording_date, updated_at'`), so no schema/index change there.
- Recording screen: `MilkRecordingView.vue` → one `MilkEntryCard` per cow in milk, `@update(litres)` → `milkStore.autoSave(cowId, litres, session, date, discarded, discardReason, sessionTime)` (positional args, debounced, `pendingData` + `flushPending` + `_persist` + `_write` → `writeThrough`). An empty litres box saves `0`.
- History: `MilkHistoryView.vue` lists `MilkRecordCard` (read-only, no edit screen). Online search uses the REST `search` param; offline search filters local rows (line ~325).
- Report: `GET /api/reports/milk-production` = one row **per cow** for the whole range (totals, days, session averages). `generateReport()` (`reports/shared.ts`) draws **one** table: `drawPdfTable` once / `createExcelReport` one worksheet.

## Decisions (agreed with the user 2026-12-16)

- **D1 Per cow, per session.** `sample_number` lives on `milk_records` (each record = one cow's milking).
- **D2 Always shown, optional.** Every entry card has the field; empty is fine. No "test day" switch.
- **D3 Free text, max 20 chars**, trimmed, **stored in capitals** (user, 2026-12-16, after the browser check); `''` stored as `NULL`. Letters, digits, dashes, leading zeros all allowed. Text keyboard (`inputmode="text"`), not numeric.
- **D4 Duplicates warn, never block.** Two cows with the same sample number in one session (same date + session, case-insensitive, trimmed) → a warning on both cards. Saves still go through; the server doesn't check (no 409, so offline saves can't fail on sync).
- **D5 A separate lab report: "Milk Samples" / "Melkmonsters"** (user, 2026-12-16; replaces the earlier "second table in Milk Production" idea). It is sent to the lab, so it stays minimal. `GET /api/reports/milk-samples?from&to&format` (admin, like every report), built with the existing `generateReport()` (one table, no shared-code change). Columns: **Date, Session, Tag #, Litres, Sample No.** (no name, time or recorder). Sorted date ↑, session (morning → afternoon → evening), sample no. ↑ (the order the lab's bottles are likely in). Summary row: sample count + total litres. Milk Production stays exactly as it is.
- **D6 Sample number needs litres to save.** A record can't exist without litres, and saving `0` would add fake zero milkings to the averages. If the sample number is typed first, the card keeps it locally and shows a hint ("Enter litres to save"); it saves with the litres.
- **D7 Editing = recording screen.** History stays read-only (shows the number). To fix a number, open that date/session on the recording screen (as for litres today).
- **D8 Search finds sample numbers.** History search (online `search` param and offline filter) also matches `sample_number`.
- **D9 The lab report lists only milkings with a sample number** (user, 2026-12-16), PDF and Excel alike; deleted animals left out (like the other reports). No sample numbers in the range → the file has just the header and a "0 samples" summary row.

---

## Slices

- [x] **Slice 1: Column + write service** (D1, D3) — `6f37a46c`
  - Migration `045_add_milk_sample_number.js`: `milk_records.sample_number` `string(20)` nullable. Down drops it. No index (searched only together with farm/date filters, like `notes`).
  - `writes/milkRecords.ts`: `sample_number: Joi.string().trim().max(20).allow('', null)` in `createSchema` and `updateSchema`; normalise `''` → `null` before insert/update (same spot as `notes`). Include it in the audit values (comes for free if the insert/patch object is audited).
  - Tests (`milkRecords.test.ts`): create with sample → stored trimmed; `''` → null; 21 chars → 400; update sample only → saved, litres unchanged; sync push create + update carry it (milk case in the sync test file).
  - Verify: `npm run migrate` on dev, `npm test -- --testPathPatterns="milkRecords|sync"`
  - Commit: `feat(20F-S1): milk_records.sample_number + write service`

- [x] **Slice 2: Search by sample number** (D8) — `4d4527d3`
  - `routes/milkRecords.ts` `search`: add `.orWhere('mr.sample_number', 'like', s)`.
  - `MilkHistoryView.vue` offline filter: also match `r.sample_number`.
  - `MilkRecordCard.vue`: show "Sample no. A-0042" (mono) when set.
  - Tests: REST search by sample → found; MilkRecordCard shows it when set, hides the line when null.
  - Verify: `npm test -- --testPathPatterns=milkRecords` + `cd client && npx vitest run src/tests/MilkRecordCard.test.*`
  - Commit: `feat(20F-S2): milk history shows and searches sample numbers`

- [x] **Slice 3: Store saves the sample number** (D6) — `d4fe9cda`
  - `stores/milkRecords.ts`: change `autoSave` to `autoSave(cowId, { litres?, sampleNumber? }, ctx)` where `ctx = { session, date, discarded, discardReason, sessionTime }` (the positional list doesn't scale). Thread it through `pendingData`, `_persist`, `_write`: create body adds `sample_number`; an update sends only the changed field(s) as the patch.
  - New record + sample only (no litres yet): keep `records[cowId].sample_number` locally, set status `'idle'`/no write; the next litres save includes it. Existing record + sample change → update patch `{ sample_number }`.
  - `flushPending` keeps working with the new shape (navigating away mid-debounce still saves both).
  - Update the one caller (`MilkRecordingView.handleUpdate`) to the new signature.
  - Tests (`milkRecords.store.test`): litres then sample → one create with both after debounce (or create + patch); sample then litres → one create with both; sample alone on new record → no write; sample change on existing record → patch with only `sample_number`; offline → queued entry carries it (queue folding keeps both fields).
  - Verify: `cd client && npx vitest run src/tests/milkRecords.store.test.*`
  - Commit: `feat(20F-S3): milk store saves sample numbers, waits for litres`

- [x] **Slice 4: Entry card field + duplicate warning** (D2, D4, D6) — `b245647d`
  - `MilkEntryCard.vue`: second input "Sample no." beside/under litres (keep the card compact on a 360px phone; litres stays the first, autofocused field). `maxlength="20"`, `inputmode="text"`, `autocapitalize="characters"`. Same "don't overwrite while focused" sync from the prop as litres. Emits `update-sample` (string). Props: `duplicateSample: boolean` → warning text under the field; hint "Enter litres to save" when there's a sample but no record yet. Disabled when `readonly`.
  - `MilkRecordingView.vue`: `duplicateSamples` computed: count the session's records' trimmed upper-cased `sample_number`s, a set of the ones seen twice or more; pass `:duplicate-sample` per cow. Wire `@update-sample` → `milkStore.autoSave(cowId, { sampleNumber }, ctx)`.
  - i18n (`en` / `af`): `milkRecording.sampleNumber` "Sample no." / "Monsternr.", `milkRecording.sampleDuplicate` "Same sample no. as another cow" / "Selfde monsternr. as 'n ander koei", `milkRecording.sampleNeedsLitres` "Enter litres to save" / "Vul liters in om te stoor", `milkHistory.sampleNumber`.
  - Tests: card emits `update-sample`; readonly disables it; duplicate prop shows the warning; view marks both cows when two share a number (case/space-insensitive), not when unique.
  - Verify: `cd client && npx vitest run src/tests/MilkEntryCard.test.* src/tests/MilkRecordingView.test.*`
  - Commit: `feat(20F-S4): sample number on the milk entry card, duplicate warning`

- [x] **Slice 5: Milk Samples lab report** (D5, D9) — `91483be9`
  - `reports/production.ts`: new `milkSamplesColumns` (Date, Session, Tag #, Litres, Sample No.) + `getMilkSamplesData(from, to, farmId)`: `milk_records` join animals (`whereNull('c.deleted_at')`), farm, `recording_date` between `from` and `to`, `whereNotNull('mr.sample_number')`; order by date, session via `CASE` (morning 1, afternoon 2, evening 3), then sample number by `LENGTH(sample_number)` and value, so "9" comes before "10" (plain text order would put "10" first; same in SQLite and MySQL). Rows use `formatDate()`, litres `toFixed(2)`. Summary row: `date: 'TOTAL'`, litres total, `sample_number: '<n> samples'`. Route `GET /milk-samples` → `generateReport({ title: 'Milk Samples', sheetName: 'Milk Samples', slug: 'milk-samples', … })`. Copy the discarded-milk route in the same file; no change to `shared.ts` / `reportService.ts`.
  - `ReportsView.vue`: add `{ key: 'milkSamples', icon: '🧪', slug: 'milk-samples' }` after `milkProduction`.
  - i18n `reports.types.milkSamples`: en name "Milk Samples", desc "Sample numbers per milking, to send to the lab"; af name "Melkmonsters", desc "Monsternommers per melking, om na die lab te stuur".
  - Tests (`reports.test.ts`): xlsx lists a record with a sample number and leaves out one without; deleted animal left out; sort order (date, session, sample no.); no samples → 0-samples summary; pdf returns `application/pdf` with `milk-samples` in the filename; worker → 403 (admin only). `ReportsView` test: the new card shows (if a ReportsView test exists; otherwise skip).
  - Verify: `npm test -- --testPathPatterns=reports`; generate one PDF + xlsx from dev and look at them
  - Commit: `feat(20F-S5): milk samples report for the lab`

## Release checklist

- [x] Full `npm test`, `cd client && npm run test:run`, `npm run lint`, `npm --prefix client run typecheck` green; `npm run test:mysql` (migration + the report's `CASE` sort on MariaDB)
- [x] CLAUDE.md: `milk_records.sample_number` in the milk-records API notes (POST/PUT accept it, `search` matches it); new `GET /api/reports/milk-samples` in the reports list (Date, Session, Tag #, Litres, Sample No.; only records with a sample number)
- [x] Rebuild `client/dist`, push, deploy (migration 045 runs on deploy) — merged `c333543b`, deployed 2026-12-16, migration 045 ran (batch 11)
- [ ] Tell the farm team: the sample box is on every cow card; type litres too or it won't save

## Out of scope

- Importing lab results (fat/protein/SCC) against the sample number — possible follow-up once numbers are in
- A "test day" mode / hiding the field on normal days (D2)
- Editing records from Milk History (D7)
- Server-side duplicate check (D4)
- Cow name / time / recorder on the lab sheet (D5: kept minimal for the lab)
- Changing the Milk Production report (D5)

## Progress log

| Date       | Who   | What                                                                                                                                                                                                                                                            |
| ---------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-16 | main  | Plan written from user discussion                                                                                                                                                                                                                               |
| 2026-12-16 | main  | Report changed to a separate lab report (D5, D9)                                                                                                                                                                                                                |
| 2026-12-16 | build | Plan check, Slices 1–5 built, release checks green → IN REVIEW                                                                                                                                                                                                  |
| 2026-12-16 | build | Browser check at card width; sample numbers stored in capitals (`fix(20F)`)                                                                                                                                                                                     |
| 2026-12-16 | main  | Merged to `main` (`c333543b`), deployed, migration 045 ran → DONE. Open Q: sample-only edits by any milk recorder agreed, to be built in its own follow-up session (not in 20G); sample drafts lost on leaving left as is (revisit if the farm team reports it) |

## Deviations

Fresh-eyes check 2026-12-16 (build session), against `main` @ `a9e031f0`. No design-level mismatch.

- **Line refs:** Joi schemas are at lines 33–58 of `writes/milkRecords.ts`, `search` at line 68 of `routes/milkRecords.ts`, and the offline search filter in `MilkHistoryView.getLocalRecords()` at ~line 322. All match.
- **`validate()` uses `stripUnknown`:** today a `sample_number` sent to the server is dropped without an error, so the schema change alone makes it stored.
- **Slice 3, sample-only drafts:** `records[cowId]` may now hold a draft without litres. `MilkRecordingView`'s `summary` counts every record as "recorded", so it must count only records with litres. Done in Slice 3, together with the caller change, since the draft comes from the store change.
- **Slice 3, queued saves:** `_write`'s queued result (`{ ...(cached || createData), ...payload }`) must carry `sample_number` too, or the local copy loses it until the next pull.
- **Slice 3, tests:** `milkRecords.store.test.ts` has 13 positional `autoSave` calls; all move to the new signature. `MilkRecordingView.test.ts` doesn't call `autoSave`.
- **Slice 5:** copy the discarded-milk date filter (`>= from`, `<= to` on the DATE column), not milk-production's `whereBetween(from, endTs)`.
- **Slice 2 i18n:** `milkHistory.sampleNumber` is added in Slice 2 (the history card needs it), not Slice 4. `milkHistory.searchPlaceholder` now mentions sample no. so farmers know search finds it.
- **Slice 3 shape:** `autoSave(cowId, { litres?, sampleNumber? }, { session, date, discarded?, discardReason?, sessionTime? })`. One `PendingSave` per cow holds the latest values plus `litresDirty`/`sampleDirty`, so typing in both boxes within the debounce sends one create or one patch. The store trims the sample and cuts it to 20 chars too, so the screen shows what the server will keep.
- **Pre-commit hook rebuilds `client/dist`** and adds it to each commit (project hook, not a slice change).
- **Slice 4:** the view's `saveContext(cowId)` now carries the cow's withdrawal state (`discarded`/`discardReason`) for sample saves as well as litres saves. A create can come from a sample edit after a failed litres save, and must not go out as not-discarded. The sample row sits under the tag/litres row (full width, wraps on 360px), and the duplicate warning colours the box orange.
- **Slice 5:** the report tests read the xlsx back with ExcelJS to check rows, sort and summary (the existing report tests only check headers). The dev check used a copy of `dev.sqlite3` in the scratchpad, so the real dev DB is unchanged. The report's dates come out as `YYYY-MM-DD`, like every other report (shared server `formatDate`).
- **Capitals (after the browser check, user-approved):** the box showed capitals (CSS) but stored what was typed, so `a-12` would print in lowercase on the lab sheet. The server's Joi now adds `.uppercase()` and the store's `normaliseSample` uppercases too, so what is saved matches the screen. Rows saved before this keep their case (there are none in prod: the feature isn't deployed).
- **Left as is:** `MilkHistoryView.getUnsyncedLocal()` doesn't apply `search` at all (that was already so; outside D8's scope).

## Handoff log

### 2026-12-16 — build session → IN REVIEW

- **Branch** `phase-20f` (from `main` @ `a9e031f0`), not pushed. Commits: S1 `6f37a46c`, S2 `4d4527d3`, S3 `d4fe9cda`, S4 `b245647d`, S5 `91483be9`, plus a docs commit (CLAUDE.md + this file).
- **Checks, all green:** `npm test` 1042/1042, client `test:run` 1148/1148, `npm run lint`, client typecheck, `npm run test:mysql` 41/41 files on MariaDB 11.4 (TZ=UTC).
- **Dev DB** has migration 045 (and 043 from 20C, which hadn't run on dev yet).
- **Next:** `/code-review` in a separate session. Worth a close look:
  - the store's `PendingSave` merge (dirty flags, a draft without litres)
  - `saveContext(cowId)` carrying withdrawal state into sample saves
  - the report's `LENGTH()` sort on MariaDB
- **Not done (release checklist):** rebuild/push/deploy, telling the farm team. The pre-commit hook already rebuilt `client/dist` in each commit.
- **Not checked:** the 360px card layout in a real browser (no browser tools used). Unit tests cover behaviour only.
- **Untouched:** other sessions' uncommitted files (`.husky/pre-push`, `PLAN.md`, `plans/breeding-push-alerts.md`, `plans/melk-calving-phase.md`). The PLAN.md status board still says 20F NOT STARTED; the orchestrator updates it.

### 2026-12-16 — code review → fixes

- **`/code-review` of `phase-20f` vs `main`:** 10 findings. Fixed in `fix(20F): review findings`:
  - **In-flight save sent old values (important):** when a write finished while a newer edit was waiting, `_write` put the server copy in `records[cowId]`, and the next keystroke built its pending save from it, so a dirty sample (or litres) went out with the old value. Now `autoSave` takes the not-yet-sent fields from the pending save, and `_write` lays the waiting edits over the server copy (status stays `saving`). Regression test in `milkRecords.store.test.ts`.
  - **Duplicate warning** counts only cows on the screen (`qualifyingCows`), so it never points at a cow that isn't listed.
  - **Lab report sort** uses `CHAR_LENGTH` on MySQL (`LENGTH` there counts bytes); SQLite keeps `LENGTH`.
- **Checks:** `npm test` 1043/1043, client 1150/1150, lint, typecheck, `reports` + `milkRecords` on MariaDB 11.4 (TZ=UTC).
- **Open, user decision (not changed):**
  - A sample typed before any litres is a screen-only draft: switching date/session or leaving the screen drops it (the plan's "no record without litres" rule). Options: warn before leaving, or keep drafts per session.
  - A sample-only edit of a milking recorded by someone else gets 403 (PUT is owner-or-admin, as documented). If another worker labels bottles, sample-only edits would need to be allowed for anyone with `can_record_milk`.
- **Pre-existing, left as is:** after a 409 on create the record keeps its client id, so later edits (now sample edits too) keep failing with 409; clearing the litres box saves 0 L; queued-update fallback copies `createData` (`session_time` = now) into IndexedDB when the cached row is gone.

### 2026-12-16 — pre-existing milk store bugs

- **409 on create fixed:** the store takes over the existing record (`id` from the 409 body, then `GET /milk-records/:id`), shows the server's values, and later edits are `PUT`s to it. Saves typed before the 409 arrived are dropped (`replacedIds`), not re-sent.
- **Queued update without a cached row fixed:** IndexedDB gets only id/animal/session/date + the changed fields, no invented `session_time`/`captured_at`.
- **Clearing litres → 0 L:** not changed here; that is Phase 20G ([milk-record-delete.md](milk-record-delete.md), Slices 2–3).
- 3 regression tests in `milkRecords.store.test.ts` (fail on the old code). Client 1153/1153, lint, prettier, typecheck green.
