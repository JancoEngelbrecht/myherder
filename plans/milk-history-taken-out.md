# Phase 31: Milk Taken Out in Milk History

> Status: PLANNED 2026-12-24, not audited. Asked by the user after Phase 29 B went live: "Why can I not see the melk uitgehaal in the milk records?"
> Small, client-only phase. Builds on Phase 29 B (`plans/usable-milk.md`).

## Why

Milk taken out (Phase 29 B) shows on the milk screen, the footer, the dashboard, the charts and both reports, but not on Milk History ("Sien rekords"). Milk History lists cows' milkings only, so a farmer looking back at a day cannot see that 20 L went to the bigger calves.

## What changes for the farmer

- Milk History shows a **"Milk taken out"** card above the cows' milkings, for the chosen dates: `Milk taken out: 23 L (4)`. Tap to open the list.
- Each line: date, session, litres, reason (with the note for Other), who recorded it. Newest first, like the milkings.
- A delete button on lines the worker may change (own entry, or admin), with the usual ConfirmDialog. No edit here, like the milkings on this screen: edits stay on the milk screen.
- Filters:
  - **Session** filters it too.
  - **Recorded by** filters it too.
  - **Cow**, **search** or **Discarded only** hide the card: milk taken out belongs to no cow and is not discarded milk.
- The summary bar stays "given" litres for the page of milkings; the card carries its own total, so nothing is counted twice.
- Offline: same as the milkings. Inside the kept window (90 days) it shows from the device; older dates show the existing "only recent history on this device" note.

## Decisions to confirm at the audit

1. Card above the milkings, not mixed into the paginated cow list (mixing breaks the page counts and the sort by cow). **Recommended.**
2. Delete only on this screen, edit on the milk screen (matches milkings here).
3. Cow / search / Discarded only hide the card (rather than show it empty).

## Facts checked against the code (2026-12-24)

- `GET /api/milk-taken-out?from&to[&session]` already exists (`server/routes/milkTakenOut.ts`), needs `can_record_milk`, returns `recorded_by_name`, sorted date → session → created_at. **No server change needed.**
- Milk History (`client/src/views/MilkHistoryView.vue`, 628 lines) reads milkings through `readLocalFirst` with the pull window (`keptFromDate`, `partialOffline`); filters: dates, search, session, cow, discarded, recorder.
- Store `client/src/stores/milkTakenOut.ts` loads one date + session only (`load(date, session)`); remove goes through `writeThrough`.
- Dexie `milkTakenOut` has a `recording_date` index (range read possible).
- The row markup and owner-or-admin rule live inside `organisms/MilkTakenOut.vue`: needed in a second place, so extract (CLAUDE.md "reuse before building").

## Contract

- Store: `loadRange(from, to, { force })` → rows for `from..to` (all sessions), same queue-safe rules as `load` (device first through `readLocalFirst`, server answer cached with `cacheServerRows`, unsent/busy rows kept). Kept separately from the session rows (`rangeRows`), so the milk screen's list is not replaced.
- `MilkTakenOutRow.vue` (molecule): props `row`, `canChange`, `showWhen` (date + session line for history); emits `edit`, `delete`. Same `data-taken-out-row` attribute.
- `canChangeTakenOut(row, user)` helper (own row or admin), used by both places.

## Agent Protocol (read first)

1. **Claim** a slice: status `IN PROGRESS (<agent/session>)` on the board before touching code.
2. **Work only in the slice's Owns list.** Need another file? Stop and note it in the Progress Log.
3. **Verify** with the slice's commands; judge by exit code.
4. **Mark DONE (`<sha>`)** + one Progress Log line.

Work in a worktree off `origin/main` (the main folder may hold another session's work).

## Progress Board

| Slice | What                                        | Depends on | Status |
| ----- | ------------------------------------------- | ---------- | ------ |
| C1    | Extract row + rule; store `loadRange`       | —          | TODO   |
| C2    | Milk History card, filters, delete, offline | C1         | TODO   |
| C3    | Harness, docs, gate, review, ship           | C2         | TODO   |

## Slices

### C1: Row component, rule, range read

**Owns:** `client/src/components/molecules/MilkTakenOutRow.vue` (new), `client/src/components/organisms/MilkTakenOut.vue`, `client/src/stores/milkTakenOut.ts`, `client/src/utils/milkTakenOut.ts` (new, `canChangeTakenOut`), their tests

- [ ] Move the row markup out of `MilkTakenOut.vue` into the molecule; milk screen looks and works the same
- [ ] `loadRange` in the store, offline-first, queue-safe; `remove` updates both `rows` and `rangeRows`
- [ ] Tests: existing `MilkTakenOut.test.ts` still green; `loadRange` from device, server answer replaces, unsent row kept, range outside the window offline
- **Verify:** `cd client && npm run test:run` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `refactor(31-C1): milk taken out row and change rule shared; range read`

### C2: Milk History

**Owns:** `client/src/views/MilkHistoryView.vue`, i18n `milkHistory.takenOut*` (en + af), `client/src/tests/MilkHistoryView*.test.ts`

- [ ] Card above the list: total + count, opens the rows (date and session shown)
- [ ] Follows dates, session and recorder filters; hidden with cow, search or Discarded only; hidden for a worker without `can_record_milk` (the route answers 403)
- [ ] Delete with ConfirmDialog, owner or admin; card total updates
- [ ] Offline: device rows inside the window; the existing partial note covers older dates
- [ ] Tests: total and rows for a range; each filter; delete; offline inside and outside the window; no card when nothing taken out
- **Verify:** as C1
- **Commit:** `feat(31-C2): milk taken out shows in milk history`

### C3: Ship

**Owns:** `e2e/slice29.js` (extend), `docs/reference/frontend.md` / `offline-sync.md`, `PLAN.md`, this file

- [ ] Slice 29: after the offline add, Milk History shows the entry with the right total; cleanup unchanged
- [ ] Docs: Milk History section; store `loadRange`
- [ ] Full gate (as Phase 29): npm test, test:mysql, client tests, lint, typechecks, prettier, build, prod-e2e, update-from origin/main, weak-signal
- [ ] Separate reviewer agent, fixes, rebuild `client/dist`
- [ ] Ask the user about milking and devices before the push; deploy; live hash + `/api/sync/health`. No migration, no Dexie version change.

## Risks

| Risk                                                              | Answer                                                                |
| ----------------------------------------------------------------- | --------------------------------------------------------------------- |
| The milk screen's session list changes when history loads a range | Separate `rangeRows` in the store                                     |
| Card total read as part of the page total                         | Own label, the summary bar stays "given"                              |
| Long ranges with many entries                                     | Entries are few (a few per session); the list is collapsed by default |

## Not in this phase

Editing milk taken out from history, milk taken out in the CSV/Excel export of history, a usable total for the range on this screen.

## Progress Log

- 2026-12-24: plan written after the user's question; no code yet. Next: audit, user approves, build.
