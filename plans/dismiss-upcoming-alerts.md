# Phase 25: Breeding Alerts: Dismiss One Alert, 2-Day Heat Window, Settings Update Open Cycles

> Status: AUDITED (2026-12-22), building in worktree `C:/projects/myherder.worktrees/phase-25`, branch `phase-25-dismiss-alerts` (from origin/main d8ae0c93). See "Audit 2026-12-22" below: it overrides older text where they differ.

## Audit 2026-12-22 (approved by the user)

Checked against main d8ae0c93 (Phase 26 live: screens read the device first, saves queue at once on a weak signal, a sync stays with its farm and login).

- **Migration 049 is free** (main has 046, then 050). On prod it runs after 050; independent tables, so the order is harmless.
- **Phase 24 is live:** slice C3 is no longer blocked.
- **The device's alert list moved:** `deriveUpcoming` is in `client/src/utils/breedingUpcoming.ts` (not the store). A2/B2 own that file.
- **A dismiss must never be refused as stale.** `update()` calls `assertNotStale` first, so today a queued dismiss whose record changed since (another device's dismiss, a breed-settings recalc, or its own first try that reached the server on a weak signal) comes back as a conflict and is lost. Rule: a patch that only dismisses (`dismissed_alerts` and/or `dismissed_at` + `dismiss_reason`) skips `assertNotStale`; the union makes it safe.
- **Create accepts `dismissed_alerts`:** an event logged and dismissed offline arrives as one folded create.
- **`dismissed_alerts` is not in `updateSchema`** (that would make it admin-only): validated on its own, like `dismissed_at`. `breedingDueService` `parseRow` decodes it too.
- **Server/device parity on the same data:** new `server/tests/breedingUpcomingParity.test.ts` feeds one set of animals/events to `getDueByType` (SQLite) and the client `deriveUpcoming` at a fixed farm date and expects the same ids per list: heat today, yesterday, 2 days ago; calving 45 days late; sold cow; heat dismissed; legacy `dismissed_at`.
- **Decision A (user, 2026-12-22): a moved date lifts its dismissal.** When `recalcOpenCycles` moves an alert's date, that alert type is removed from `dismissed_alerts` (the new date is a new reminder). Legacy `dismissed_at` stays as it is.
- **Live counts (read-only, ANGORA, 2026-12-22):**
  - Overdue calvings with no time limit: 2 live cows (1–30 and 31–60 days late). No flood: no limit needed (decision B as planned).
  - Ayrshire open cycles: 87 events, 36 cows. Match the old computed dates (35/60): heat 87/87, preg check 82, calving 83, dry-off 79. The rest: 5 preg checks + 4 dry-offs are already on the new settings (logged after the change, nothing to do); 3 calvings + 3 dry-offs were computed with the app defaults (283/60: the 10 cows that got a breed later). No hand-typed dates.
  - So the one-off runs **twice**: `--old '{"preg_check_days":35,"dry_off_days":60}'`, then `--old '{"preg_check_days":35,"dry_off_days":60,"gestation_days":283}'` (catches the defaults-computed ones). The script prints moved and kept counts per field.
- **Docker harness:** `e2e/slice263.js` checks `dismissed_at` in MariaDB: change it to accept a per-alert dismiss. New `--slice 25` (`e2e/slice25.js`): see slice H.
- **Worktree:** git hooks don't run there. Every slice runs lint, typecheck (server + client), the tests and format check by hand. Docs go to `docs/reference/breeding.md` + `api.md`, not CLAUDE.md.
- **Old app versions** ignore `dismissed_alerts`: an alert dismissed per type on an updated device shows again on a not-yet-updated one. Their own dismiss still sets `dismissed_at` (hides all, as before).
- **Shared device:** a dismiss queued by worker A is sent only by A's login (queue `userId`); worker B sees it hidden at once on that device. Same as every other save.

## Why

Found on Angora, 2026-12-17:

**A. Dismiss.** Cow 2314 was checked on her heat day and wasn't on heat. The team wanted to clear the alert, but:

1. Dismiss shows only on **Needs Attention** (overdue) rows, so a heat due today can't be dismissed until tomorrow.
2. Dismiss hides more than the one alert. It sets `breeding_events.dismissed_at` on the **event**, and every alert of that event (heat, preg check, calving, dry-off) filters `whereNull('be.dismissed_at')`. Dismissing 2314's heat would also hide her 31 Dec preg check, in the list and on the phones. The dry-off **Reject** button also hides the calving alert.

**B. Heat is a range.** A cow comes on heat around the expected day, not exactly on it. Today the alert is "due" for one day only and is overdue the next. It should stay a heat alert for **2 days**.

**B2. Overdue calvings vanish.** Needs Attention only looks back 30 days (`DEFAULT_DAYS_AHEAD.overdue`). A pregnant cow whose calving isn't logged drops off after 30 days: on Angora 1805 (due 11 Nov) already has, 2010 (due 23 Nov) will on 23 Dec. A calving alert should stay until a calving, abortion or negative check is logged (or the cow is sold/dead).

**C. Settings don't reach existing cows.** Today at 15:10 the farm changed **Ayrshire** `preg_check_days` 35 → 60 and `dry_off_days` 60 → 45. The setting saved (audit log confirms), but **none of the 4,660 Ayrshire events changed**: every one still has its preg check 35 days after the service and its dry-off 60 days before calving. Dates are calculated once, when the event is logged (`calcDates` in the breeding write service); the breed type write service (`server/services/writes/breedTypes.ts`) never touches breeding events. On Angora 34 Ayrshire cows have an open cycle (served, no calving/abortion/negative check since, not sold/dead); 16 of those were served recently and still wait for their preg check.

## What changes for the farmer

- Every alert row with a breeding event behind it gets **Dismiss**: coming-up heats, preg checks, calvings and Needs Attention. Dismiss hides **only that alert**; the cow's other alerts still come. Dry-off keeps Accept / Reject (Reject now hides only the dry-off). Heifers-ready rows: no change (no event behind them; mute exists).
- A heat alert shows on the expected day **and the day after** ("Heat today", then "Heat: day 2"). It only goes to Needs Attention after that.
- An overdue calving stays in Needs Attention until her calving (or abortion / negative check) is logged, or she is sold or dead. It shows how many days late she is.
- Changing a breed's **heat cycle, preg check, gestation or dry-off days** moves the dates of every **open cycle** of cows of that breed. Closed cycles (calved, aborted, negative check) stay as they were. Dates someone typed in by hand are kept. After saving, the admin sees "Updated dates for 34 cows".
- One-off: the Ayrshire change made today is applied to the existing open cycles.

## Facts checked against the code and live data (2026-12-17)

- Dismiss: `server/services/writes/breedingEvents.ts` `dismiss()` → `update(ctx, id, { dismissed_at, dismiss_reason })`; `dismissBatch()` sets `dismissed_at` (max 100). Any user with `can_log_breeding`; other edits admin-only. Routes `PATCH /api/breeding-events/:id/dismiss` and `/dismiss-batch` (`server/routes/breedingEvents.ts:190-219`).
- Due queries: `server/services/breedingDueService.ts` `upcomingQuery` (:167, `[today, today + days]`) and `overdueQuery` (:181, `[today - 30, yesterday]`), both `whereNull('be.dismissed_at')`. Overdue items carry `alert_type` and `is_overdue: true`. The push cron (`server/services/breedingAlertSender.ts`) uses the same service; its dedupe key is `${farm}:${date}:${time}:${type}` (a daily digest, so a heat in its window is counted again on day 2).
- Offline mirror: `client/src/stores/breedingEvents.ts` `deriveUpcoming` (:191 checks `e.dismissed_at`; windows from `OVERDUE_LOOKBACK_DAYS` and per-type days).
- View: `client/src/views/BreedingNotificationsView.vue` (909 lines). One alert-row markup repeated in 6 sections + the filtered list. Dismiss only at :68 (Needs Attention) and :325 (`item._isOverdue`); dry-off Reject → `openDismiss` (:212, :302).
- Auto-dates: `server/helpers/breedingCalc.ts` `calcDates(type, date, timings)`: heat/service → next heat (+cycle), preg check (+preg days); service → calving (+gestation), dry-off (calving − dry days). Recalculated on admin edit of `event_type`/`event_date` (write service :279). A `preg_check_positive` copies `expected_calving`/`expected_dry_off` from the cycle's latest insemination (:187-212) unless the client sent its own. `LogBreedingView.vue:435` only previews these dates; the server stores its own.
- Breed timings that are stored on events: only `heat_cycle_days`, `preg_check_days`, `gestation_days`, `dry_off_days`. `heifer_min_months`, `calf_max_months`, `young_bull_min_months` are computed live (life phase, heifers ready), so they already follow a setting change.
- Breed type update goes through `codedReferenceService` (`server/services/writes/codedReference.ts`), which has `prepareCreate` but no after-update hook.
- Animals with no breed (187 Angora events) use the hard-coded defaults (21/35/283/60) and never follow any setting.
- Breeding JSON columns: write service `jsonColumns` + `parseRow` (routes and sync pull).
- Sync push update: `assertNotStale` + field clash detection, so a merged array field must be unioned by the server, not replaced.
- Latest migration 046 on main (late morning session, 2026-12-18), Dexie v15.

## Contract (fixed: slices build against this)

### A. Dismiss one alert

- **Migration 049** (046 went to the late morning session, 047 + 048 are reserved by Phase 29): `breeding_events.dismissed_alerts` TEXT NULL: JSON array of `heat | preg_check | calving | dry_off`. In `jsonColumns`, so API and pull return an array or `null`.
- `dismissed_at` keeps its meaning: set = all alerts of the event hidden (old rows, old app versions). New dismissals don't set it.
- Hidden when `dismissed_at IS NOT NULL` or `dismissed_alerts` contains the type. SQL: `(be.dismissed_alerts IS NULL OR be.dismissed_alerts NOT LIKE '%"<type>"%')` (dialect-neutral). Server helper `whereAlertNotDismissed(q, type)` in `breedingDueService.ts`; client `isAlertDismissed(event, type)` in `client/src/config/breedingEventTypes.ts`.
- `PATCH /:id/dismiss` body `{ reason?, alert_type? }`: with `alert_type` → added to `dismissed_alerts`; without → old behaviour. 400 on an unknown type.
- `PATCH /dismiss-batch` body `{ ids, reason? }` (old) or `{ items: [{ id, alert_type }] (1..100), reason? }`. One transaction, one audit entry, returns `{ dismissed }`.
- Write service `update()` unions incoming `dismissed_alerts` with the stored array (never removes, never a clash, allowed for non-admins).
- Client store: `dismissEvent(id, alertType, reason = '')`, `dismissBatch(items, reason = '')`.

### B. Heat window

- `HEAT_WINDOW_DAYS = 2` (server `server/helpers/breedingSchemas.ts`, client copy in `client/src/config/breedingEventTypes.ts`, clientParity test).
- Heat alert is **coming up** while `expected_next_heat >= today - (HEAT_WINDOW_DAYS - 1)` (so the expected day and the day after), and **overdue** only when `expected_next_heat <= today - HEAT_WINDOW_DAYS`. Other alert types unchanged.
- Heat items get `heat_day: 1 | 2` (1 = expected day, 2 = day after; absent before the window). The list labels: day 1 "Heat today" / "Hitte vandag", day 2 "Heat: day 2" / "Hitte: dag 2". Coming-up heats sort with day 2 first.
- Push digest: a heat counts on both days (day 2 is a reminder). No change to the sender beyond what the due service returns.
- **Overdue calving has no lookback limit:** `overdueQuery('expected_calving', 'calving')` drops the `>= today - days.overdue` bound and instead excludes animals with status `sold`/`dead`. `whereNotReplaced` (calving/abortion/negative check/new service) still clears it. Other overdue types keep the 30-day window. The push digest's overdue count includes these (one digest line, not one alert per cow). Items carry `days_late`.

### C. Settings update open cycles

- **Open cycle of an animal:** its breeding events dated after its latest `calving | lambing | abortion | preg_check_negative` (all events if none), for animals not deleted and not `sold`/`dead`. No stale guard (decided 2026-12-17): every open cycle is recalculated; on Angora the only "late" ones are 4 Ayrshires dried off and due Nov–Dec 2026, i.e. pregnant and late or calving not logged yet, so they should keep following the settings.
- **Recalc rule, per event in an open cycle:**
  - `heat_observed`, `ai_insemination`, `bull_service`: compute `calcDates(type, event_date, old)` and `calcDates(type, event_date, new)`. For each of the four date fields, change it to the new value **only if the stored value equals the old computed value** (so a date someone edited by hand is kept).
  - `preg_check_positive`: its `expected_calving`/`expected_dry_off` follow its source service the same way (if they equal the service's old computed dates, set them to its new ones).
  - Changed rows: `updated_at = now` (phones pick them up on the next pull), one audit entry per changed event (`update`, `new_values` = changed dates + `_breed_settings_change: <breed_type_id>`).
- **Write path:** new `recalcOpenCycles(ctx, { breedTypeId? , animalId?, oldTimings, newTimings, dryRun? })` in `server/services/writes/breedingEvents.ts` returning `{ changed: n, events: [...] }`. Called:
  - from the breed type update, in the same transaction, when one of the four timing fields changed (new optional `afterUpdate(ctx, before, after)` hook in `codedReferenceService`);
  - from the animal update when `breed_type_id` changes (old breed timings → new, that animal only) — **slice C3, after Phase 24 ships** (Phase 24 owns `server/services/writes/animals.ts`).
- Breed type PATCH response adds `recalculated_events: n` (REST only; sync push ignores it).
- **One-off for today's Ayrshire change:** `server/scripts/recalcBreedTimings.ts --farm <code> --breed <code> --old '{"preg_check_days":35,"dry_off_days":60}' [--dry-run]` calls `recalcOpenCycles` with the given old timings and the breed's current ones. Compiled to `dist/scripts/`. Run dry first on prod, then for real.

## Agent Protocol (read first)

1. **Claim** a slice: set its status on the board to `IN PROGRESS (<agent/session>)` before touching code.
2. Read this file's Contract and Facts. Don't re-explore the code beyond the files in your slice.
3. **Work only in the slice's Owns list.** If you need to change a file it doesn't list, stop and note it in the Progress Log.
4. **Tick each step** (`- [x]`) as it's done.
5. **Run the slice's Verify commands.** All must pass.
6. **Commit only your owned paths:** `git add <paths>` (never `git add -A` / `.`: the working tree may hold another plan's uncommitted work). Use the slice's commit message. Pre-commit runs lint + typecheck; don't skip hooks.
7. **Mark DONE:** status `DONE (<short sha>)`, one line in the Progress Log.

**Never touch:** files owned by Phase 24 (`plans/herd-search-dead-duplicate-tags.md`: animals write service, animal stores/views, milk recording view, SyncPanel) until it ships, `client/src/services/offlineWrite.ts`, `server/services/syncService.ts`, the Dexie schema/version in `client/src/db/*` (no new index, no Dexie bump), `dev.sqlite3`.

**Shared files, so slices run one after another:** `server/services/writes/breedingEvents.ts` (A1, C1), `server/services/breedingDueService.ts` (A1, B1), `client/src/stores/breedingEvents.ts` (A2, B2), `client/src/views/BreedingNotificationsView.vue` (A3, B2).

## Progress Board

| Slice | What                                                            | Depends on      | Can run alongside | Status          |
| ----- | --------------------------------------------------------------- | --------------- | ----------------- | --------------- |
| A1    | Server: `dismissed_alerts`, dismiss routes, due queries         | —               | —                 | DONE (b398c16b) |
| A2    | Client store + offline mirror for dismiss                       | A1 contract     | A1                | DONE (b398c16b) |
| A3    | Alert row component + Dismiss on every row                      | A2              | C1                | DONE (b398c16b) |
| B1    | Server: 2-day heat window                                       | A1              | A3, C1            | DONE (b398c16b) |
| B2    | Client: heat window offline + labels                            | A3, B1 contract | C1                | DONE (b398c16b) |
| C1    | Server: `recalcOpenCycles` + breed type hook                    | A1              | A3, B2            | DONE (d5d5672d) |
| C2    | Admin UI note + toast; one-off script                           | C1              | —                 | DONE (d5d5672d) |
| C3    | Animal breed change recalcs (after Phase 24 ships)              | C1, Phase 24    | —                 | DONE (d5d5672d) |
| D     | Docs + full gate + manual check                                 | all above       | —                 | DONE (c3e5be58) |
| H     | Docker harness `--slice 25` + slice 26.3 check update           | A3, B2, C2      | —                 | DONE (0a06f103) |
| E     | Review (separate agent), ship, run the Ayrshire one-off on prod | D, H            | —                 | DONE (cd478d3d) |

## Progress Log

- 2026-12-17: plan written (dismiss part). Found that dismiss hides all alerts of an event.
- 2026-12-17: added heat window (B) and settings → open cycles (C). Checked prod: Ayrshire change saved at 15:10 (preg check 35→60, dry-off 60→45), 0 of 4,660 Ayrshire events changed; 34 open Ayrshire cycles.
- 2026-12-17: no stale guard (all open cycles recalculated); overdue calvings stay until logged (B). Live data fix: 10 Angora females without breed set to Ayrshire, 2210 set to Dry (11 audit entries, by super_admin).
- 2026-12-18: last 3 questions answered (see Decisions). Migration renumbered 046 → 049: 046 is live as the late morning session. The plan check must re-check the Facts against current main.
- 2026-12-22: audited against main d8ae0c93 (see Audit section); live read-only counts taken; user approved, decision A = a moved date lifts its dismissal. Worktree `phase-25` created.
- 2026-12-22: built A1–A3, B1–B2, C1–C3, H, D docs in the worktree (commits b398c16b, d5d5672d, 0a06f103, c3e5be58). Review (separate auditor): fixed Dismiss all > 100 (chunks of 100), empty→0 timing missed, second dismiss wiped the reason, heat day 2 hidden by "This week", Date-safe day10. Accepted (documented in breeding.md): legacy `dismissed_at` stays hidden after a recalc; an offline dismiss sent after a breed change hides the alert at its new date; the daily overdue push keeps listing late calvings until logged or dismissed (2 live cows on ANGORA today).
- 2026-12-22: checks on the final build (index-CfPBkIev.js): lint, typecheck server + client, npm test 1270/1270, client 1834/1834, MariaDB 53/53 files, prod-e2e full run 331/332 (only slice 25's own test value: preg check 12 < allowed 14; fixed, slice 25 rerun 20/20), --update-from origin/main 40/40 (after skipping an outdated "earlier version never says ready" check: 26.4 is live), weak-signal 68/68, push-e2e 46/46 (midnight case updated to the 2-day heat window). knip: no findings in changed files. Next: slice E (ask the user before pushing; then the Ayrshire one-off: two runs, see Audit).
- 2026-12-22: shipped. Pushed cd478d3d to main (user: not milking). The first CI run failed on MilkHistoryPhoneFirst.test.ts (2 tests, a timing flake: passes locally in UTC and SA, file not touched); the rerun passed and deployed. Live: index-CfPBkIev.js, /api/sync/health 200, migration 049 ran (column present). Ayrshire one-off on ANGORA with user OK at each step: pass 1 `--old {"preg_check_days":35,"dry_off_days":60}` applied 82 events / 34 animals (digest 6c0b05aa634a); pass 2 with `"gestation_days":283` added applied 3 events / 2 animals (2411, 2412; digest 503d2d77ff88). Nothing left kept.

---

## Slice A1: Server: dismiss one alert

**Owns:** `server/migrations/049_breeding_dismissed_alerts.js` (new), `server/services/writes/breedingEvents.ts` (dismiss parts), `server/routes/breedingEvents.ts` (dismiss routes), `server/services/breedingDueService.ts`, `server/tests/breeding*.test.ts`, `server/tests/sync*.test.ts` (breeding dismiss cases only).

- [ ] Migration 049 per Contract A (copy shape from 045); `down` drops the column.
- [ ] Write service: `jsonColumns` + Joi (array of the four types, unique); `dismissSchema.alert_type`; `update()` union + counts as a dismiss for non-admins; `dismiss()` and `dismissBatch()` per Contract A.
- [ ] `whereAlertNotDismissed` in `upcomingQuery` and `overdueQuery`.
- [ ] Tests: heat dismissed → heat gone (upcoming + overdue), preg check / calving / dry-off of the same event stay; legacy `dismissed_at` hides all; batch with mixed types; repeat dismiss no-op; worker may dismiss; unknown type → 400; other farm → 404; sync push `dismissed_alerts: ['preg_check']` onto `['heat']` → both, `applied`, no conflict with an old `baseUpdatedAt`; `getDueByType({ types: ['heat'] })` leaves it out.

**Verify:** `npm test -- --testPathPatterns=breeding` · `npm test -- --testPathPatterns=sync` · `npm run test:mysql`

**Commit:** `feat(breeding): dismiss one alert of an event, not all of them (phase 25)`

## Slice A2: Client store: dismiss one alert

**Owns:** `client/src/stores/breedingEvents.ts` (dismiss + `deriveUpcoming` dismissed check), `client/src/config/breedingEventTypes.ts` (`isAlertDismissed`), `client/src/tests/breedingEvents*.test.*`.

- [ ] `isAlertDismissed`; use it in `deriveUpcoming` (upcoming + overdue).
- [ ] `dismissEvent(id, alertType, reason)`: patch `{ dismissed_alerts }` (existing + type, unique), REST body `{ reason, alert_type }`. `dismissBatch(items, reason)`: per-row patches, REST body `{ items, reason }`.
- [ ] Tests: offline dismiss of heat keeps the preg check in `deriveUpcoming`; online call sends `alert_type`; queued patch holds the merged array; legacy `dismissed_at` rows stay hidden.

**Verify:** `cd client && npx vitest run src/tests/breedingEvents` · `npm --prefix client run typecheck`

**Commit:** `feat(breeding): store dismisses one alert type, offline too (phase 25)`

## Slice A3: Alert row + Dismiss on every row

**Owns:** `client/src/components/molecules/BreedingAlertRow.vue` (new), `client/src/views/BreedingNotificationsView.vue`, `client/src/tests/BreedingNotificationsView.test.*`, `client/src/tests/BreedingAlertRow.test.*` (new), i18n `breeding.dismissAlertConfirm` (+ alert names if missing).

- [ ] Extract the repeated row (tag, name, muted bell, badge, tap → repro page) into `BreedingAlertRow` with `dismissible` prop and `dismiss` emit; use it in all sections and the filtered list. Dry-off card keeps Accept / Reject.
- [ ] Dismiss on heats, preg checks, calvings, Needs Attention, filtered list; not on heifers ready. `openDismiss(item, alertType)` takes the type from the section or `item.alert_type`; Reject passes `dry_off`; Dismiss all sends `items` with each row's type.
- [ ] Confirm text: en "Hide the {alert} alert for {tag}? Her other alerts stay." / af "Versteek die {alert}-waarskuwing vir {tag}? Haar ander waarskuwings bly."
- [ ] Button `@click.stop`, touch target ≥ 44px (reuse `.btn-sm-dismiss`).
- [ ] Tests: coming-up heat shows Dismiss → confirm calls `dismissEvent(id, 'heat')`, row goes, same cow's preg check stays; heifers-ready row has none; Reject sends `dry_off`; Dismiss all sends each row's type.

**Verify:** `cd client && npx vitest run src/tests/BreedingNotificationsView src/tests/BreedingAlertRow` · `npm --prefix client run typecheck` · `npm run lint`

**Commit:** `feat(breeding): dismiss button on coming-up alerts (phase 25)`

## Slice B1: Server: 2-day heat window

**Owns:** `server/helpers/breedingSchemas.ts` (`HEAT_WINDOW_DAYS`), `server/services/breedingDueService.ts` (heat bounds + `heat_day`), `server/tests/breedingDue*.test.ts`, `server/tests/clientParity.test.ts` (constant parity).

- [ ] Heat upcoming lower bound `today - (HEAT_WINDOW_DAYS - 1)`; heat overdue upper bound `today - HEAT_WINDOW_DAYS`. Other types unchanged.
- [ ] `heat_day` on heat items per Contract B; sort day 2 first.
- [ ] Overdue calving: no lookback limit, sold/dead left out, `days_late` per Contract B.
- [ ] Tests: expected yesterday → coming up, `heat_day: 2`, not overdue; expected 2 days ago → overdue; expected today → `heat_day: 1`; a dismissed heat stays hidden in both days; push digest counts the heat on both days (`getDueByType` with the cron's settings); calving due 45 days ago, nothing logged → still in Needs Attention with `days_late: 45`; same cow after a logged calving → gone; same cow sold → gone; a preg check overdue 45 days → gone (30-day window kept).

**Verify:** `npm test -- --testPathPatterns=breeding` · `npm test -- --testPathPatterns=clientParity`

**Commit:** `feat(breeding): heat alert stays for two days; overdue calvings stay until logged (phase 25)`

## Slice B2: Client: heat window offline + labels

**Owns:** `client/src/config/breedingEventTypes.ts` (`HEAT_WINDOW_DAYS`), `client/src/stores/breedingEvents.ts` (`deriveUpcoming` heat bounds), `client/src/views/BreedingNotificationsView.vue` (heat label), `client/src/components/molecules/BreedingAlertRow.vue` (badge text if it lives there), tests, i18n `breeding.heatToday`, `breeding.heatDay2`.

- [ ] `deriveUpcoming` mirrors B1 bounds, `heat_day` and the overdue calving rule (`days_late`).
- [ ] Overdue calving row shows "{n} days late" / "{n} dae laat" (i18n `breeding.daysLate`).
- [ ] Heat badge: day 1 "Heat today", day 2 "Heat: day 2"; other days as today (`alertLabel`).
- [ ] Tests: offline heat expected yesterday is listed as coming up with "Heat: day 2" and not in Needs Attention.

**Verify:** `cd client && npx vitest run src/tests/breedingEvents src/tests/BreedingNotificationsView` · `npm --prefix client run typecheck`

**Commit:** `feat(breeding): show heat day 1 and day 2 (phase 25)`

## Slice C1: Server: settings update open cycles

**Owns:** `server/services/writes/breedingEvents.ts` (`recalcOpenCycles`), `server/services/writes/codedReference.ts` (`afterUpdate` hook), `server/services/writes/breedTypes.ts` (hook + response count), `server/routes/breedTypes.ts` (pass `recalculated_events` through), `server/tests/breedTypes*.test.ts`, `server/tests/breedingRecalc.test.ts` (new).

- [ ] `afterUpdate(ctx, before, after)` in `codedReferenceService`, run inside the update's transaction; breed types use it when any of the four timing fields changed.
- [ ] `recalcOpenCycles` per Contract C (open cycle, equals-old-computed rule, preg check positive follows its service, `updated_at`, per-event audit, `dryRun`).
- [ ] Tests: preg check days 35 → 60 moves `expected_preg_check` of an open-cycle AI by 25 days and leaves next heat, calving, dry-off; dry-off 60 → 45 moves `expected_dry_off` 15 days later on the AI **and** on its `preg_check_positive`; a calved cow's old AI unchanged; sold/dead cow unchanged; a hand-edited date unchanged; another breed's cows unchanged; other farm unchanged; a cow past her calving date with no calving logged is still recalculated; a heat now dated in the past within 30 days shows in Needs Attention, one already replaced by a later event doesn't; `dryRun` changes nothing; name-only edit runs no recalc; changed rows come back on an incremental `/api/sync/pull`.

**Verify:** `npm test -- --testPathPatterns="breedTypes|breedingRecalc|architecture"` · `npm run test:mysql`

**Commit:** `feat(breeding): breed timing changes move open cycles' dates (phase 25)`

## Slice C2: Admin UI + one-off script

**Owns:** `client/src/views/admin/BreedTypeManagement.vue` (hint + toast), `client/src/stores/breedTypes.ts` (pass the count through, if needed), `client/src/tests/BreedTypeManagement.test.*`, i18n `breedTypes.timingsHint`, `breedTypes.recalculated`, `server/scripts/recalcBreedTimings.ts` (new), its test.

- [ ] Under the timing fields: "Changing these days also moves the dates of cows that are in an open cycle. Finished cycles stay as they are." (af equivalent).
- [ ] After save, when `recalculated_events > 0`: toast "Updated dates for {n} cows." Offline save (queued): toast "Cows' dates will update when this syncs."
- [ ] Script per Contract C; prints changed events (tag, field, old → new); `--dry-run` writes nothing. Test against an in-memory farm.

**Verify:** `cd client && npx vitest run src/tests/BreedTypeManagement` · `npm test -- --testPathPatterns=recalcBreedTimings` · `npm --prefix client run typecheck`

**Commit:** `feat(breeding): admin sees open cycles updated; one-off recalc script (phase 25)`

## Slice C3: Animal breed change (after Phase 24 ships)

**Owns:** `server/services/writes/animals.ts` (call on `breed_type_id` change), `server/tests/animals*.test.ts` (that case).

- [ ] On update with a changed `breed_type_id`: `recalcOpenCycles({ animalId, oldTimings: old breed (or defaults), newTimings: new breed (or defaults) })` in the same transaction.
- [ ] Tests: Holstein → Ayrshire moves the open AI's preg check and calving/dry-off; a closed cycle stays.

**Verify:** `npm test -- --testPathPatterns=animals`

**Commit:** `feat(breeding): changing an animal's breed moves its open cycle dates (phase 25)`

## Slice D: Docs + full gate + manual check

**Owns:** `CLAUDE.md` (breeding dismiss, upcoming, breed types bullets), `PLAN.md` (Phase 25 status), this file.

- [ ] CLAUDE.md: dismiss body + `dismissed_alerts`; heat window; breed timing change → open cycles (rule, `recalculated_events`); one-off script.
- [ ] Full gate: `npm test` · `cd client && npm run test:run` · `npm run lint` · `npm run format:check` · `npm run knip` · `npm --prefix client run typecheck` · `npm run test:mysql`.
- [ ] Manual (dev seed): AI a cow 21 days back → heat today with Dismiss; next day "Heat: day 2"; dismiss → preg check still due. Change the breed's preg check days → toast with count, cow's preg check moved, calved cow untouched. Same dismiss offline → syncs, nothing in SyncPanel. `npm run cron:alerts -- --dry-run` shows the heat on both days.

## Slice H: Docker harness

**Owns:** `e2e/slice25.js` (new), `e2e/slices.js` (register 25), `e2e/slice263.js` (dismiss check), `scripts/prod-e2e.js` (usage line).

- [ ] Slice 26.3 check: MariaDB has the alert dismissed = `dismissed_alerts` holds its type or `dismissed_at` is set.
- [ ] Slice 25 scenarios: a coming-up heat dismissed with no signal and on a weak signal: list drops it, the same cow's preg check stays, after sync MariaDB has `dismissed_alerts` = `["heat"]` and `dismissed_at` null, a late server answer does not bring it back; heat on day 1 and day 2 (clock), Needs Attention on day 3; a calving 45 days late shown with "days late"; admin changes the breed's preg check days: MariaDB dates moved, device shows the new date after its sync.
- [ ] `--update-from origin/main`: a dismiss queued on the old build (sets `dismissed_at`) is applied after the update.

## Slice E: Review, ship, Ayrshire one-off

- [ ] `/code-review` in a separate session. Fix findings, rebuild `client/dist`, push (deploy runs migration 049).
- [ ] On prod: `node dist/scripts/recalcBreedTimings.js --farm ANGORA --breed ayrshire --old '{"preg_check_days":35,"dry_off_days":60}' --dry-run`; show the user the list; after OK run without `--dry-run`. Log the count here.

## Not doing

- Undo a dismissal (admin can still edit the event).
- Turning existing `dismissed_at` rows into per-type dismissals.
- A "checked, not on heat" event in the cow's history (separate idea).
- Changing the hard-coded defaults for animals with no breed (see decision 5).

## Decisions (all questions answered by the user)

1. **Heat window** (2026-12-18): the expected day and the day after. Overdue from the second day after.
2. **Ayrshire dry-off** (2026-12-18): 60 → 45 days was meant. The one-off in slice E applies both changes (preg check 35 → 60, dry-off 60 → 45).
3. **Hand-edited dates** (2026-12-18): kept when a setting changes. Only dates the app calculated move.
4. **Stale open cycles** (2026-12-17): recalculate every open cycle, no stale guard (see Contract C).
5. **Cows with no breed** (2026-12-17): all Angora cows are Ayrshire; the 10 live females without a breed were set to Ayrshire (data fix done, see Progress Log).
