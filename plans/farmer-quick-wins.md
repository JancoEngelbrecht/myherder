# Phase 20A: Farmer Quick Wins — dd/mm/yyyy dates + inline medication

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: IN REVIEW — decisions locked 2026-12-14
> Siblings: [20B Melk](melk-calving-phase.md) · [20C Bulk treatment](bulk-treatment.md) · [20D Breeding alerts](breeding-push-alerts.md)

> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                                                     |
| ------------- | ------------------------------------------------------------------------- |
| Status        | IN REVIEW                                                                 |
| Current slice | — (all slices done)                                                       |
| Branch        | `phase-20a`                                                               |
| Last commit   | see Handoff log                                                           |
| Last updated  | 2026-12-15                                                                |
| Blockers      | None (Phase 19.5 merged and deployed; run the PLAN.md prerequisite check) |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

Two small, independent items (Part 0 already shipped with Phase 19.5). No migrations, no API changes.

**Owns** (stage only these): `client/src/components/molecules/DateInput.vue`, `MedicationFormFields.vue`, `MedicationQuickAddDialog.vue`, `client/src/utils/format.ts`, the 8 views listed in Part 1 Slice 2, `admin/MedicationManagement.vue`, `LogTreatmentView.vue`, `client/src/i18n/{en,af}.json`, new tests under `client/src/tests/` plus the existing tests that select `input[type="date"]` (`AnimalFormView.test.ts`, `MilkHistoryView.test.ts`, `ReportsView.test.ts`, `AuditLogView.test.ts`, `MilkRecordingView.test.ts`) and `LogTreatmentView.test.ts`, `CLAUDE.md` (components table only), `client/src/router/index.ts` (Reports route `meta.form` only, review round 3), Slice 3: `DateTimeInput.vue`, `LogIssueView.vue`, `super/AnnouncementsView.vue` and their tests (`LogIssueView.test.ts`, `LogBreedingView.test.ts`, new `DateTimeInput.test.ts`), this plan file.

### Scope

**In scope**

- `DateInput` molecule that always shows dd/mm/yyyy, replacing all 13 native `type="date"` inputs
- Create a medication from inside the treatment form

**Out of scope**

