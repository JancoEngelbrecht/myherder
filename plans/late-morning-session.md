# Phase 30: Late morning milk session

> Status: DEPLOYED (2026-12-18). COMPLETE.

## Problem

ANGORA milks at 04:00, 10:00 and 15:00. The sessions are fixed by time, and morning ran until 10:59,
so the 10:00 milking opened the 04:00 records and could overwrite them.

## Decision

One more fixed session for every farm, no settings page:

| Session      | Stored value   | Time        |
| ------------ | -------------- | ----------- |
| Morning      | `morning`      | 00:00-08:59 |
| Late morning | `late_morning` | 09:00-11:59 |
| Afternoon    | `afternoon`    | 12:00-17:59 |
| Evening      | `evening`      | 18:00-23:59 |

Live check (2026-12-18, read-only): only ANGORA has milk records, none between 09:00 and 11:59.
No existing record changes.

## Steps

- [x] Migration 046: allow `late_morning` (MySQL: value added at the end of the enum; SQLite: table rebuilt with the wider CHECK). Down refuses while such records exist.
- [x] `server/helpers/milkSessions.ts`: the session list, day order for SQL, report label. Used by the write service, REST filter, summary and reports.
- [x] Reports: "Late Morning Avg" in milk production; discarded milk and lab sheet sort in day order and print "late morning".
- [x] Client: `deriveSession` times, history filter uses the shared list, en/af texts, help texts.
- [x] Tests: time boundaries, client/server list parity, REST create/filter/summary, sync push, reports, migration up and down (SQLite and MariaDB).
- [x] Analytics checked: every milk calculation works per day and per distinct cow, so no change was needed; a test with three milkings a day guards it.
- [x] Screen left open: `composables/useMilkSessionClock.ts`. Used again an hour after the last typed litres or choice, the screen moves to the session of the clock (message with a way back); otherwise (typing, unsaved or refused entries, a session chosen by hand) a notice with a switch button stays on screen. The time is rounded down to the quarter, so 08:53 is still morning.
- [x] Two reviews (9 + 6 findings): all fixed in code, except two that are deploy steps below.
- [x] Update rehearsal on MariaDB: live version with unsent milk, then this version. Nothing lost, changed or doubled.
- [ ] Deploy outside milking times.

## Deploy steps

1. Widen the enum on production first, while the old version runs (additive, the old code ignores it):
   `ALTER TABLE milk_records MODIFY COLUMN session ENUM('morning', 'afternoon', 'evening', 'late_morning') NOT NULL`.
   The deploy starts the new server before its migration step is certain to have run, and MariaDB in
   non-strict mode saves an unknown enum value as blank without an error. Migration 046 then repeats it harmlessly.
2. Deploy outside all ANGORA milkings (04:00, 10:00, 15:00).
3. Check the column and that no row has a blank session.
4. Every ANGORA phone must leave the milk screen and open the app again before the next 10:00 milking: the
   milk screen never updates itself while open. An old phone still writes 09:00-10:59 as morning and 11:00-11:59
   as afternoon, next to late morning records from updated phones (counted twice, no clash).
5. Milk saved with the workaround times (10:00 under 11:00, 15:00 under 18:00) moves to its own session afterwards.

Plans 25 and 29 also name migrations 046-048: they take the next free numbers.
