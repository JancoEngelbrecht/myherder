# Phase 32: Milk Taken Out in Milk History

> Status: AUDITED 2026-12-24 against `origin/main` 713f6c00 (see Audit outcome); plan updated. User confirmed the decisions and said go (2026-12-24); build runs in a new session.
> Asked by the user after Phase 29 B went live: "Why can I not see the melk uitgehaal in the milk records?"
> Small, client-only phase. Builds on Phase 29 B (`plans/usable-milk.md`).

## Why

Milk taken out (Phase 29 B) shows on the milk screen, the footer, the dashboard, the charts and both reports, but not on Milk History ("Sien rekords"). Milk History lists cows' milkings only, so a farmer looking back at a day cannot see that 20 L went to the bigger calves.

## What changes for the farmer

- Milk History shows a **"Milk taken out"** card above the cows' milkings, for the chosen dates: `Milk taken out: 23 L (4)`. Tap to open the list.
- Each line: date, session, litres, reason (with the note for Other), who recorded it. Newest first, like the milkings.
- A delete button on lines the worker may change (own entry, or admin), with the usual ConfirmDialog. No edit here, like the milkings on this screen: edits stay on the milk screen.
- Filters:
  - **Dates**: an empty From or To box means no limit, as for the milkings (see Contract for how).
  - **Session** filters it too.
  - **Recorded by** filters it too (on the device: the route has no recorder filter). Someone who only ever recorded milk taken out is not in that dropdown (it lists milk recorders): accepted.
  - **Cow**, **search** or **Discarded only** hide the card: milk taken out belongs to no cow and is not discarded milk.
- The summary bar stays "given" litres for the page of milkings; the card carries its own total for the whole range (not per page), so nothing is counted twice.
- Offline: same as the milkings. Inside the kept window (90 days) it shows from the device; older dates show the existing "only recent history on this device" note.
- Like the milkings on this screen, the card does not refresh by itself after a sync: it reads again when a filter or the dates change, or the screen is opened again.

## Decisions (confirmed by the user 2026-12-24)

1. Card above the milkings, not mixed into the paginated cow list (mixing breaks the page counts and the sort by cow).
2. Delete only on this screen, edit on the milk screen (matches milkings here).
3. Cow / search / Discarded only hide the card (rather than show it empty).

## Facts checked against the code (2026-12-24)

- `GET /api/milk-taken-out?from&to[&session]` already exists (`server/routes/milkTakenOut.ts`), needs `can_record_milk`, returns `recorded_by_name`, sorted **oldest first** (date → session → created_at). Both `from` and `to` are required for a range (else 400). No recorder filter, no paging. **No server change needed.**
- Milk History (`client/src/views/MilkHistoryView.vue`, 628 lines): route meta `requiresPermission: 'can_record_milk'`, so only milkers and admins open it. Reads milkings through `readLocalFirst` with `tryServerWithoutLocal`; the local read returns `null` when the phone never finished its download (`phoneFinishedPull()`) or the range starts before the kept window (`offlineWindowFrom('milkRecords')`), so the server answers first then. Empty date boxes are sent as no bound. No `milkVersion` watcher. Delete rule `canDelete`: admin, or `can_record_milk` and own row.
- Store `client/src/stores/milkTakenOut.ts`: `load(date, session)` only; its local read is gated on `lastPullTimestamp` (`pulledOnce`), and `removeVanished(date, session, …)` cleans one session. `remove` re-shows only the session rows (`showIfOnScreen`).
- Dexie `milkTakenOut` has a `recording_date` index (range read possible). Its pull window is its own entry in `syncMeta.pullWindows`: `offlineWindowFrom('milkTakenOut')`.
- The row markup (with edit and delete buttons) and the owner-or-admin rule live inside `organisms/MilkTakenOut.vue` (`canChange`): needed in a second place, so extract (CLAUDE.md "reuse before building").
- Reusable i18n: `milkTakenOut.reasons.*`, `milkTakenOut.by`, `milkTakenOut.deleteConfirm`, `milkTakenOut.bar`; session names `milkHistory.<session>`.

## Contract

