# Phase 29: Usable Milk: Calf Milk After Calving, Corrected Totals, Milk Taken Out

> Status: AUDITED 2026-12-23 against `origin/main` 3ef92eb4 (see Audit outcome). Part A DEPLOYED 2026-12-23 (main 18660417). Part B DEPLOYED 2026-12-24 (main 779aba96). COMPLETE.
> Two parts that ship separately: **Part A** (calf milk + corrected totals), then **Part B** (milk taken out).

## Why

The user (2026-12-18) wants the litres shown as production to be the litres that can really be used or sold:

1. For 5 days after calving a cow's milk goes to her calf, but the milk screen says nothing about it and the milk counts as production. Often the milk is already used from day 4, so the app must **advise, never decide**: the worker chooses.
2. **Found in the code:** milk discarded for a medicine withdrawal is flagged, but its litres still count in every total (milk screen footer, dashboard KPIs, monthly trend, revenue, production report).
3. After milking, some production milk is taken for the bigger calves. It is never sold, belongs to no single cow, and can't be recorded.

## What changes for the farmer

**Two totals, the same names everywhere**

| Name | Formula | Used for |
|---|---|---|
| **Milk given** (Melk gegee) | every litre recorded per cow | how good a cow is: top/bottom producers, litres per cow per day, herd-list yield filter |
| **Usable milk** (Bruikbare melk) | given − withdrawal − calf − taken out | milk screen, KPIs, monthly trend, revenue, production report |

**Part A**
- Milk screen: a cow that calved shows "Calved 16/12, day 3 of 5: milk is for the calf" in its own colour (not the red withdrawal one) with two buttons: **Calf** (Kalfie) and **Use** (Gebruik).
- Calf is preselected. Once someone picks Use, the next milkings of that cow start on Use. The choice can be changed at any time, like the litres.
- On medicine withdrawal the withdrawal banner shows alone, without buttons: that milk can never be used.
- Calf milk leaves the usable total and goes on the discarded milk report with the reason "Calf".
- Past totals drop, because old withdrawal milk leaves them too (the user agreed).

**Part B**
- A bar at the top of the milk screen for the chosen date and session: "Milk taken out: 35 L (2)". It opens to a list with add, edit and delete: litres, reason, optional note.
- Reasons: **Bigger calves**, **Household use**, **Spilled or spoiled**, **Other** (note required).
- Footer: `8 of 10 recorded` / `Given 420 L • Withdrawal 12 L • Calf 18 L • Taken out 35 L • Usable 355 L`.
- The discarded milk report becomes **Discarded and Used Milk**: withdrawal, calf and taken out, each with a subtotal.

## Decisions (user, 2026-12-18)

1. Nothing pressed = Calf; the app remembers the cow's last choice.
2. Withdrawal and calf milk leave the production totals and the production report; both are on the discarded milk report.
3. Cow productivity counts all milk given. The two totals must never be confused: always label them.
4. The calving day is day 1, so calving on the 16th means the 20th is the last day.
5. Fixed 5 days, no setting.
6. A milking can't be split between calf and tank.
7. Reasons, the report rename and "recorder or admin may edit/delete" as above.

Never call milk taken out "withdrawal" or "onttrekking": the app uses those words for medicine. Use "Milk taken out" / "Melk uitgehaal".

## Facts checked against the code (2026-12-18)

Checked on `1469c31f`; the milk screen and store on `origin/main` `dfd56d5a`, which already has 26.2. **Build from `origin/main`**: the shared folder was behind it.

