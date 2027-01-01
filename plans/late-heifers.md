# Phase 34: Late Heifers (replaces "Ready to breed")

Branch `phase-34-late-heifers`, worktree `C:/projects/myherder.worktrees/phase-34` (from origin/main 77f34388).

## Why

"Heifers ready to breed" lists every heifer 15+ months old that has no recorded service. On ANGORA the bull runs with the herd, so no service is ever recorded and the list never gets shorter. A heifer the vet has scanned as pregnant stays on it too. The team can't act on it.

## What changes

1. **New rule.** A heifer is on the list when all of these are true:
   - female cattle, has a dob, not sold or dead
   - life phase is calf or heifer, so she has never calved
   - **18 months or older** (a fixed age: breed `heifer_min_months` no longer counts here)
   - status is **not `pregnant` and not `dry`**, so a positive pregnancy check takes her off. Status follows the newest event (Phase 20E), so a later abortion or negative check puts her back.
   - A recorded service **no longer** takes her off: until the vet confirms her pregnant, she still counts as late.
2. **New name.** "Late heifers" / "Laat verse". The item shows her age in months, e.g. "19 months, not confirmed pregnant".
3. **Off by default.** This covers the phone alert, the list on the Notifications screen, the filter chip and the Breeding hub badge. An admin switches it on in alert settings.
4. **Internal code stays `heifer_ready`** (settings, mutes, push deliveries, `?type=`). Result key stays `heifersReady`. Only the rule and the labels change, so there's no new sync entity and no rename across the stack.

## Steps

### S1: Server rule + off by default

- `server/services/breedingDueService.ts`: in `heifersReadyQuery`, drop the `SERVICE_EVENTS` not-exists and the breed breeding age. Add `whereNotIn('a.status', ['pregnant','dry'])` and `LATE_HEIFER_MONTHS = 18`. Items carry `late_since` (the date she turned 18 months) and `age_months`; drop `ready_date`. `days_ahead` no longer applies, so everyone 18+ months old is listed.
- `server/services/breedingAlertSettings.ts`: `defaultSettings()` sets `heifer_ready.enabled = false`.
- `server/routes/breedingEvents.ts` `/upcoming`: return `heifersReady: []` when `settings.types.heifer_ready.enabled` is false. The cron already skips types that are switched off: check that.
- Migration `053_late_heifers_off.js` (052 is the latest on main; recheck at build time): set `heifer_ready.enabled = false` in every stored `breeding_alert_settings.types` JSON. This covers farms that have already saved their settings. `down` is a no-op.
- `server/helpers/pushText.ts`: EN "{n} heifer late / {n} heifers late, not pregnant"; AF "{n} vers laat / {n} verse laat, nie dragtig nie".

### S2: Offline mirror + screens

- `client/src/utils/breedingUpcoming.ts` `deriveHeifersReady`: the same rule as S1 (parity). Add a DeriveOptions flag `heifersOn`; when it's off, return `[]`.
- **The device must know about the switch.** The list is usually built on the device (`deriveFromPhone`), not taken from the server, so the server's `[]` alone won't hide it. In `client/src/stores/breedingEvents.ts`, `refreshWindows()` already saves the farm's alert settings to `db.syncMeta` under `breedingAlertWindows`. Save `heifer_ready.enabled` there too (e.g. `heifersOn: true|false`), not in localStorage. `deriveFromPhone` reads it and passes `heifersOn`. If it's missing (settings never fetched), treat it as off.
- `BreedingNotificationsView.vue`: label uses `age_months` (`heiferLabel`, line ~212). **The time filter:** `isInTimeRange(i.ready_date)` (line ~414) and `matchesTimeRange(i.ready_date, range)` (line ~462) rely on `ready_date`, which is gone. Late heifers ignore the time filter and always show. _(Built: filtered on `late_since` instead, so they show under Anytime and Today like other overdue items; showing them under "Tomorrow" made no sense.)_ Hide the chip and section when the list is empty.
- `AnimalReproView.vue` (line ~257, `muteTypes`): the `heifer_ready` mute switch now hides when she's pregnant or dry, or has calved. It no longer hides on a service.
- `BreedingAlertSettings.vue`: hide the "days ahead" field for `heifer_ready`, but still send its `days_ahead` on save (the PUT Joi requires it).
- i18n en + af: `heifersReady`, `heiferReady`, `heiferReadyIn` → new texts (`heiferLate: "{months} months, not confirmed pregnant"`), `typeDesc.heifer_ready`: "Heifers 18 months or older that are not confirmed pregnant."

### S3: Tests + docs

- Server `breedingDue.test.ts`: on at 18 months, not at 17; a served heifer stays on; a pregnant or dry heifer is off; calved → off; switched off → `/upcoming` empty. `breedingAlertSettings.test.ts`: default off. `breedingAlertSender.test.ts`: off sends nothing, on sends the new text.
- Client `breedingEvents.store.test.ts` (same cases; flag off or missing → empty list; flag saved by `refreshWindows`), a `matchesTimeRange` case showing late heifers in every time range, the AnimalReproView mute switch, `BreedingNotificationsView.test.ts`, `BreedingAlertSettings.test.ts`.
- `docs/reference/breeding.md`: update the `heifersReady` line and the alert type description.

## Agent protocol

Claim a step on the board → do it → run Verify → commit only the paths that step owns → mark DONE with the sha.

| Step | Depends on | Owns                                                                                                                                                                                                                                                                 | Status |
| ---- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| S1   | -          | `server/services/breedingDueService.ts`, `server/services/breedingAlertSettings.ts`, `server/routes/breedingEvents.ts`, `server/helpers/pushText.ts`, new migration                                                                                                  | DONE   |
| S2   | S1         | `client/src/utils/breedingUpcoming.ts`, `client/src/stores/breedingEvents.ts`, `client/src/views/BreedingNotificationsView.vue`, `client/src/views/AnimalReproView.vue`, `client/src/components/organisms/BreedingAlertSettings.vue`, `client/src/i18n/{en,af}.json` | DONE   |
| S3   | S1, S2     | the tests above, `docs/reference/breeding.md`                                                                                                                                                                                                                        | DONE   |

**Never touch:** files from other branches still in flight (phase-31, phase-32, phase-33 auto-tags, late-morning). PLAN.md on main stops at Phase 23, so expect a merge conflict on this phase's link.

**Verify:** `npm test -- --testPathPatterns=breeding`, `cd client && npx vitest run src/tests/breedingEvents.store.test.ts src/tests/BreedingNotificationsView.test.ts src/tests/BreedingAlertSettings.test.ts`, `npm run lint`, `npm run typecheck`, `npm --prefix client run typecheck`, `npm run test:mysql` (migration).

**Commit:** `feat(breeding): late heifers replace ready to breed, off by default`

## Open questions

- None. User decided 2026-12-29: 18 months, a positive vet scan clears her, off by default.

## Progress log

- 2026-12-29: plan written.
- 2026-12-29: audited against origin/main 77f34388. Added 6 fixes: offline file path, switch saved in syncMeta, device-side hiding, time filter, mute switch, migration 053.
- 2026-12-29: built S1-S3 in one session (server 1412, client 1994 tests green, typechecks, lint clean). One change from the plan: the time filter (see S2). Next: /code-review, then deploy.
- 2026-12-29: /code-review: no important findings. Pushed to main c41dd87a, deploy green, migration 053 ran on prod (ANGORA heifer_ready off).
