# Phase 20E: Breeding fixes for backfilled events

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: NOT STARTED — audit 2026-12-15 (production read-only, ANGORA)
> **Build before 20D.** 20D moves the `/upcoming` logic into `breedingDueService.ts`. This plan fixes that logic first, so 20D moves the fixed version.
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first
> Siblings: [20B Melk](melk-calving-phase.md) · [20C Bulk treatment](bulk-treatment.md) · [20D Breeding alerts](breeding-push-alerts.md)

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                                   |
| ------------- | ------------------------------------------------------- |
| Status        | IN REVIEW                                               |
| Current slice | — (all slices, release checks and 2 review rounds done) |
| Branch        | `phase-20e` (not pushed)                                |
| Last commit   | review round 2 fixes                                    |
| Last updated  | 2026-12-16                                              |
| Blockers      | D2 gap (hand-set status) needs a user decision          |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Owns** (stage only these):

- `client/src/views/LogBreedingView.vue`
- `client/src/views/AnimalReproView.vue` (20D also owns it later: build 20E first)
- `client/src/components/molecules/BreedingEventCard.vue`
- `client/src/stores/breedingEvents.ts`
- `server/services/writes/breedingEvents.ts` (20D adds the mute reset later)
- `server/routes/breedingEvents.ts` (`GET /upcoming` only)
- `server/scripts/fixBreedingEventTz.ts` (new; compiled to `dist/scripts/`, which the deploy ships. Top-level `scripts/` is not in the deploy tarball)
- `server/helpers/breedingSchemas.ts` + `client/src/config/breedingEventTypes.ts` (Slice 7 clearing sets only)
- `client/src/i18n/{en,af}.json` (`breeding.*` keys only)
- tests:
  - `server/tests/breedingEvents.test.ts`
  - `server/tests/breedingBackfill.test.ts` (new: Slices 3–5, REST + sync push; `breedingEvents.test.ts` is already 683 lines)
  - `server/tests/breedingUpcoming.test.ts` (new, Slice 7)
  - `server/tests/fixBreedingEventTz.test.ts` (new, Slice 2)
  - `server/tests/clientParity.test.ts` (Slice 7 clearing sets)
  - `client/src/tests/{LogBreedingView,AnimalReproView,BreedingEventCard,breedingEvents.store}.test.ts`
- `CLAUDE.md` (breeding notes only)
- this plan file

**Never touch:** another plan's files, `server/helpers/{lifePhase,inMilk}.ts`, treatments files (20C).

## Why

Farmers are now entering their history: past calvings, inseminations and preg checks. The breeding feature was built for "log it as it happens", and backfilling breaks it in several ways. Audit of production (ANGORA, 2026-12-15):