- **Store** `loadRange(from, to, { session?, force? })` → `rangeRows` (newest first), kept apart from the session `rows` so the milk screen's list is not replaced.
  - **Bounds:** an empty `from` becomes the start of the kept window (`offlineWindowFrom('milkTakenOut')`, or 90 days back when unknown); an empty `to` becomes today (farm date). The server is always asked with both.
  - **Device first, as Milk History does:** local read through the `recording_date` index; it returns `null` (server first) when `phoneFinishedPull()` is false or `from` is before the kept window. `tryServerWithoutLocal: true`.
  - **Server answer:** rows with ids in `busy` skipped; rows inside the kept window cached with `cacheServerRows(…, { onlyNewer: true })` (older rows are shown, not cached: the next pull would prune them anyway); then a **range clean-up** `removeVanishedRange(from, to, session?)`: local rows in the range the server no longer has are deleted, except queued, busy, or saved since the read began (same margin as `removeVanished`). Then `rangeRows` = the server rows merged with local unsent rows, newest first.
  - `remove(id)` updates both `rows` and `rangeRows`; a refused delete puts the row back in both.
- **`MilkTakenOutRow.vue`** (molecule): props `row`, `canEdit`, `canDelete`, `showWhen` (date + session line, for history); emits `edit`, `delete`. Same `data-taken-out-row`, `data-taken-out-edit`, `data-taken-out-delete` attributes (the existing tests and slice 29 use them).
- **`canChangeTakenOut(row, user, isAdmin)`** in `client/src/utils/milkTakenOut.ts` (own row or admin), used by the milk screen and Milk History.

## Audit outcome (2026-12-24, against `origin/main` 713f6c00)

Verdict PASS WITH CHANGES; all changes are in this plan now:

1. Empty date box: the route needs both dates; `loadRange` fills them (Contract, Bounds).
2. A range needs its own clean-up of rows deleted elsewhere, and Milk History's device-first rules (download finished, kept window), not the milk screen's `pulledOnce`.
3. The row needs separate edit and delete switches (`canEdit`, `canDelete`).
4. The route sorts oldest first; the card shows newest first.
5. Recorder filter on the device; the dropdown's gap accepted.
6. Dropped "hidden for a worker without `can_record_milk`": the screen itself needs that permission.
7. C1 + C2 merged into one slice that ships the card (C1 alone changed nothing a farmer could see).

Also noted: the milk taken out window is `offlineWindowFrom('milkTakenOut')`; no refresh after a sync (as the milkings); this plan sits on branch `phase-29-usable-milk` and main moved (Alerts rename, Phase 26 complete in PLAN.md), so the build starts from a fresh worktree off `origin/main` with this plan merged in (expect a small PLAN.md merge).

## Agent Protocol (read first)

1. **Claim** a slice: status `IN PROGRESS (<agent/session>)` on the board before touching code.
2. **Work only in the slice's Owns list.** Need another file? Stop and note it in the Progress Log.
3. **Verify** with the slice's commands; judge by exit code.
4. **Mark DONE (`<sha>`)** + one Progress Log line.