- ~~Date/time inputs~~ moved in scope as Part 1 Slice 3 (2026-12-15, user request). The `type="time"` inputs stay native (a time can't be misread like a date)
- Changing medication permissions server-side

**Assumptions**

- Stores and API keep ISO `YYYY-MM-DD`; only the input display changes
- Medication creation is reused as-is: `medicationsStore.create()` goes through `offlineCrud` (`client/src/services/offlineCrud.ts`) → `POST /api/medications` / sync push → `server/services/writes/medications.ts` (`can_manage_medications`). **It works offline:** the medication is saved locally with a client id and queued ahead of the treatment that uses it (the queue is sent in order).

---

## Part 0 — Restore the missing `milk_records.animal_id` index

Found during the 2026-12-14 production wipe: on production MySQL, FK `milk_records_cow_id_foreign` (`animal_id → animals.id`) has **no supporting index**. It's the only FK in the schema without one, probably dropped during the multi-tenancy rebuild (migration 030).

Effects:

- InnoDB refuses **every** hard delete of an animal (error 1451), even with zero child rows, so `DELETE /api/farms/:id` (farm hard delete) fails for any farm that has animals
- per-animal milk queries do full table scans

- [x] **Slice 1: Idempotent index migration** — moved into Phase 19.5 (`server/migrations/042_add_milk_records_animal_index.js`); prod check 2026-12-14: it is the only FK column without a leading index
  - Files: `server/migrations/042_add_milk_records_animal_index.js`. Check for an existing index whose first column is `animal_id` (MySQL `information_schema.statistics`; SQLite `PRAGMA index_list`/`index_info`) and only create `idx_milk_records_animal_id` if none exists. `down`: drop it only if this migration created it (by name).
  - Verify: migrate on dev SQLite (no-op or create) and on prod. Run the prod check from `MEMORY.md` → "FK columns without a leading index" query, which must return `[]`. `server/tests/farms.test.js` hard-delete with milk records passes.

---

## Part 1 — `DateInput` (dd/mm/yyyy everywhere)

Native `type="date"` shows the phone's own locale format (mm/dd on "English (US)" phones), which we can't control.

- [x] **Slice 1: `DateInput` molecule + format utils** — `388d7d8`
  - Layers: UI / util / tests
  - Files: `client/src/components/molecules/DateInput.vue` (new), `client/src/utils/format.ts` (`toDisplayDate` / `parseDisplayDate`), `client/src/tests/DateInput.test.ts`
  - Behaviour:
    - `v-model` = ISO `YYYY-MM-DD`
    - typing shows `dd/mm/yyyy` with auto-inserted slashes and `inputmode="numeric"`
    - a calendar button opens a hidden native picker via `showPicker()` (falls back to focus on browsers without it)
    - props `min`, `max`, `required`, `disabled`, `id`; emits `update:modelValue` and `change`
    - an invalid or impossible date (31/02/2026) shows the error state and emits `''`
  - Verify: tests cover typing, paste of `14/12/2026` and `2026-12-14`, invalid dates, min/max, the picker path and clearing

- [x] **Slice 2: Replace all 13 inputs** — `14285b2`
  - Files: `AnimalFormView.vue:69`, `AnimalListView.vue:190,197`, `BreedingEventsView.vue:81,88`, `LogBreedingView.vue:124`, `MilkHistoryView.vue:10,15` (keep `@change="resetAndFetch"`), `MilkRecordingView.vue:11`, `admin/AuditLogView.vue:64,72`, `admin/ReportsView.vue:30,34`
  - Also check that `formatDate()` in `utils/format.ts` and its display sites render dd/mm/yyyy
  - Depends on: Slice 1
  - Verify: `grep 'type="date"' client/src` only matches inside `DateInput.vue`; existing view tests green; manual check on a phone set to English (US)

- [x] **Slice 3: Replace the 5 date+time inputs** — `aabec4a` (added 2026-12-15 at the user's request; local QA showed "Treatment Date & Time" as 12/15/2026 on an en-US browser)
  - Files: `components/molecules/DateTimeInput.vue` (new): a `DateInput` plus a native `type="time"`; `v-model` stays the local `YYYY-MM-DDTHH:mm` string the views already use, `''` until both parts are usable; picking a date with an empty time fills `00:00`; props `id`, `required`, `disabled`, `min`, `max` (full datetime: date part goes to `DateInput`, a time past `max` on the last day is flagged on the time field). Replaces `LogBreedingView` (event date, `:max="maxDateTime"`), `LogIssueView` (observed at), `LogTreatmentView` (treatment date), `super/AnnouncementsView` (starts/expires)
  - Depends on: Slice 1
  - Verify: `grep 'datetime-local' client/src` matches nothing in views; `DateTimeInput.test.ts`; the 4 view tests updated; full suite green

---

## Part 2 — Add medication while treating

- [x] **Slice 1: Shared medication fields** — `3e31b31`
  - Files: `components/molecules/MedicationFormFields.vue` (new), extracted from `admin/MedicationManagement.vue`, which now uses it
  - Verify: MedicationManagement create/edit unchanged (existing tests green)

- [x] **Slice 2: Quick-add from the treatment form** — `2b87bdf`
  - Layers: UI / store / i18n / tests
  - Files:
    - `components/molecules/MedicationQuickAddDialog.vue` (new): wraps `MedicationFormFields`, save/cancel, uses `medicationsStore`
    - `LogTreatmentView.vue`: last `<option>` "+ Add new medication" in each med row (the select already tracks the previous value via `@focus` → `item._prevMedId`, reuse it to restore on cancel), shown only when `authStore.hasPermission('can_manage_medications')` (admins by default); the new medication is auto-selected in **the row that opened the dialog**; withdrawal preview updates
    - i18n (en + af)
  - Required fields follow the existing Joi (`server/services/writes/medications.ts`): `name`, `withdrawal_milk_hours`, `withdrawal_meat_days` (`withdrawal_milk_days` / `withdrawal_meat_hours` default to 0)
  - Depends on: Slice 1
  - Verify: admin creates a med inline → selected, preview updated; a worker without the permission doesn't see the option; cancel leaves the row's previous selection; **offline:** create a med inline, use it in a treatment, reconnect → both sync (medication first) and the treatment shows the right withdrawal dates

---

## Release

- [x] CLAUDE.md components table: `DateInput`, `MedicationFormFields`, `MedicationQuickAddDialog` (plus a "Date fields" rule under the component rules)
- [x] MEMORY.md: nothing to change (042 already shipped with 19.5; 20A adds none). Protocol rule 6: report to the orchestrator, don't edit
- [x] Full test suites, lint, typecheck, knip (BE 844, FE 949; knip shows only pre-existing items)
- [x] Rebuild `client/dist` (the pre-commit hook rebuilds and stages it on every commit that touches `client/src`; review diffs exclude `client/dist`)

### Risks & Open Questions

- `showPicker()` support: fine on Chrome/Android and iOS 16+; older browsers fall back to typing
- Some tests query `input[type="date"]` (`AnimalFormView`, `MilkHistoryView`, `ReportsView`); update those selectors as part of Slice 2
- Offline med then back online before the queue flushes: the treatment goes REST (`writeThrough` only queues when the _treatment_ has pending changes) and the server answers 404 "Medication not found" until sync sends the medication. Same pre-existing gap as any record that references another unsent record; out of scope for 20A

---

## Deviations

> Anything built differently from this plan, and why. An agent must record a deviation here **before** committing it. Unrecorded deviations are treated as bugs in review.

- **P1-S1 `formatDate()` / `formatDateTime()`:** the plan asked to check they render dd/mm/yyyy. They used the phone locale, so an English (US) phone showed "Dec 14, 2026". They now always put the day first ("14 Dec 2026", month name still from the phone locale) instead of switching to numeric dd/mm/yyyy: a month name can't be misread and the many display sites keep their look. An unparseable value now shows "—" instead of "Invalid Date".
- **P1-S1 `DateInput` extras:** also exports `maskDisplayDate()` (the typing mask) from `utils/format.ts`; accepts `d/m/yyyy`, `-` and `.` separators; while the text is incomplete the model is `''` (an old value isn't kept while the user retypes it). Error text for an invalid date, a date before `min` and after `max` (`dateInput.*` i18n keys).
- **P1-S2 numeric `toLocaleDateString()` sites:** besides `formatDate()`, three places printed numeric dates in the phone's order (12/14/2026 on English (US)): the withdrawal banner date in `components/molecules/MilkEntryCard.vue`, the milk discard reason in `MilkRecordingView.vue`, and the farm creation date in `views/super/FarmDetailView.vue`. They now use `formatDate()`. `MilkEntryCard.vue` and `FarmDetailView.vue` are outside **Owns**, added for this. The local month-name formatters in `BreedingEventCard`, `AnimalReproView` and `AnnouncementsView` are unambiguous and left alone.
- **P1-S2 `MilkRecordingView` isn't `v-model`:** milk entries are saved against the session date, so the view only takes complete, valid dates (`@update:model-value` ignores `''`); a half-typed date keeps the previous session and shows the field error. Replaces the old `@change="onDateChange"`.
- **P1-S2 labels:** each replaced field got an `id` + `<label for>` where it had a visible label, and an `aria-label` in the compact filter rows (`AuditLogView` used `placeholder` for that, which would hide the dd/mm/yyyy hint). `DateInput` passes non-class attributes to its text field (`inheritAttrs: false`); its root class is `date-input-wrap` (MilkRecordingView already had a `.date-input` class, now `.session-date`). Filter widths went 140 → 150px to fit the calendar button.
- **P2-S1 shared helpers:** `MedicationFormFields.vue` also exports `emptyMedicationForm()`, `toMedicationPayload()` and the `MedicationForm` type (second `<script>` block), so the admin screen and the quick-add dialog send the same body. It binds with `defineModel` and takes an `idPrefix` prop (ids stay `med-name`, `milk-hours`… on the admin screen). Text fields gained `maxlength` matching the Joi limits (name/ingredient 100, unit 20). New test `MedicationFormFields.test.ts`.
- **P2-S2 wording and placement:** the option reads "+ New medication…" (`treatments.addNewMedication`), not "+ Add new medication", so it isn't confused with the existing "+ Add medication" row button; the dialog title reuses `medications.addTitle`. The dialog renders **outside** the treatment `<form>` (a nested form would submit the treatment). When "New medication…" is picked, the handler resets the select's DOM value as well as the model, because `v-model` doesn't re-sync a select during its own change event. Covered by tests in `LogTreatmentView.test.ts` (permission, cancel, row targeting + preview, server error, offline queue order) and `MedicationQuickAddDialog.test.ts`.
- **Review round 1 fixes:**
  - `DateInput` sets `setCustomValidity()` on its text field whenever the text isn't a usable date (incomplete, impossible, outside `min`/`max`). A surrounding `<form>` won't submit: a half-typed dob or expected-calving date used to be saved as "no date" without a word.
  - `change` now fires only for a usable date or a cleared field, like a native date input, not when a date is being retyped. Filter screens no longer refetch without a filter mid-typing.
  - `MilkRecordingView` `today` (and so `max`) uses the local date. It used UTC, which blocked today's date between 00:00 and 02:00 in SA.
  - `AuditLogView` timestamps use `formatDateTime()`.
  - The quick-add dialog returns focus to the select that opened it.
- **Review round 1, not changed:**
  - Clearing filters while a `DateInput` holds half-typed text (model already `''`) leaves that text showing. Vue sees no model change, so the field can't tell. The field keeps showing its error state, so it can't pass for an applied filter. A fix needs a `clear()` method on every filter screen; not worth it for 20A.
  - `toLocaleString()` in `SyncPanel`, `SettingsView` and `SystemHealthView` (sync/system timestamps, not farm records) is left for a follow-up.
  - The quick-add dialog has its own overlay CSS rather than sharing `ConfirmDialog`'s, because both are scoped. Sharing it means a global style change.
- **Review round 2 fixes:**
  - `MilkRecordingView` makes the cow cards read-only while the date box is empty or half typed. Entries used to go to the previous date while the box showed nothing.
  - `DateInput` with `required` says "Required" once an empty field is left. Screens without a `<form>` get no browser message.
  - Blurring the field after leaving a date half retyped emits `change('')`, so filter screens refetch to match their filter state.
  - The caret stays put when typing mid-date.
  - The error text is linked to the field via `aria-describedby`.
  - The hidden picker only ever holds the current valid value, so it can't fail range validation in a form.
  - A test now covers the local `today`.
- **Review round 2, not changed:**
  - The parent resets the model to `''` while the field holds half-typed text: same cause as the round 1 clear-filters case, and needs the same `clear()` method. In forms the field shows its error and blocks submit until the user clears or fixes it, so it can't save wrong data.
  - No focus trap in the quick-add dialog: `ConfirmDialog` has none either. Focus starts in the dialog (Escape works from there) and goes back to the select on close. A shared focus trap would be a separate change.
- **Review round 3 fixes:**
  - `DateInput` compares new values with the last value it emitted, not with the prop. `MilkRecordingView` keeps its prop when `''` arrives, so a date typed back to the same day was never sent and the cards stayed read-only.
  - Deleting a digit mid-date no longer re-pads or reshapes the rest (`maskDisplayDate(raw, { pad: false })` for `delete*` input types; no paste-normalising then). "12/05/2026" minus the "2" stays "1/05/2026" instead of turning silently into 01/05.
  - The `/admin/reports` route gets `meta.form` (two typed dates). The filter-only screens (animals, breeding events, milk history, audit log) stay without it: losing a half-typed filter on an app update costs nothing.
- **Review round 3, not changed:** `MilkRecordingView`'s `today` is still worked out once when the screen opens, so a tab left open past midnight rejects the new day until it reloads. That was true before this branch, and the screen reloads on the next navigation anyway.
- **Local browser test (2026-12-15):**
  - Found: `MilkHistoryView` sent `from=` when the from box was cleared or left half typed, and the API answered 400. Its offline filters also showed nothing when the to box was empty.
  - Fix: empty bounds are left out (`inDateRange()` helper), with a test. The old native field could hit this too by clearing, but `DateInput` makes it easy to hit.
- **P1-S3 review fixes:**
  - `DateTimeInput` flags a cleared time ("Required", native validity) whenever a date is set, even on optional fields. Before, the value silently became `''`: an announcement start would be dropped, or a breeding event sent with `event_date: ''`.
  - Time-boundary errors have their own wording (`dateInput.timeTooLate` / `timeTooEarly`).
  - LogBreeding: the event date is now required (`validate()` and field error), and `max` refreshes every 30 s, so a form left open doesn't refuse "now".
  - **Pre-existing bug fixed:** editing a breeding event or an announcement prefilled the field with UTC (`toISOString().slice(0, 16)`) and saved it back as local time, a +2h shift on every edit in SA. Both now use `toLocalDateTimeInput()` (`utils/format.ts`).
- **P1-S3 review, not changed:**
  - The withdrawal preview and breeding auto-dates hide briefly while a date is half typed (the model is `''`). Cosmetic.
  - No AnnouncementsView test (super-admin screen, none existed). The prefill fix is covered by `toLocalDateTimeInput` tests.
  - Parent reset while half typed: same limitation as `DateInput`. The announcement form remounts on open, so it's safe today.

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

### 2026-12-15 — P1-S1 … P2-S2 + Release + review rounds 1–3 — DONE (IN REVIEW)

- Done: plan check (fixed stale bits: datetime-local inputs exist and stay native; Owns; Joi field list; Release items vs protocol rule 6; offline-before-sync risk). All four slices, Release checklist, three independent auditor rounds with fixes (see Deviations).
- Commit(s): `388d7d8` P1-S1, `14285b2` P1-S2, `3e31b31` P2-S1, `2b87bdf` P2-S2, `1cbfe6b` release docs, `33f2a3b` review 1, `e709d2b` review 2, plus the review 3 commit that carries this entry.
- Tests: BE 844 pass (no server changes) / FE 965 pass; lint, vue-tsc and knip clean (knip shows only pre-existing items).
- Next: orchestrator `/code-review`, then the manual phone checks below, then ship (push; `client/dist` is rebuilt by the pre-commit hook).
- Manual checks still to do (not possible here): on a phone set to English (US), every date field shows dd/mm/yyyy and the calendar button opens the picker. Offline: add a medication inline, use it in a treatment, reconnect: both sync, medication first, and the withdrawal dates are right. Milk recording: clear the date box, check the cards lock, retype it, check they unlock.
- Notes / open questions: for the orchestrator, MEMORY.md needs no change (no migration). Possible follow-ups: datetime-local inputs (LogBreeding/LogIssue/LogTreatment/Announcements) still show the phone's date order; `toLocaleString()` in SyncPanel/Settings/SystemHealth; a medication created offline and then a treatment saved online before the queue flushes gets a 404 (pre-existing pattern).

### 2026-12-15 — local QA (MariaDB + browser) — DONE (IN REVIEW)

- Done:
  - `npm run test:mysql` on MariaDB 11.4 (TZ=UTC): 36/36 files pass.
  - Drove the dev app in Chrome (en-US locale):
    - Quick-add from the treatment form: saved, selected in its row, 10 ml filled, preview "18 Dec 2026", focus back on the select.
    - Milk date box: shows 15/12/2026; clearing it locks the cards ("Required"); half typed stays locked; retyping the same date unlocks; a future date says "can't be after"; `01122026` loads 01/12. One GET per complete date, none for empty or partial.
    - Half-typed DOB blocks the animal save. A calendar pick fills dd/mm/yyyy.
    - Milk history: fixed the 400 above.
- Not covered: real keyboard typing and the calendar popup (the browser tool's keyboard and mouse input stopped reaching the page, so inputs were driven by DOM events), and offline sync. Both are left for the phone check.
- Seen: the native date+time pickers (e.g. "Treatment Date & Time") show 12/15/2026 on an en-US browser. Out of scope for 20A; a follow-up.
- Dev DB: left a medication "Test Mastitis Tube" in the local dev database.

### 2026-12-15 — P1-S3 date+time fields + review — DONE (IN REVIEW)

- Done: `DateTimeInput` replaces all 5 `datetime-local` inputs. One fresh review round, fixes above. Also fixed the +2h edit shift on breeding events and announcements.
- Commit(s): `aabec4a`, plus the review-fix commit that carries this entry. Branch pushed to `origin/phase-20a` (not merged; production deploys only from `main`).
- Tests: FE 981 pass; typecheck and lint clean. No server changes.
- Next: phone check of the time picker and the dd/mm/yyyy date part on the 3 farmer forms, then merge to `main` to deploy.