| #   | Problem                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Evidence                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **The time moves +2h on every save.** `LogBreedingView` sends the local `YYYY-MM-DDTHH:mm` with no timezone. Joi's `isoDate()` converts it to ISO in the **server's** timezone: UTC in production, so it is stored 2h late. The edit form converts it back to local (`toLocalDateTimeInput`), so each edit adds 2h. Late-evening entries land on the next day. A dev server runs on the PC's local (SA) time, so Joi converts it correctly and the bug doesn't show there | 1326's calving: created `11:47Z`, after one edit `13:47Z`. 1005's calving: `16:50Z`, logged at 14:51 UTC. Treatment and issue forms already send `new Date(x).toISOString()`, so only breeding is affected |
| 2   | **A backdated event overwrites the current status.** `applyStatusTransition` runs whatever the event's date: an old calving or negative check makes a pregnant cow `active`                                                                                                                                                                                                                                                                                               | Code: `writes/breedingEvents.ts` `applyStatusTransition`; client mirror `applyEventLocally`                                                                                                                |
| 3   | **A calving brings a dead or sold animal back.** Status changes to `active` with no check, and the animal change isn't audited                                                                                                                                                                                                                                                                                                                                            | 1005 was set `dead` at 14:42 and became `active` with the calving at 14:51; no audit row for the animal                                                                                                    |
| 4   | **Editing a positive preg check wipes its expected calving and dry-off.** `update()` applies `calcDates()` (all nulls for preg checks) whenever `event_date` changes. Problem 1 changes the date on every save, so every edit wipes them                                                                                                                                                                                                                                  | Code: `update()` lines ~193–204                                                                                                                                                                            |
| 5   | **A calf registered after a backfilled calving gets today as `dob`**                                                                                                                                                                                                                                                                                                                                                                                                      | `LogBreedingView.goRegisterOffspring`: `dob: new Date()…`                                                                                                                                                  |
| 6   | **The preg check prefill takes the newest insemination overall**, even one logged after the check date. The server does the same when nothing is sent. The client also reads `breedingStore.events` (the paged global list), so it can miss the cow                                                                                                                                                                                                                       | `findLatestInsemCalving` (client), `create()` `latestInsem` (server)                                                                                                                                       |
| 7   | **Old alerts don't clear.** `/upcoming` picks each alert by its date column only. A heat alert stays after a positive preg check; a "calving due" stays after the calving is logged; backfilled inseminations fill "needs attention"                                                                                                                                                                                                                                      | `server/routes/breedingEvents.ts` `GET /upcoming`; offline fallback in `stores/breedingEvents.ts` `fetchUpcoming`                                                                                          |
| 8   | **The repro screen shows wrong dates.** Lifetime dates show raw `2026-12-15`; other dates use English `toLocaleDateString` ("Dec 15, 2026") instead of `formatDate()`; an empty "Key dates" card shows; gestation days count from the latest event (e.g. the preg check), not from the service                                                                                                                                                                            | `AnimalReproView.vue`, `BreedingEventCard.vue` (local `formatDate`), `LogBreedingView` previews (raw ISO)                                                                                                  |

The screenshot case (1005 shows "calved on the capture date") is the form default: the date field was left on "now". The date input itself works (a typed or picked date reaches the form; a half-typed one blocks submit). Slice 6 makes the default visible.

## Decisions (proposed — confirm in the fresh-eyes plan check)

- **D1 Time fix is client-only.** The server can't know the user's timezone, and rejecting timezone-less dates would make old app versions' queued offline entries fail permanently. The client sends `new Date(form.event_date).toISOString()`, like treatments. Entries already queued on phones arrive in the old format; the Slice 2 script runs after the deploy and catches those too. Because Joi converts every date to `…Z` before it is stored or audited, the write service marks a save whose raw `event_date` had no timezone with `_event_date_no_tz: true` in its audit `new_values` (audit only, nothing else changes), so the script can tell those saves apart after the deploy.
- **D2 "Newest event wins" for status.** An event changes the animal's status only if no **later** event of a status-changing type (`STATUS_TRANSITIONS` keys) exists for that animal. Ties (same `event_date`) count as newest = apply.
- **D3 Dead/sold animals keep their status.** No breeding event changes the status of a `sold` or `dead` animal. A calving still sets `life_phase_override = 'cow'` (harmless, and the history is true).
- **D4 Animal side effects are audited.** `applyStatusTransition` writes an `animal` `update` audit entry with old/new status and phase.
- **D5 Alerts come from the current cycle only** (table in Slice 7).
- **D6 Delete/date edit don't recompute status.** Out of scope, same as today. An admin fixes the status in the animal form.

---

## Slices

- [x] **Slice 1: Send breeding dates as UTC** (problem 1) — `d05acee`
  - `LogBreedingView.vue` `submit()`: create and edit payloads send `event_date: new Date(form.value.event_date).toISOString()`
  - Tests (`LogBreedingView.test.ts`): with `TZ` / a fixed offset, a form value `2026-11-17T11:47` is posted as that local instant in UTC. Edit round-trip: load `…T09:47:00.000Z` → form shows local → save unchanged → same instant posted (no drift)
  - Verify: `cd client && npx vitest run src/tests/LogBreedingView.test.ts`
  - Commit: `fix(20E-S1): breeding dates sent as UTC, no +2h drift on edit`