**Milk records**
- `server/services/writes/milkRecords.ts`: `applyWithdrawalFlag()` returns early when `milk_discarded` is already true, else finds a running treatment and sets `milk_discarded` + `discard_reason`. `create` judges at `captured_at`, `update` at `created_at` and only when the patch has `milk_discarded: false`. `updateSchema` is a patch; only a `sample_number`-only patch skips the owner check.
- `client/src/stores/milkRecords.ts`: `SaveFields` (litres, sampleNumber), `SaveContext` (discarded, discardReason), `PendingSave` with `litresDirty`/`sampleDirty`, `withPending()`, `autoSave()`, `_write()`. Every litres save resends the discard flag. A sample number without litres is an unsaved draft. `refreshFromPhone`, `mergeRows`, `inFlight` and `unsaved` protect typed values: don't bypass them.
- `MilkRecordingView.vue`: `isOnWithdrawal()`, `saveContext()`, `summary` (sums all litres, counts discarded cows). `MilkEntryCard.vue` has the banner.

**Calving date**
- `GET /api/animals` adds `last_calving_date` with a subquery (`LAST_CALVING_SQL`, calving + lambing, `server/routes/animals.ts:66`), but needs `can_manage_animals`. Sync pull sends plain `animals` rows to every user, without it. Breeding events are pulled only with `can_log_breeding`. So a worker with only `can_record_milk` has no calving date on the phone.
- It is used by `AnimalListView.vue:394` and `BreedingHubView.vue:110` (ready to breed) and the `dim_*`/`calving_*` filters.
- `breedingEvents.ts` (write service): `applyStatusTransition()` runs on create, and on update only when `event_type` changes; `remove()` doesn't touch the animal. Client mirror: `applyEventLocally()`.
- `assertNotStale()` compares the **whole row's** `updated_at`: a needless bump of an animal turns another phone's unsent edit into a conflict.
- Farm dates: `farmClock(date).date`/`addDays` (server), `farmDate`/`addDays` (client `utils/farmTime.ts`).

**Places that sum litres** (complete list)

| Where | Today | Becomes |
|---|---|---|
| `analytics/kpi.ts` `litres_today`, `litres_7day_avg` | all | usable |
| `analytics/financial.ts` milk-trends `total_litres` (also feeds the revenue chart) | all | usable |
| milk-trends `avg_per_cow`, litres-per-cow, top/bottom producers | all | given (unchanged) |
| `animals.ts` yield filter | all | given (unchanged) |
| `analytics/financial.ts` wasted-milk | discarded | split by kind |
| `milkRecords.ts` `/summary` | total + discarded | existing fields kept, split + usable added |
| `reports/production.ts` milk production | all | usable |
| `reports/production.ts` discarded milk | discarded | sections with subtotals |
| `MilkRecordingView.vue` footer | all | given, split, usable |
| `MilkHistoryView.vue` `pageLitres` | all on the page | given, labelled so |

**Reports and sync**
- `generateReport()` (`reports/shared.ts`) and `reportService.ts` (`drawPdfTable`, `createExcelReport`) take one `summaryRow`.
- A synced entity needs: a write service, a line in `SYNC_ENTITIES`, a Dexie table, `PULL_TABLES` in `syncManager.ts`. `pullWindow` pruning is generic. Dexie is at v15 and its v15 upgrade shows the pattern (older versions must not declare the new table; the next pull is a full one).
- Farm delete (`farms.ts` ~:540), both exports (`farms.ts` ~:162, `export.ts`) and `architecture.test.ts` list tables by hand.
- Latest migration 050 (2026-12-23). This phase uses 051 and 052 (see Audit outcome). The milk sessions now include `late_morning`: the plan check must re-check this plan against that.

## Contract (fixed: slices build against this)

### A. `milk_records.milk_use` (migration 051)
- Nullable string(20):

| `milk_use` | Meaning | `milk_discarded` |
|---|---|---|
| `NULL` | normal milk | false |
| `'used'` | calved recently, worker chose Use | false |
| `'calf'` | went to the calf | true |
| `'withdrawal'` | medicine withdrawal | true |