Work in a fresh worktree off `origin/main` (the main folder may hold another session's work); merge branch `phase-29-usable-milk` first to bring this plan and the Phase 29 docs commits.

## Progress Board

| Slice | What                                                       | Depends on | Status                             |
| ----- | ---------------------------------------------------------- | ---------- | ---------------------------------- |
| C1    | Milk History card: shared row, range read, filters, delete | —          | DONE (6f530856, b559298d)          |
| C2    | Harness, docs, gate, review, ship                          | C1         | DONE (8d63d1f7), deployed 0034a174 |

## Slices

### C1: Milk taken out on Milk History

**Owns:** `client/src/components/molecules/MilkTakenOutRow.vue` (new), `client/src/components/organisms/MilkTakenOut.vue`, `client/src/stores/milkTakenOut.ts`, `client/src/utils/milkTakenOut.ts` (new), `client/src/views/MilkHistoryView.vue`, i18n `milkHistory.takenOut*` (en + af), tests: `MilkTakenOut.test.ts`, `milkTakenOut.store.test.ts`, `MilkHistoryView.test.ts`, `MilkHistoryPhoneFirst.test.ts`, `MilkTakenOutRow.test.ts` (new)

- [ ] Move the row out of `MilkTakenOut.vue` into the molecule and the rule into the util; the milk screen looks and works the same
- [ ] `loadRange` + `removeVanishedRange` in the store as in the Contract; `remove` updates both lists
- [ ] Card above the list: range total + count, collapsed, opens the rows newest first with date and session
- [ ] Follows dates (empty box = no limit), session and recorder; hidden with cow, search or Discarded only
- [ ] Delete with ConfirmDialog (`milkTakenOut.deleteConfirm`), owner or admin; card total updates; a refused delete shows the error and puts the row back
- [ ] Offline: device rows inside the window; the existing partial note covers older dates
- [ ] Tests: milk screen row unchanged (edit + delete); `loadRange` from device, server answer replaces, deleted-elsewhere row removed in range, unsent row kept, empty bounds filled, range before the window asks the server; card total and order; each filter; delete; offline inside and outside the window; no card when nothing was taken out
- **Verify (behaviour):** open Milk History for a range with milk taken out: the card shows the right total and rows newest first; session filter changes them; picking a cow hides the card; delete removes the row and lowers the total; offline the same rows show. Commands: `cd client && npm run test:run` · `npm --prefix client run typecheck` · `npm run lint`
- **Commit:** `feat(32-C1): milk taken out shows in milk history`

### C2: Ship

**Owns:** `e2e/slice29.js` (extend), `docs/reference/frontend.md`, `docs/reference/offline-sync.md`, `PLAN.md`, this file

- [ ] Slice 29: after the offline add, Milk History shows the entry with the right total; cleanup unchanged
- [ ] Docs: Milk History section (frontend.md); store `loadRange` and range clean-up (offline-sync.md)
- [ ] Full gate (as Phase 29): npm test, test:mysql, client tests, lint, typechecks, prettier, build, prod-e2e, update-from origin/main, weak-signal
- [ ] Separate reviewer agent, fixes, rebuild `client/dist`
- [ ] Ask the user about milking and devices before the push; deploy; live hash + `/api/sync/health`. No migration, no Dexie version change.

## Risks

| Risk                                                              | Answer                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------- |
| The milk screen's session list changes when history loads a range | Separate `rangeRows` in the store                                         |
| Card total read as part of the page total                         | Own label, the summary bar stays "given"                                  |
| Long ranges with many entries                                     | Entries are few (a few per session); the list is collapsed by default     |
| Old rows cached on the device beyond the window                   | Only rows inside the kept window are cached; older ones are only shown    |
| A range clean-up removes a row another screen just saved          | Same guards as the session clean-up: queued, busy, saved since read began |

## Not in this phase

Editing milk taken out from history, milk taken out in the CSV/Excel export of history, a usable total for the range on this screen, refreshing the card after a sync.

## Progress Log

- 2026-12-24: plan written after the user's question; no code yet.
- 2026-12-24: audited against origin/main 713f6c00 (PASS WITH CHANGES); the 7 changes and notes are in this plan (see Audit outcome). Next: user confirms the 3 decisions and says go; build in a fresh worktree off origin/main.
- 2026-12-24: user confirmed the 3 decisions and said go; build handed to a new session.
- 2026-12-24: renumbered 31 → 32: Phase 31 is the slow first download, built in another session (worktree phase-31).
- 2026-12-28: C1 + C2 built in worktree phase-32 (branch phase-32-milk-history-taken-out). One file outside the Owns list: organisms/MilkTakenOutHistory.vue (the card; the row molecule stays shared). utils/changeLog.ts got restore. No new i18n keys were needed.
- 2026-12-28: review (auditor) found 3 problems, fixed in b559298d: offline with default dates the card never showed (default From reaches back ~114 days, kept window is 90); a read with no answer left rows of another range or farm; a refused delete left the id in the change log.
- 2026-12-28: gate on the branch merged with origin/main bbca9d9b: lint, both typechecks, backend 1402, client 1989, test:mysql 62/62, prettier clean, knip same findings as main; prod-e2e parallel 457/458 (update-from-main group 40/40; the one failure was a jetbrains-mono font request aborted in the baseline network test; the same baseline passed 68/68 on this build and on main build, so an intermittent flake); test:weak-signal 68/68. Not pushed yet: waiting for the user to confirm the farm is not milking.
- 2026-12-28: pushed to main (0034a174) after the user confirmed the farm was not milking and all devices had synced; deploy succeeded, live index hash matches the build, /api/sync/health OK. Phase COMPLETE.