- [x] **Slice 2: Production data fix script** (problem 1 data; run once after Slice 1 is deployed) — `a8d7237` (tests + dev dry run; production dry run: see the Handoff log. The script isn't deployed yet, so it was piped read-only to the server)
  - Write service: a create/update whose raw `event_date` has no timezone designator adds `_event_date_no_tz: true` to the audit `new_values` (D1)
  - `server/scripts/fixBreedingEventTz.ts` (prod: `NODE_ENV=production node dist/scripts/fixBreedingEventTz.js …`; dev: `npx tsx server/scripts/fixBreedingEventTz.ts …`): `--dry-run` (default) / `--apply`, `--farm <code>`, `--offset-minutes 120`, `--since 2026-12-14`, `--deployed-at <ISO>` (required: when the Slice 1 client went live)
  - Rows to check: `breeding_events` with `created_at >= --since`. A save (audit `create`, or `update` whose `event_date` changed) is an **old-form save** if it is audited before `--deployed-at` or carries `_event_date_no_tz`. New-form saves store the instant the user meant.
  - Shift, walking the row's date-setting saves from newest back: count the trailing old-form `update`s that moved `event_date` by exactly +offset (the form was saved with the date untouched, so it drifted). The first save before them is the one where the date was set by hand (or the create): shift = offset × count, plus one more offset if that save was old-form. A row whose newest date-setting save is new-form gets shift 0 if no drift follows it. (The plan's first version counted every edit; an edit where the user typed a new date resets the drift, so only the untouched ones after the last hand-set date count.)
  - Recompute `expected_*` with `calcDates()` for heat/insemination types. For positive preg checks, take the expected dates from the last `audit_log` entry that had them (problem 4 may have wiped them).
  - Dry run prints a table: tag, type, old → new `event_date`, expected dates old → new. **The user approves the list before `--apply`.** Apply runs in one transaction and writes an audit entry per row (`action: 'update'`, reason in `new_values._fix`).
  - Also list for the user (no change by the script): animals whose status a breeding event changed while they were `sold`/`dead` (1005). The user decides each one.
  - Note: offline-queued entries from old app versions can still arrive after the deploy. Run the dry run again a week later.
  - Tests (`fixBreedingEventTz.test.ts`): create-only row → −2h; two untouched edits → −6h; edit with a typed date then one untouched edit → −4h; new-form row → untouched; marked old-format save after the deploy → −2h; preg check whose dates were wiped → restored; `--apply` writes audit rows; sold/dead list
  - Verify: the test file; dry run on production (read-only), show the user
  - Commit: `chore(20E-S2): script to fix breeding times saved +2h`

- [x] **Slice 3: Editing keeps the preg check's dates** (problem 4) — `66be608`
  - `writes/breedingEvents.ts` `update()`: only apply `calcDates()` when the resulting `event_type` is heat/insemination. For `preg_check_positive`, keep the existing `expected_calving`/`expected_dry_off` unless the patch sets them. For other types, set them to null (as today).
  - Tests (`breedingEvents.test.ts`): edit a positive check's date → expected dates unchanged; edit with a new `expected_calving` → saved; change an insemination to a calving → expected dates null; change an insemination's date → recomputed
  - Verify: `npm test -- --testPathPatterns=breedingEvents`
  - Commit: `fix(20E-S3): editing a preg check keeps its expected calving`