- **Invariant, kept by the write service only:** `milk_discarded` is true exactly when `milk_use` is `calf` or `withdrawal`. So usable = `milk_discarded = false` in every query. Backfill: discarded rows → `'withdrawal'`.
- Input rules (create, update, sync push), in this order:
  1. `milk_use` sent: it sets `milk_discarded`, whatever was sent for that.
  2. `milk_use` not sent (older app still on phones): `milk_discarded: true` → `withdrawal`. `false` → keep `calf`/`used` on an existing record (an old app resends `false` with every litres edit and can't mean "not for the calf"), else `NULL`.
  3. **Withdrawal wins:** the withdrawal check runs for every result except `withdrawal`, so also for `calf`. A running one sets `withdrawal` + the reason. Same moments as today (`captured_at` / `created_at`).
- `calf`: `discard_reason = NULL`; screens and reports translate `milk_use`. Leaving `withdrawal` clears the old reason.
- The server does **not** check the 5 days: the calving may sync later or be corrected. The choice is the worker's.
- A patch with only `milk_use` follows the litres rule: the recorder or an admin.

### A. `animals.last_calving_date` (migration 051)
- Nullable DATE, farm-local day of the latest `calving`/`lambing`. A real column, so every phone gets it through the normal animals pull, offline too.
- `refreshLastCalving(ctx, animalId, now)` in the breeding write service: recomputes the latest birth event and updates the animal **only if the date changed** (with `updated_at`, audited). Called by create, update (when `event_type` or `event_date` changed, from or to a birth type) and remove. A backfilled older calving changes nothing.
- Backfill in JS with the farm date (MySQL gives Dates, SQLite strings). Bump `updated_at` only for calvings in the last 14 days, so phones pull those and no other unsent edit becomes a conflict.
- Not accepted from input: animal create/update must ignore or strip it, also for cached full rows.
- `GET /api/animals` returns the column instead of the subquery alias. The date filters may keep their SQL.
- Client `applyEventLocally()` sets it at once for a birth event newer than the stored one; an offline edit/delete of a calving recomputes from cached events.

### A. The 5 days: `client/src/utils/calfMilk.ts` (pure functions)
- `CALF_MILK_DAYS = 5`. `calfMilkDay(lastCalving, recordingDate)` → 1..5 or `null`; before the calving = `null`. It uses the **session's date**, not today.
- `defaultMilkUse({ day, history })` → `'calf'` or `'used'`: the newest record of this cow since the calving day with `milk_use` `calf`/`used`, before the session being recorded (date, then morning < afternoon < evening), decides; none → `calf`. `NULL` rows never count: milk recorded before the calving was logged was not a choice.
- History comes from Dexie `milkRecords` (one read for the cows inside the window, refreshed on session change, `milkVersion` and after a save) + records on screen.

### A. Milk screen
- `MilkEntryCard`: props `calfDay`, `calvedOn`, `milkUse`; emits `update-use`. Banner + two toggle buttons (`aria-pressed`, at least 44 px high, shared `.chip` style). Hidden when on withdrawal; disabled when `readonly`.
- The buttons show the **record's** state once litres are saved (`NULL` shows as Use), else the draft choice, else the default. Opening a session never changes a saved record.
- Store: `SaveFields.milkUse`, `PendingSave.milkUse` + `useDirty`. A choice without litres is a draft, like a sample number, and goes with the litres create. On a saved record it sends only `milk_use`. A litres edit of a saved record keeps its choice.
- `saveContext()`: withdrawal → `withdrawal`; inside the window → draft or default; else `NULL`.
- Sheep: the same rule works for lambing with no extra text or work.

### A. Totals and reports
- `server/helpers/usableMilk.ts`: the one place that defines usable and split sums (`CASE` on `milk_discarded`/`milk_use`). Analytics, summary and reports use it.
- `/milk-records/summary`: adds `withdrawal`, `calf`, `usable` per session and day. `total` (= given) and `discarded` stay.
- `milk-trends`: `total_litres` = usable, adds `given_litres`; `avg_per_cow` from given.
- `wasted-milk`: months get `withdrawal_litres`, `calf_litres`; `discarded_litres`/`total_discarded` stay the sum. The chart is stacked and named "Milk not sold" (Melk nie verkoop nie).
- `generateReport` accepts `summaryRows` (array) next to `summaryRow`, and section heading rows, in PDF and Excel. Other reports stay byte-for-byte the same in content.
- Production report: only usable milkings; headers "Usable Litres", "Avg Usable / Day".
- Discarded report: slug and URL stay `discarded-milk`; title "Discarded and Used Milk"; sections Medicine withdrawal and Calf, each with a subtotal, then TOTAL.

### B. `milk_taken_out` (migration 052), entity `milkTakenOut`
- Columns: `id`, `farm_id`, `recording_date` DATE, `session`, `litres` decimal(7,2), `reason` string(20), `note` string(255) null, `recorded_by`, `created_at`, `updated_at`. Index (`farm_id`, `recording_date`), (`farm_id`, `updated_at`). Match the column types of `milk_records`.
- Write service `milkTakenOut.ts`: litres > 0 and ≤ 9999.99; `reason` in `calves | household | spoiled | other`; `other` needs a note (also checked on update against the merged row). `can_record_milk`; update/delete by recorder or admin. Date and session can't change (delete and add again). Hard delete + tombstone. Audit type `milk_taken_out`. `pullWindow` 90 days, like milk records. Client uuid, idempotent.
- No unique rule: several per session are normal. The list shows who added each one, so two workers see a double entry.
- Routes `/api/milk-taken-out`: `GET ?date&session` or `?from&to` (+ `recorded_by_name`), `POST`, `PUT /:id`, `DELETE /:id`, all `can_record_milk`.
- More taken out than usable: warn on screen, still save (other workers' cows may not have synced).

### B. Client
- Dexie v16 + `PULL_TABLES`; store `milkTakenOut.ts` through `writeThrough`; reads show the phone's data first (`readLocalFirst`, as 26.2 does for the session).
- `organisms/MilkTakenOut.vue`: the bar, list and form (inline, saved with a button, no auto-save). Delete through `ConfirmDialog`. Read-only under the same rule as the cards (`offlineUnavailable`, empty date). Hint: "Only milk taken from the usable milk. Don't add calf or withdrawal milk again."
- Unsaved typing must survive a sync refresh and must never be saved to another date or session than the one it was typed for.

### B. Totals
- Usable subtracts taken out in KPIs, milk-trends (a month with only taken-out rows still shows), `/summary` (`taken_out`) and the footer. Never clamp a negative total: show it, with the warning.
- Production report: after the cow total, "Milk taken out" and "USABLE TOTAL" lines.
- Discarded report: third section, rows with tag "—", reason + note, a subtotal per reason. `wasted-milk` gets `taken_out_litres` and the chart a third colour.

## Audit outcome (2026-12-23, against `origin/main` 3ef92eb4)

These override the Contract and Slices below where they differ.

1. **Migrations renumbered: 051 (Part A) and 052 (Part B).** Prod ran 049 and 050 already; knex would run a lower pending number (tested), but apply order = file order is clearer.
2. **Any milker may change `milk_use`** (like `sample_number`): a patch with only `milk_use` and/or `sample_number` skips the owner check. Litres and delete stay with the recorder or an admin. (User, 2026-12-23.)
3. **`discardForWithdrawal()`** (Phase 27/28, used by `treatments.edit()` → `update()`/`updateBatch()`, and `recalcWithdrawals()` for a medicine change) also converts `calf` rows to `withdrawal` (reason set, audited), but returns only rows that were usable before: calf milk was already out of the usable total, so it is not counted as "newly discarded". (User, 2026-12-23.)
4. On update the withdrawal check also runs when `milk_use` is in the patch (not only `milk_discarded: false`): a late withdrawal answer on the device can't make calf/used milk usable.
5. Session order for `defaultMilkUse`: `morning < late_morning < afternoon < evening` (`DERIVED_SESSIONS`).
6. `refreshLastCalving()` joins the animal update of `applyStatusTransition()` when both change: one `updated_at`, one audit row.
7. Animal writes already strip unknown keys (`validate()` uses `stripUnknown`): `last_calving_date` from input only needs a test.
8. Seeds and harness data write calvings and discarded milk directly: `seeds/001,003,004`, `scripts/demo_farm_seed.js`, `scripts/sheep_*seed.js`, `e2e/seed.js` must set `last_calving_date` and `milk_use`, or dev/demo/harness data breaks the invariant.
9. Missed total: the Milk Samples report sums litres; it stays **given** (lab sheet). `/milk-records/summary` has no screen using it; the new fields are still added (API users).
10. Known, not changed: the milk screen judges withdrawal at **now**, the calf day at the **session's date**; the server re-judges withdrawal at capture time.
11. Live Angora (read-only, 2026-12-23): 99 milk records (760.7 L, 17-18 Dec only, farm not recording since), 0 discarded, so past totals do not drop; 0 calvings in the last 6 days, 5 in 15 days, 583 animals with a calving.
12. Phase 26.3 and 25 are on `main`: the clashes with them are gone. Harness: `--slice 29` (`e2e/slice29.js`).

## Agent Protocol (read first)

1. **Claim** a slice: status `IN PROGRESS (<agent/session>)` on the board before touching code.
2. Work in a worktree from `origin/main`. Read Contract and Facts; re-check line numbers.
3. **Work only in the slice's Owns list.** Need another file? Stop and note it in the Progress Log.
4. **Tick each step** as it's done.
5. **Run the Verify commands.** All must pass.
6. **Commit only owned paths** (`git add <paths>`, never `-A`). Don't skip hooks.
7. **Mark DONE (`<sha>`)** + one Progress Log line.

**Never touch:** migrations 001-050, `offlineWrite.ts`, `offlineRead.ts`, `public/sw-custom.js`, `dev.sqlite3`.

**Clashes with other plans**
- **Phase 26.3** owns `stores/breedingEvents.ts` and `MilkHistoryView.vue`: A3 and A4 start after 26.3 is on `main`.
- **Phase 25** edits `writes/breedingEvents.ts`: not at the same time as A1.
- **Phase 28 B1** (and 27 A) adds `discardForWithdrawal()` to `writes/milkRecords.ts`: not at the same time as A1. Whichever goes second must make it set `milk_use = 'withdrawal'` and also convert `calf` rows, or the invariant breaks.

## Progress Board

| Slice | What | Depends on | Can run alongside | Status |
|---|---|---|---|---|
| A1 | Server: `milk_use`, `last_calving_date` | — | — | DONE |
| A2 | Server: totals + reports | A1 | A3 | DONE |
| A3 | Client: calf banner, choice, footer | A1, 26.3 | A2 | DONE |
| A4 | Client: history, analytics, report names | A2, A3 | — | DONE |
| A5 | Part A: docs, gate, review, ship | A1-A4 | — | DONE |
| B1 | Server: milk taken out + totals + reports | A5 | — | DONE (`3bce128d`) |
| B2 | Client: bar, offline, footer, chart | B1 | — | DONE (`5f4bb881`) |
| B3 | Part B: docs, gate, review, ship | B2 | — | DONE (`779aba96`) |

## Slices

### A1: Server: milk use and calving date
**Owns:** `server/migrations/051_milk_use_and_last_calving.js` (new), `server/services/writes/milkRecords.ts`, `server/services/writes/breedingEvents.ts`, `server/services/writes/animals.ts` (strip only), `server/routes/animals.ts` (alias only), `server/tests/{milkRecords,breedingEvents,animals,sync}.test.ts`, `server/tests/migration051.test.ts` (new)
- [x] Migration, idempotent, with `down`; both backfills
- [x] `milk_use` input rules; withdrawal wins
- [x] `refreshLastCalving()` on create, update, remove
- [x] Column replaces the alias in `GET /api/animals`
- [x] Tests, milk: each `milk_use` sets the flag; `calf`/`used` under withdrawal → `withdrawal`; old-app litres edit keeps `calf`; old-app create with `true` → `withdrawal`; leaving `withdrawal` clears the reason; other worker 403; the same through sync push
- [x] Tests, calving: 00:30 farm time gives the farm's day; older backfilled calving changes nothing; date edit, type edit and delete recompute; no `updated_at` bump when unchanged; a milk-only worker's pull has the date; client can't set it
- **Verify:** `npm test -- --testPathPatterns="milkRecords|breeding|animals|sync|architecture|migration051"` · `npm run test:mysql` · `npm run lint`
- **Commit:** `feat(29-A1): milk can go to the calf; animals keep their last calving date`

### A2: Server: totals and reports
**Owns:** `server/helpers/usableMilk.ts` (new), `server/routes/analytics/{kpi,financial}.ts`, `server/routes/milkRecords.ts` (`/summary`), `server/routes/reports/{shared,production}.ts`, `server/services/reportService.ts`, `server/tests/analytics/{kpi,financial}.test.ts`, `server/tests/reports.test.ts`, `server/tests/milkSummary.test.ts` (new)
- [x] Helper; every row of the "places that sum litres" table
- [x] `summaryRows` + section rows in PDF and Excel
- [x] Both reports
- [x] Tests: one shared data set (normal, used, calf, withdrawal): given = usable + calf + withdrawal in summary, trends and both reports; top producers still count calf milk; a cow with only calf milk is not on the production report; other reports unchanged; empty period text
- **Verify:** `npm test -- --testPathPatterns="analytics|reports|milkSummary"` · `npm run lint`
- **Commit:** `feat(29-A2): production totals count usable milk only`

### A3: Client: milk screen
**Owns:** `client/src/utils/calfMilk.ts` (new), `client/src/stores/milkRecords.ts`, `client/src/stores/breedingEvents.ts` (`applyEventLocally`, edit, delete), `client/src/components/molecules/MilkEntryCard.vue`, `client/src/views/MilkRecordingView.vue`, i18n `milkRecording.*` (en + af), their tests + `client/src/tests/calfMilk.test.ts` (new)
- [x] `calfMilk.ts`; store `milkUse`; banner + buttons; footer
- [x] `last_calving_date` set locally, offline too
- [x] Tests, rule: day 1 and 5 in, day 6 and the day before out; month and year change; older session date; remembered Use; `NULL` rows ignored; session order within a day
- [x] Tests, saving: choice before litres goes with the create; choice on a saved record sends only `milk_use`; litres edit keeps Use; opening a session saves nothing; withdrawal hides the buttons; withdrawal answer arriving late; offline create + change folds; a refresh during a pending choice doesn't undo it; clearing the litres box; 409 adopts the other worker's choice
- **Verify:** `cd client && npx vitest run src/tests/calfMilk.test.ts src/tests/MilkEntryCard.test.ts src/tests/MilkRecordingView.test.ts src/tests/MilkRecordingView.withdrawal.test.ts src/tests/milkRecords.store.test.ts` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(29-A3): milk screen advises calf milk for 5 days, the worker decides`

### A4: Client: history, analytics, reports
**Owns:** `client/src/components/molecules/MilkRecordCard.vue`, `client/src/views/MilkHistoryView.vue`, `client/src/views/AnalyticsView.vue`, `client/src/views/analytics/FinancialView.vue`, i18n `milkHistory.*`, `analytics.*`, `reports.types.*` (en + af), their tests
- [x] History: "Calf" badge apart from "Discarded"; the filter keeps finding both; page sum labelled "given"
- [x] KPI and revenue labelled usable; stacked "Milk not sold" chart; report name + description
- [x] Tests for each
- **Verify:** `cd client && npm run test:run` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(29-A4): calf milk and usable litres named in history, analytics and reports`

### A5: Ship Part A
**Owns:** `CLAUDE.md`, `PLAN.md`, this file, help text for the milk screen (en + af)
- [x] docs/reference (api.md, breeding.md, offline-sync.md; CLAUDE.md now points there): `milk_use` rules, `last_calving_date`, given and usable, changed endpoints
- [x] Full gate: `npm test`, client `test:run`, lint, typecheck, `npm run knip`, `npm run test:mysql`; `npm run build`, then `npm run test:weak-signal`
- [ ] Manual (dev, Afrikaans, phone width): log a calving as admin, record as a milk-only worker, online and offline, then sync; choose Use on day 4, day 5 starts on Use; a cow on withdrawal that calved; both reports as PDF and Excel add up with the footer
- [x] `/code-review` in a separate session, fix, rebuild `client/dist` (separate reviewer agent; fixes in 3a330621)
- [x] Deploy outside milking times; check that migration 051 ran. Tell the user that past totals dropped, and by how much (nothing dropped: 0 discarded on Angora)

### B1: Server: milk taken out
**Owns:** `server/migrations/052_create_milk_taken_out.js` (new), `server/services/writes/milkTakenOut.ts` (new), `server/services/writes/index.ts`, `server/routes/milkTakenOut.ts` (new), `server/app.ts` (mount), `server/routes/{farms,export}.ts`, `server/helpers/usableMilk.ts`, `server/routes/analytics/{kpi,financial}.ts`, `server/routes/milkRecords.ts` (`/summary`), `server/routes/reports/production.ts`, `server/tests/milkTakenOut.test.ts` (new), `architecture.test.ts` + existing tests of these files
- [x] Migration, service, routes, sync registry, farm delete, both exports
- [x] Usable subtracts taken out; both reports
- [x] Tests: validation incl. `other` without a note on create and update; recorder, other worker, admin; other farm 404; worker without permission 403 and no data in the pull; push create twice = one row; delete makes a tombstone; farm delete; month with only taken out; given − withdrawal − calf − taken out = usable in summary, trends and reports
- **Verify:** `npm test` · `npm run test:mysql` · `npm run lint`
- **Commit:** `feat(29-B1): milk taken out of production, per session with a reason`

### B2: Client: milk taken out
**Owns:** `client/src/db/indexedDB.ts`, `client/src/services/syncManager.ts` (`PULL_TABLES` only), `client/src/stores/milkTakenOut.ts` (new), `client/src/components/organisms/MilkTakenOut.vue` (new), `client/src/views/MilkRecordingView.vue`, `client/src/views/analytics/FinancialView.vue`, i18n `milkTakenOut.*`, `sync.entity.milkTakenOut`, `audit.entityTypes.milk_taken_out` (en + af), their tests + `MilkTakenOut.test.ts`, `milkTakenOut.store.test.ts` (new)
- [x] Dexie v16 (v15 schema without the new table); store; bar; footer; chart
- [x] Tests: upgrade from v15 keeps the queue and unsent milk; add, edit, delete online and offline; add then delete offline leaves nothing queued; switching session shows that session's rows; half-typed form during a sync or session switch; "more than usable" warning still saves; buttons hidden on another worker's entry; footer sum
- **Verify:** `cd client && npm run test:run` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(29-B2): record milk taken out on the milk screen`

### B3: Ship Part B
**Owns:** `CLAUDE.md`, `PLAN.md`, this file, help text (en + af)
- [x] docs/reference (api.md, offline-sync.md; CLAUDE.md now points there): endpoints, entity, Dexie v16
- [x] Full gate as in A5
- [ ] Manual (not done; slice 29 covers offline add, delete and totals): two phones add to the same session, one offline; footer, KPI, trend and both reports show the same usable total
- [x] Review (separate reviewer agent), fix, rebuild `client/dist`
- [x] Deploy outside milking times, check migration 052

## Risks

| Risk | Answer |
|---|---|
| Someone forgets to press Use, usable milk stays out of the total | The choice is remembered per cow, the footer shows calf litres apart, and it can be changed later |
| Same milk subtracted twice (bigger calves drink calf or withdrawal milk) | Hint in the form |
| Phones still on the old app after the deploy | Rule 2 of the input rules; old apps show calf milk as "Discarded" until they update |
| Calving logged days late | Saved records are not changed; the banner shows from then on and the worker can correct earlier milkings |

## Not in this phase

Splitting one milking, a setting for the number of days, milk taken from a cow on withdrawal, tank or sales readings.

## Progress Log

- 2026-12-18: plan written after discussion with the user; all decisions closed. Found that withdrawal milk counted in all totals, and that milk-only workers have no calving dates on their phones.
- 2026-12-23: audited against origin/main 3ef92eb4 (see Audit outcome); user approved: any milker may change `milk_use`, migrations 051/052, calf rows caught by a longer withdrawal are converted but not counted as newly discarded, Angora has recorded no milk since 18 Dec (no unsynced devices). A1-A4 built on branch `phase-29-usable-milk` (worktree), help text and docs done. Next: harness slice 29, full gate, review, ship.
- 2026-12-23: reviewer agent: withdrawal milk marked after it was saved could be set back to usable by a non-admin (open Calf/Use patch, or a litres edit sending `milk_use: null`); fixed with `keepWithdrawal` (admin only leaves withdrawal) and the screen sending the stored withdrawal back; slice 29 cleanup checks cows unchanged. Gate green: npm test 1371, test:mysql 61/61 files, client 1920, lint, both typechecks, prod-e2e 398/398 (slice 29: 25/25), update-from origin/main 40/40, weak-signal 136/136. Manual dev walk-through not done (covered by slice 29). Waiting for the user's OK to deploy.
- 2026-12-23: Part A deployed (push 3ef92eb4..18660417, CI run 51328293105 green). Live index-DmjLUHR3.js matches the build, /api/sync/health ok, migration 051 ran 12:11:54Z; Angora: 99 milk records, 0 discarded, `milk_use` NULL on all (correct), 583 animals got `last_calving_date`. Past totals unchanged. Part B waits for the user's go.
- 2026-12-24: Part B built (B1 3bce128d, B2 5f4bb881, B3 help/docs/slice 29). Reviewer agent: no blockers; fixed the taken-out form unmounting during a session reload (now readonly, and it holds the session clock), names missing after a pull (pull now sends `recorded_by_name`), a false clash on editing a device-only entry (6bd2d465). Left as is: slice cleanup leaves tombstones/audit rows (as other slices), a production report with only milk taken out says "No records", an ISO date-time is cut to its UTC day. Update test then found the v16 upgrade forced a full download, and until it finished the milk screen could not open without signal; fixed: v16 marks `milkTakenOut` fresh and the next pull asks for that table whole (`fresh=milkTakenOut`), no full download (1b91bfdd). Gate green: npm test 1394, test:mysql 62/62 files, client 1940, lint, both typechecks, prettier; prod-e2e 405/405 (one rerun had 404/405: an aborted health-issues read on the good-network baseline, unrelated; the rerun passed), update-from origin/main 40/40 (B kept 7/7 unsent changes, no full download), weak-signal 68/68. Manual walk-through not done. Waiting for the user's OK to deploy.
- 2026-12-24: origin/main moved (analytics herd fix 800f8fc6/09aec140); merged in (149e1bc2, kpi.ts keeps main's farm date and breeding-due count plus milk taken out), dist rebuilt. Harness fixes: seed herd total leaves sold out as the herd card now does (main's fix broke the Dashboard checks, 74242129); a request cut off by leaving a page no longer fails "baseline good" when its failure reports late (63c2fc78). On the merged build: npm test 1402, test:mysql 62/62, client 1944, lint, typechecks; prod-e2e 405/405, update-from origin/main 40/40 (7/7 unsent kept, no full download), weak-signal 68/68.
- 2026-12-24: Part B deployed (push 09aec140..779aba96, CI run 51424754381 green). Live index-CjSPLvXD.js matches the build, /api/sync/health 200, migration 052 ran; `milk_taken_out` exists (0 rows), Angora's 99 milk records unchanged. Phase 29 complete.