- [x] **Slice 4: Status follows the newest event; dead/sold untouched; audited** (problems 2, 3; D2–D4) — `8e0de79`
  - Server `applyStatusTransition(ctx, animalId, eventType, eventDate, now)`:
    - read the animal (status, phase, species)
    - skip the status if the animal is `sold`/`dead`, or a later event of a `STATUS_TRANSITIONS` type exists (`event_date > this one`, same farm/animal, other id)
    - phase rules unchanged, whatever the date and also for sold/dead: calving → `cow`; `HEIFER_EVENTS` on Auto → `heifer` (b3aecb4)
    - compare dates in SQL against the stored row (`be2.event_date > (select event_date … where id = ?)`), not a bound string, so both dialects compare like with like
    - when anything changes, write the `animal` audit entry
    - used by `create()` and by `update()` on `event_type` change (pass the event's date)
  - Client `applyEventLocally(animalId, eventType, eventDate)`: same rules, reading `db.breedingEvents` for the animal. Keep the two in step: add a short comment pointing at each other, plus a shared test case list
  - Tests:
    - server (`breedingBackfill.test.ts`): backdated calving on a pregnant cow → stays pregnant, phase `cow`. Dead cow + calving → stays dead. Newest event → applies. Same-date tie → applies. Audit row written. Sync push create / update (type change) / delete of past-dated events behave the same
    - client (`breedingEvents.store.test.ts`): the same four cases against Dexie
  - Verify: `npm test -- --testPathPatterns="breeding|sync"` + `cd client && npx vitest run src/tests/breedingEvents.store.test.ts`; MariaDB run (first server slice with raw SQL)
  - Commit: `fix(20E-S4): backdated breeding events don't overwrite current status`

- [x] **Slice 5: Preg check prefill uses the service before the check** (problem 6) — `90ccdac`
  - Server `create()`: `latestInsem` adds `.where('event_date', '<=', value.event_date)`
  - Client: `findLatestInsemCalving(cowId, beforeDate)` reads the cow's events from `db.breedingEvents` (not the paged `events` list), filtered to `event_date <= beforeDate` (compared as instants: cached rows can mix `…Z` and older formats). The lookup is async, so the view loads the cow's events into a ref when the animal changes; `prefillSource` reads that ref. The prefill watch also reacts to `form.event_date`
  - Tests: insemination after the check date is ignored (server + client); no earlier insemination → empty, hint hidden
  - Verify: the two test files
  - Commit: `fix(20E-S5): preg check calving date from the service before it`

- [x] **Slice 6: Calf dob from the calving; visible "now" default** (problem 5 + the screenshot) — `8c34ce2`
  - `goRegisterOffspring`: `dob` = local date of the saved event (`form.event_date.slice(0, 10)` captured at save)
  - Date field hint: while `event_date` is still the untouched default, show `breeding.form.dateIsNow` ("Now: change the date for a past event" / af: "Nou: verander die datum vir 'n vorige geleentheid") under the field. The hint goes away once the user changes it
  - i18n: `breeding.form.dateIsNow` in both files
  - Tests: backdated calving → offspring route `dob` = that date; the hint shows by default and goes away after a change
  - Verify: `LogBreedingView.test.ts`
  - Commit: `fix(20E-S6): calf dob from the calving date, hint when the date is now`

- [x] **Slice 7: Alerts clear when a later event replaces them** (problem 7; D5) — `351ba56`
  - Rule: a row raises a category's alert only if the animal has **no later event** (`event_date >` the row's) in that category's clearing set:

    | Alert (column)                     | Cleared by any later…                                                                                        |
    | ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
    | heat (`expected_next_heat`)        | any breeding event                                                                                           |
    | preg check (`expected_preg_check`) | heat, insemination/service, preg check (±), calving/lambing, abortion                                        |
    | calving (`expected_calving`)       | insemination/service, preg check (±), calving/lambing, abortion (a later positive check brings its own date) |
    | dry-off (`expected_dry_off`)       | same as calving, plus `dry_off`                                                                              |

  - Server: in `dateRangeQuery`, add `whereNotExists(subquery on breeding_events be2: same farm + animal, be2.event_date > be.event_date, be2.event_type in <set>)`. Keep the response shape, `latestPerCow` and the dry-off status filter
  - Client offline fallback (`fetchUpcoming` catch): the same rule over the Dexie events (group by animal once). It currently also skips dismissed events' filter, dry-offs and needs-attention (those two keep stale online values): make it mirror the server (dismissed excluded, dry-offs only for pregnant animals, overdue 30-day window → `needsAttention`), so the offline lists are consistent. Move the clearing sets to `config/breedingEventTypes.ts` and `helpers/breedingSchemas.ts` (`ALERT_CLEARED_BY`), both covered by `clientParity.test.ts`. Keep the subquery a small helper next to `dateRangeQuery`, so 20D can move it as is
  - Tests: insemination + later positive check → no heat alert, calving alert from the check; insemination + later calving → no calving alert; backfilled old insemination followed by a calving → nothing overdue; lone insemination → alerts as today. Offline fallback: same cases
  - Verify: `npm test -- --testPathPatterns="breeding|clientParity"`, store test, `npm run test:mysql` (raw subquery)
  - Commit: `fix(20E-S7): breeding alerts clear when a later event replaces them`

- [x] **Slice 8: Repro screen dates** (problem 8) — `dfd9fa3`
  - `AnimalReproView.vue`, `BreedingEventCard.vue`: drop the local `formatDate`, import `formatDate` from `utils/format.ts`; lifetime first/last calving go through it too
  - `LogBreedingView.vue` previews (auto dates, expected calving, dry-off): `formatDate()`
  - Key dates card: show only if at least one expected date is set
  - Gestation: count days from conception = `expected_calving − gestation days` (same base as `gestationPercent`), not from the latest event's date. Show the card when the status is `pregnant` and the latest event with an `expected_calving` has one. The banner's "N days to calving" uses that same event, only while pregnant (today it reads the latest event, which a later heat/insemination without a calving date blanks out)
  - Tests: lifetime dates show dd/mm/yyyy; no empty key-dates card for a calving-only cow; gestation days from expected calving
  - Verify: `cd client && npx vitest run src/tests/AnimalReproView.test.ts src/tests/BreedingEventCard.test.ts`
  - Commit: `fix(20E-S8): repro screen shows day-first dates, no empty card`

## Release checklist

- [x] Full `npm test`, `cd client && npm run test:run`, `npm run lint`, `npm --prefix client run typecheck` green; `npm run test:mysql` (Slice 7 raw SQL) — MariaDB 11.4 TZ=UTC 40/40 after S4, full 41/41 after S7 (one earlier run crashed the container: InnoDB latch timeout while the PC slept, rerun clean)
- [x] CLAUDE.md: breeding notes — "status follows the newest event; sold/dead untouched", "alerts clear when a later event replaces them", "breeding `event_date` is sent as UTC ISO"
- [ ] Rebuild `client/dist`, push, deploy
- [ ] **After deploy:** Slice 2 dry run on production (`TZ=UTC NODE_ENV=production node dist/scripts/fixBreedingEventTz.js --deployed-at <deploy time>`) → user approves the list → `--apply --expect <digest>`; user decides on the 1005-type and reordered lists. Dry run again after a week
- [ ] Tell the farm team: the date field starts at "now", change it for past events
- [ ] Run the script's `--apply` when the team's phones are synced: it bumps `updated_at`, so an edit still queued on a phone from before comes back as a conflict in the Sync panel (review round 1, #7)
- [ ] Note in [20D](breeding-push-alerts.md) (via the orchestrator): `getDueByType` must keep the Slice 7 clearing rule

## Out of scope

- Recomputing status after a delete or a date edit (D6)
- Using the farm's timezone for `calcDates` day boundaries (an entry 00:00–02:00 SAST computes from the previous UTC day: 1 day early at most)
- Same audit for treatments/issues (they already send UTC)

## Progress log

| Date       | Who  | What                                          |
| ---------- | ---- | --------------------------------------------- |
| 2026-12-15 | main | Plan written from the production audit        |
| 2026-12-15 | 20E  | Plan check vs code (see Deviations), claimed  |
| 2026-12-16 | 20E  | Slices 1–8, release checks, review rounds 1–2 |

## Deviations

- **Plan check 2026-12-15 (plan fixed, no code yet):**
  - Problem 1 cause: Joi `isoDate()` converts the timezone-less string in the server's timezone (UTC in prod, SA on a dev PC), so stored and audited values are all `…Z`. The fix script can't tell old-form saves by format → D1 adds the `_event_date_no_tz` audit marker and the script takes `--deployed-at`.
  - Slice 2 shift rule corrected: an edit where the user typed a new date resets the drift; only untouched edits after it count.
  - Script moved from `scripts/` (not deployed) to `server/scripts/fixBreedingEventTz.ts` (compiled into `dist/scripts/`).
  - Owns extended: `server/helpers/breedingSchemas.ts`, `client/src/config/breedingEventTypes.ts`, `server/tests/clientParity.test.ts` (Slice 7 clearing sets, the plan already asked to move them there); new server test files `breedingBackfill`, `breedingUpcoming`, `fixBreedingEventTz` (`breedingEvents.test.ts` is 683 lines).
  - Slice 4 keeps the b3aecb4 heifer rule; dates compared in SQL against the stored row.
  - Slice 7: the offline fallback has no dismissed filter, dry-offs or needs-attention today; it now mirrors the server.
  - Slice 8: the banner's days-to-calving uses the same pregnancy event as the gestation card.
- **S2:** the script recomputes heat/insemination expected dates only for rows whose time it moves (breed timings may have changed since); its own fix audit entries (`_fix`) never count as old-form saves, so a re-run leaves fixed rows alone.
- **S4:** the animal audit entry's `new_values` carry `_breeding_event: { id, event_type }`; no entry (and no `updated_at` bump) when nothing changes, e.g. a calving on a dead cow already in the cow phase. The client mirror skips a write that changes nothing.
- **S5:** the server filters the earlier insemination in JS by instant, not in SQL: MariaDB only compares a bound `…Z` string with a "truncated value" warning, and SQLite compares strings. The view reads the cow's events through a new store function `cachedForCow()` (Dexie), not straight from the DB. A date the farmer typed into expected calving is kept when the check date changes; a prefilled one is redone (and cleared when the cow changes).
- **S7:** the offline fallback is a pure exported function `deriveUpcoming(events, animals, now)` in the store (tested directly). It fills `tag_number`/`animal_name` from the cached animal (pulled rows have no joins) and leaves out events of animals not in the cache (the server's inner join). The client `latestPerCow` now keeps the newest row by the alert's date column, like the server (it used `event_date`). Dismissed later events still clear an alert (they are real events; only their own alert was dismissed).
- **Review round 1 (Opus auditor), fixed:**
  - _A positive check without its own date wiped calving/dry-off alerts_ (important): a later `preg_check_positive` clears those two alerts only when it has `expected_calving` (server `whereNotReplaced`, client `deriveUpcoming`); tests both sides.
  - _Earlier cycle's service_ (minor): the preg check prefill (server + form) and the repro gestation card/banner ignore services and expected calvings from before the latest calving/lambing/abortion/negative check (`PREGNANCY_END_EVENTS`, server helper + client config, parity-tested; client helper `lastPregnancyEndMs`).
  - Fix script: the CLI forces `TZ=UTC` (mysql2 reads TIMESTAMPs in the process timezone); the sold/dead list judges each event by the last status set by hand before it (ignores `_breeding_event` side-effect audits), so later edits don't hide a revival; audits in the same second sort create-first; preg check dates taken back from the audit log are flagged `[restored from audit: check]` in the report.
- **Review round 1, not changed:**
  - _#2 A status set by hand is still overwritten by a backdated event when no later event exists_ (e.g. a cow added as `pregnant`, then last year's calving logged → `active`). Real gap in D2, but the suggested rule (skip events dated before `animals.created_at`) breaks the main onboarding case: add the herd today, then log last week's positive check → skipped, stays `active`. **Needs a user decision**; options in the Handoff log. Until then D2 stands as written.
  - _#7 Queued edits from before `--apply` come back as conflicts_: operational, added to the release checklist.
  - _#9_: MariaDB had run (now ticked in the release checklist); the Progress table had stopped updating because prettier narrowed its columns and the scripted edits no longer matched. Fixed.
- **Review round 2 (Opus auditor), fixed:**
  - _`--apply` could write rows nobody approved_ (important): the dry run prints a digest of the list; `--apply` needs `--expect <digest>` and refuses if the list changed (e.g. an old phone synced in between, or other options).
  - Fix script: the sold/dead list only counts breeding events logged before `--deployed-at` (20E never revives) and reads every hand-set status, also from before `--since`; new list of animals whose newest status event changes after the shift (statuses to check by hand).
  - _Dry-off recomputed with the 60-day default_ when the cow isn't in the loaded page of animals: the form now fetches her on her own (`animalsStore.fetchOne`), and an edit sends a positive check's dates only when the farmer changed them (or made it a positive check).
  - Repro key-dates card: while pregnant, calving/dry-off come from the pregnancy event when the latest event (a check backfilled before its service) has none.
  - Test: the `_event_date_no_tz` marker through `/api/sync/push` (create + update).
- **Review round 2, not changed:**
  - _#6 the script writes `breeding_events` directly_: deliberate, like `server/cron/retention.js`: a one-off data fix, not a domain write path; `architecture.test.ts` scans only routes and services.
  - _#8 an insemination logged offline has no expected dates until it syncs_, so the offline alerts show none for it (it does clear the older insemination's alerts, which are stale anyway). The same gap existed before 20E (queued creates never had server-computed dates); the next sync fills them in.
  - _#9 rows queued by an old app version_ keep a timezone-less `event_date` in Dexie, read as local time on the phone but stored 2h later on the server: a "later than" check between events under 2h apart can differ until the next pull (and the fix script) corrects it.
- **Changes from another session on this branch (not 20E, kept):**
  - `AnimalReproView.vue` `onMounted` loads the herd when the animal isn't in the store (the Animals list leaves one page there). It was in the working tree from the session "Phone and PC value mismatch" and went in with `246ace9`; kept at that session's request.
  - Commits `2adafcb` "fix(breeding): hub counts the whole herd; ready-to-breed leaves out calves", `087c374` (adds `animalsStore.fullHerd`; `fetchAll` ignores a stale response) and `43754f5` ("teelgereed uses the Animals list's ready-to-breed rule") were committed on `phase-20e` by that same session. Not reviewed as part of 20E. The orchestrator decides whether it ships with 20E or is cherry-picked separately.
  - The pre-commit hook builds `client/dist` from the working tree, so dist commits on this branch can hold the other session's work, or its commit can hold mine. Checked 2026-12-16 at `43754f5`: a rebuild from a clean `client/` tree matches the committed dist byte for byte. Rebuild again if anything lands after that.
- **S8:** the gestation card's start date is the conception date (expected calving − gestation), the same base as its day count and %, instead of the latest event's date. Lifetime calvings are sorted by instant.

## Handoff log

### 2026-12-16 — Slices 1–8 + release checks + review rounds 1–2 — DONE (IN REVIEW)

- Done: prerequisite check (BE 961 / FE 1090 green on `main` `317239a`); plan check (Deviations); Slices 1–8; CLAUDE.md breeding notes; Opus auditor rounds 1 and 2, fixes in Deviations (round 2 fixes were small, so no round 3).
- Commits: `d05acee` S1, `a8d7237` S2, `66be608` S3, `8e0de79` S4, `90ccdac` S5, `8c34ce2` S6, `351ba56` S7, `dfd9fa3` S8, `e8efe13` docs, `246ace9` review round 1, then the review round 2 commit. (`2adafcb`, `087c374` and `43754f5` are another session's, see Deviations.) Not pushed.
- Tests: see the session summary for final counts; MariaDB 11.4 (TZ=UTC) full suite after S4, after S7 and after the round 2 fixes; date-sensitive suites also under `TZ=Africa/Johannesburg` (and client under `TZ=UTC`).
- Production (read-only, 2026-12-16, script piped to `node -`, nothing written): MySQL `time_zone` SYSTEM = UTC, node UTC. Since the wipe: ANGORA 2 inseminations + 2 calvings. All 4 would shift: 1324 insemination 11:35Z → 09:35Z, 1326 insemination 11:46Z → 09:46Z, 1326 calving 13:47Z → 09:47Z (−4h, one untouched edit), 1005 calving 16:50Z → 14:50Z. No UTC date changes, no expected-date changes. Sold/dead list: 1005 (dead at 14:42Z, active after the calving logged 14:51Z). Stale alerts in the window: none. Animals whose status differs from their newest status event: none. Positive checks without expected calving: none.
- Local end-to-end check (2026-12-16): dev server with TZ=UTC on a copy of the dev DB, driven over HTTP: 20/20 checks (UTC dates without drift, old-format accepted + marked, newest-event status, dead stays dead, preg check prefill/edit, alert clearing, sync push create/update/delete past-dated + pull tombstone); fix script dry run found exactly the one old-format row, refused `--apply` without the digest, applied with it, re-run found nothing. Copy deleted.
- Next: user decides D2 (hand-set status, see Deviations "Review round 1, not changed"); orchestrator `/code-review`; rebuild `client/dist` from a clean tree; push, deploy; then the Slice 2 dry run → approval → `--apply --expect`.
- Notes: status-board change for PLAN.md (orchestrator): 20E → IN REVIEW, branch `phase-20e`. 20D must keep the Slice 7 clearing rule, including "a positive check clears calving/dry-off only with its own `expected_calving`", and `PREGNANCY_END_EVENTS`.
