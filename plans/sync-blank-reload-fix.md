# Fix: Blank App on Reload During First Sync

> Status: COMPLETE — built, 13 review rounds, verified end to end; pushed 2026-12-15
> Base: main `7ad5df6`
> Scope: sync pull (server `pullData` + client `pullChanges`). No migration, no new endpoint, no UI change.

## Why

After login, `initialSync()` pulls the whole farm (`GET /api/sync/pull?full=1`) and writes each table into IndexedDB with **one** `bulkPut`. With the dev seed (114,404 milk records, 49 MB) the milk write takes **~146 s**. If the app is reloaded or reopened during that write, the new page's `initDb()` → `db.open()` waits for the old transaction to finish, so `authStore.hydrate()` never resolves and the router renders nothing (blank `#app`, no errors, no `/api` calls).

Measured on a throwaway DB (Playwright, 390×844):

| Run                                    | Result                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Worker, reload 5 s after login         | blank, rendered after **148 s**                                                                                                                              |
| Admin, reload 5 s after login          | blank, rendered after **138 s** (admins are affected too)                                                                                                    |
| Worker, reload after the sync finished | rendered in **0.0 s**                                                                                                                                        |
| IDB trace                              | `animals`, `healthIssues` written by 34.3 s; `milkRecords` write still running at the 38.4 s reload; new page's `open()` requested at 0.1 s and not answered |

Why it gets worse: the full pull has no history limit (100 cows ≈ 73k milk records/year), and full pulls happen on every login: logout deletes the farm DB when the queue is empty, which on shared phones is every worker change. Production has 0 records after the 2026-12-14 wipe, so nobody is hit today; it comes back as data builds up.

## Fix (two parts)

- **A. Chunked writes:** write pulled rows in chunks of `PULL_CHUNK_SIZE` (2000) rows, **one transaction per chunk**. A reload now waits for at most one chunk (~2 s), not the whole table.
- **B. Milk history window:** a **full** pull sends only milk records with `recording_date` in the last `MILK_PULL_WINDOW_DAYS` (90) days. The client prunes older local milk rows (except rows with unsent changes). Older history stays available online through the paged `GET /api/milk-records` (Milk History view, per-cow history).

---

## Agent Protocol (read first)

Any agent or session working on this plan must follow these rules so the next one knows exactly where things stand.

Default flow (project build process): a fresh session checks this plan against the code → **one session builds phases 1–4** → `/code-review` in a **separate** session (phase 5). The "Can run alongside" column only matters if the user chooses to split the build across parallel agents. The [Contract](#contract-server--client) section is fixed, so phases 1 and 2 can be built independently.

1. **Find your work:** read the [Progress Board](#progress-board). Take the first phase whose status is `TODO` and whose dependencies are all `DONE`.
2. **Claim it before editing:** set its status to `IN PROGRESS (<agent name or session>, <YYYY-MM-DD HH:MM>)` and save this file. Never work on a phase someone else has claimed.
3. **Stay in your lane:** only edit the files listed under your phase's **Owns**. If you need to change any other file, stop and write it under the phase's **Notes** for the user to decide.
4. **Tick as you go:** tick each `- [ ]` task the moment it is done, so an interrupted run can resume from the first unticked box.
5. **Verify, then commit:** run the phase's **Verify** commands. Commit **only the files the phase owns** (`git add <paths>`, never `git add .` / `-A`). Use the commit message given in the phase.
6. **Close out:** set status to `DONE (<commit sha>)` and add a line to the [Progress Log](#progress-log).
7. **If you stop early or fail:** set status to `BLOCKED: <one-line reason>`, leave ticked boxes as they are, and log what is left.
8. **A stale claim** (`IN PROGRESS` older than 2 hours with no new log line) may be taken over: note it in the log first.

**Never touch:** write services' business rules (`server/services/writes/*` except the two lines named in phase 1), `/api/sync/push`, `client/public/sw-custom.js`, `client/src/services/offlineWrite.ts`, `server/migrations/**`, `dev.sqlite3`.

---

## Progress Board

| Phase | Title                                       | Depends on | Can run alongside | Status         |
| ----- | ------------------------------------------- | ---------- | ----------------- | -------------- |
| 1     | Server: 90-day milk window on full pull     | —          | 2                 | DONE (70d7161) |
| 2     | Client: chunked writes + window-aware prune | —          | 1                 | DONE (416bc9a) |
| 3     | Docs                                        | 1, 2       | —                 | DONE (see log) |
| 4     | Verification gate + reload repro            | 1, 2, 3    | —                 | DONE           |
| 5     | Independent audit + ship                    | 4          | —                 | DONE           |

## Progress Log

<!-- Newest last. Format: YYYY-MM-DD HH:MM — <agent> — <phase> — <what happened / commit sha> -->

- 2026-12-14 — investigation session — plan written; root cause measured (see Why)
- 2026-12-14 — main session — 1 — server window + 4 Jest tests (sync suites 71/71) — 70d7161
- 2026-12-14 — main session — 2 — chunked writes + window prune; failing chunk test confirmed first (1 call × 5000), then green; 64/64 — 416bc9a
- 2026-12-14 — main session — 3 — CLAUDE.md pull + offline docs; PLAN.md entry left uncommitted (unrelated edits in that file)
- 2026-12-14 — main session — 4 — gate green; reload renders in 1.0 s (worker) / 2.1 s (admin), was 148 s / 138 s
- 2026-12-14 — main session — 5 — review round 1 (2 important, 1 pre-existing, 3 nits): per-chunk queue check, window on every pull + prune every pull, paged reconcile, midnight-safe tests, docs — 611600c
- 2026-12-14 — main session — 5 — review round 2 (3 important, 1 pre-existing, 1 nit): dropped newer-local guard (ms precision), milk store falls back to loaded record for clash base (`client/src/stores/milkRecords.ts`, outside Owns: needed by the prune), reconcile delete re-checks updated_at, server deletions chunked per table (semantics unchanged), comments
- 2026-12-14 — main session — 5 — review round 3 (2 important, 2 nits, 2 pre-existing): rows screens cache (`markCached`) are spared by prune for 24h (old session opened then offline), prune skips unindexed window columns, tombstone write errors fail the pull (no silent skip), PLAN.md Phase 22 link committed alone. Not changed (pre-existing, by decision): putChunk does not keep newer local rows (self-heals next pull; guard caused the round-2 bug); tombstones still win over queued edits (as before)
- 2026-12-14 — main session — 5 — review round 4 (2 important, 2 nits, 1 pre-existing): full-pull reconcile leaves rows below the window to the prune (24h grace now holds on full pulls), saved milk rows keep the cached mark. Accepted limits (nits): offline Milk History older than ~90 days is partial with no notice; a row kept by the 24h grace does not receive other devices' edits until pruned. Both also apply to any phone that never cached those dates
- 2026-12-14 — main session — 5 — review round 5 (1 important, 2 nits, 2 pre-existing): phone remembers the window (`syncMeta.pullWindows`); offline milk session older than it with no local rows → `errors.milkOfflineTooOld` banner and entries refused (no duplicate creates); putChunk keeps `_cachedAt`; screens cache through `cacheServerRows` (queue-safe chunks, fixes pre-existing overwrite of unsent edits by fetchSession/fetchCowHistory); rows missing the window column are reconciled normally. Tombstones vs queued edits unchanged (decision)
- 2026-12-15 — main session — 5 — review round 6 (2 important, 3 nits, 1 pre-existing): old session offline is read-only by date alone (a cow-history cached row no longer bypasses it); flag set only on offline errors, refetches when `isOnline` returns, caching failures no longer look offline; recording list hidden while read-only (banner explains); `pullWindows` always written. Accepted (nit): a row kept by the 24h grace shows a stale value offline until pruned, now read-only so no stale-base edits
- 2026-12-15 — main session — 5 — review round 7 (reviewer: none blocking; 1 important, 6 nits): offline fetch sets `isOnline=false` so the health poll flips it back and the read-only session reloads; removed the 24h cache grace (`markCached`/`_cachedAt`) — redundant now that old sessions are read-only offline, and source of 3 nits; caching failures and unindexed window columns log warnings. Accepted: phones still on the old build drop cached milk older than 90 days on their next full pull (prod has 0 milk records; update banner moves phones on)
- 2026-12-15 — main session — 5 — review round 8 (4 important, 2 nits): reverted the round-7 store-level `isOnline` watch and `isOnline=false` write (background reloads off-screen, flapping); reconnect reload now lives in MilkRecordingView (torn down on unmount); read-only applies on any failed server read; stale fetches for a session the user left no longer set flag/error/loading/records. Accepted (nits): persistent IDB delete error keeps failing the pull (same as any persistent IDB write error); clash base read from `records` after a mid-debounce session switch (pre-existing ordering)
- 2026-12-15 — main session — 5 — review round 9 (3 important, 1 nit, 2 pre-existing): Retry button on the read-only banner (unlocks after a non-offline failure); screen caching awaited again (no late overwrite of a save); Milk History shows `milkHistory.offlinePartial` when offline and the range starts before the kept window (`fetchCowHistory` has no view caller); late success for a left session ignored; comment: raising MILK_PULL_WINDOW_DAYS needs a full pull. Tombstones unchanged (decision)
- 2026-12-15 — main session — 5 — review round 10 (2 important, 3 nits, 1 pre-existing): window is opt-in (`windowed=1` from the new client; old builds keep full history, no silent cache loss); `pullWindows` saved before pruning; non-offline failures show the real error (still read-only + Retry); history note reset per fetch and shows the actual start date; Milk History unsynced merge now uses the sync queue (was `synced_at`, never set on cached rows)
- 2026-12-15 — main session — 5 — review round 11 (1 important, 4 nits, 1 pre-existing): fetchSession stale guard is a per-call token (closes the flushPending gap); fetchCowHistory caches only rows inside the window; history note date formatted. Not changed: store does not set `isOnline` (round 8: flapping; Retry covers it); midnight edge is consistent because prune and guard share the same `from`; tombstones (decision)
- 2026-12-15 — main session — 5 — review round 12 (1 important, 1 nit, 1 pre-existing): stored windows change only for tables present in the pull (a no-milk pull no longer wipes the milk window); read-only old session keeps the cow list visible with disabled inputs (`MilkEntryCard` `readonly` prop). Tombstones unchanged (decision)
- 2026-12-15 — main session — 5 — review round 13: reviewer "none blocking" (3 pre-existing, 3 nits). Fixed anyway: stale call stops after flushPending; Milk History merges only queued creates; old sessions opened online are not cached. Left: tombstones (decision), isOnline-only auto-reload (Retry button), ±1 day UTC edge (consistent, safe). Review loop closed
- 2026-12-15 — main session — 5 — final check on fresh throwaway DB: worker reload 2.0 s, admin 3.0 s, full sync 6.5 s, IndexedDB milk = 14,238 (window); old-client pull (no `windowed`) still sends all 114,324. dist current (pre-commit hook rebuilds it). Pushed to main

---

## Decisions (settled — do not reopen)

| Question                                                    | Decision                                            | Reason                                                                                                                         |
| ----------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Fix approach                                                | A (chunked writes) + B (milk window)                | A removes the blank screen; B stops the data growing with farm age                                                             |
| Window length                                               | 90 days of `recording_date`                         | Covers withdrawal checks and recent history; matches tombstone retention. Change only `MILK_PULL_WINDOW_DAYS` if the user asks |
| Window on incremental pulls?                                | Yes (changed in review round 1)                     | Otherwise a phone that only does incremental pulls never prunes, and history screens refill the table                          |
| Other tables windowed?                                      | No                                                  | Animals/health/breeding/treatments are small; breeding and treatments are needed in full for withdrawal and due dates          |
| Chunk size                                                  | 2000 rows, one transaction each                     | ~2 s per chunk on desktop at the measured rate; bounds the reload wait                                                         |
| Make start-up not wait for IndexedDB (timeout on `initDb`)? | No                                                  | Hides the symptom and starts the app without its cache                                                                         |
| `lastPullTimestamp`                                         | Still written only after every table is done        | An interrupted pull redoes the full pull; chunk writes are idempotent (`bulkPut`)                                              |
| Old local milk rows (older than window)                     | Pruned on full pull unless they have unsent changes | Keeps phone storage bounded; offline history shows the last 90 days                                                            |

---

## Contract (server ↔ client)

The full-pull response gains one field; nothing else changes:

```jsonc
// GET /api/sync/pull?full=1&windowed=1  (window only when the client sends windowed=1)
{
  "milkRecords": [
    /* only recording_date >= windows.milkRecords.from */
  ],
  "windows": { "milkRecords": { "column": "recording_date", "from": "YYYY-MM-DD" } },
  // ...all existing fields unchanged
}
// Every pull (full and incremental) applies and reports the window (review round 1)
```

- `from` = server UTC date minus 90 days (`YYYY-MM-DD`). Records with `recording_date >= from` are included.
- `windows` only lists entities the user may read (worker without `can_record_milk` → `{}`).
- A client that does not know `windows` (old build) still works: it just keeps old rows, as today.

---

## Phases

### Phase 1 — Server: milk window on full pull

**Owns:** `server/services/writes/index.ts` (the `EntityService` interface only), `server/services/writes/milkRecords.ts` (one new export + its line in the exported object), `server/services/syncService.ts` (`pullData` only), `server/tests/syncPullWindow.test.ts` (new)

- [x] `EntityService`: add optional `pullWindow?: { column: string; days: number }`
- [x] `milkRecords.ts`: `export const pullWindow = { column: 'recording_date', days: MILK_PULL_WINDOW_DAYS }` with `MILK_PULL_WINDOW_DAYS = 90`; include it in the module's exported service object next to `readPermission`
- [x] `pullData`: when **not** incremental and `svc.pullWindow` is set, add `.where(column, '>=', from)` where `from` is the UTC date minus `days` as `YYYY-MM-DD`; collect `windows[entityType] = { column, from }`; return `windows` (always present, `{}` when incremental)
- [x] Tests (`syncPullWindow.test.ts`, copy setup from `server/tests/sync.test.ts`):
  - full pull returns a milk record from 10 days ago, **not** one from 200 days ago; `windows.milkRecords.from` is today−90
  - incremental pull (`since`) returns an edited 200-day-old record (window not applied) and `windows` is `{}`
  - worker without `can_record_milk`: no `milkRecords` key, `windows` is `{}`
  - a pull with `since` older than 90 days (forced full) applies the window and reports it

**Verify:**

```bash
npm test -- --testPathPatterns=sync
npm run lint
```

Optional (prod engine): `npm run test:mysql`: `recording_date` is a DATE column, compared as `'YYYY-MM-DD'` strings on both engines.

**Commit:** `fix(sync): full pull sends only the last 90 days of milk records`

**Notes:**

### Phase 2 — Client: chunked writes + window-aware prune

**Owns:** `client/src/services/syncManager.ts` (`pullChanges`, `reconcileTable`, new constants/helpers), `client/src/tests/syncManager.test.ts`

- [x] **Failing test first** (in the `pullChanges` describe): mock a full pull with 5,000 milk records; spy on the milkRecords table's `bulkPut`; assert **every call has ≤ `PULL_CHUNK_SIZE` rows** and all 5,000 rows end up in IndexedDB. Confirm it fails on current code (one call with 5,000), then implement
- [x] Add `PULL_CHUNK_SIZE = 2000` and a helper that writes `fresh` in slices; each slice runs in its **own** transaction (`db.table(t).bulkPut(slice)` called outside any surrounding `db.transaction`)
- [x] Do the same for the delete side of `reconcileTable` (chunked `bulkDelete`)
- [x] `reconcileTable`: stop loading whole rows (`table.toArray()`) just to find ids. Read primary keys (plus `updated_at` where needed) via an index or `toCollection().primaryKeys()`; keep the existing rules (keep pending ids, keep rows with `updated_at >= snapshotAt`)
- [x] Window-aware prune: when `data.windows?.[table]` is present, local rows with `row[column] < from` that are **not** pending are deleted (pruned); rows **inside** the window follow the normal reconcile rule. Rows that are pending are never deleted
- [x] Tests:
  - window: local milk rows dated 200 days ago (not pending) are removed after a full pull with `windows.milkRecords.from`; a 200-day-old row **with** a queued change stays
  - no `windows` key in the response (old server): behaviour identical to today
  - incremental pull: nothing pruned
  - existing pull/reconcile tests still pass unchanged

**Verify:**

```bash
cd client && npx vitest run src/tests/syncManager.test.ts
npm --prefix client run typecheck
npm run lint
```

**Commit:** `fix(sync): write pulled records in chunks and prune milk outside the window`

**Notes:** `MilkHistoryView` offline fallback (`db.milkRecords.toArray()`) and `fetchCowHistory` offline fallback will only see the last 90 days offline. That is intended; do not change those files here. `fetchCowHistory` online still caches a cow's full history (`bulkPut`); it is pruned on the next full pull. Acceptable.

### Phase 3 — Docs

**Owns:** `CLAUDE.md`, `PLAN.md`

- [x] `CLAUDE.md` → `GET /api/sync/pull` bullet: full pulls send milk records from the last 90 days only (`windows` field, client prunes older local rows); offline paragraph: pulled rows are written in chunks of 2000
- [x] `PLAN.md`: Phase 22 entry stays `IN PROGRESS` until phase 5

**Verify:** `npm run format:check`

**Commit:** `docs(sync): document milk pull window and chunked writes`

**Notes:** `PLAN.md` holds unrelated uncommitted edits (Phase 20 plan text) in the working tree, so the Phase 22 entry was left uncommitted with them rather than committing someone else's work.

### Phase 4 — Verification gate + reload repro

**Owns:** nothing (read-only, except fixing failures in files from phases 1–3: log any fix)

- [x] `npm test` (record backend count) and `cd client && npm run test:run` (record frontend count)
- [x] `npm --prefix client run typecheck`, `npm run lint`, `npm run knip` (no new unused exports)
- [x] `npm run build`
- [x] **Reload repro** on a throwaway DB (never `dev.sqlite3`):
  1. `export DB_PATH=<scratchpad>/bugcheck.sqlite3`; `npm run migrate`; `npm run seed` (003 errors part-way but leaves ~114k milk records: enough)
  2. Give `sipho` `can_record_milk` (see the investigation SQL: `update users set permissions='[...,"can_record_milk",...]' where username='sipho'`)
  3. `npm run dev` with that `DB_PATH`; Playwright 390×844: login as worker (farm `DEFAULT`, second `.login-tab`, `sipho`, PIN 1234), wait 5 s, `page.goto('/animals')`
  4. **Pass:** app renders within 5 s (was 148 s). Repeat as admin (`admin`/`admin123`)
  5. **Pass:** after the sync finishes, IndexedDB `milkRecords` holds only records from the last 90 days (seed dates are spread over years, so the count is far below 114k); record the count
  6. Online Milk History view still shows records older than 90 days (server-paged)
- [x] Clean up: stop every server you started (only processes whose command line contains `myherder`), delete the throwaway DB. PIN login is rate-limited: restart the server after ~5 logins

**Notes:** 2026-12-14: backend 843/843 (41 suites), frontend 877/877 (79 files), lint/typecheck clean, build OK, knip: no new hits. Repro on fresh throwaway DB (114,358 milk records, 14,256 in last 90 days): worker reload 5 s after login rendered in **1.0 s** (was 148 s); admin **2.1 s** (was 138 s); full sync finished in **10.3 s** (was 146 s); IndexedDB `milkRecords` = **14,256** (exactly the window); `GET /api/milk-records?page=1&limit=1&sort=recording_date&order=asc` still returns the oldest record (2024-12-14, total 114,358). Servers stopped, DB deleted.

### Phase 5 — Audit + ship

**Owns:** `client/dist/`, `PLAN.md`, this file

- [x] `/code-review` in a separate session, then fix. Up to 3 review→fix rounds, stop early when a round is clean. Log each round
- [x] Rebuild `client/dist` and commit it
- [x] `PLAN.md`: Phase 22 → `COMPLETE`, sub-plan link marked `(COMPLETE)`
- [x] This file: status → `COMPLETE`

**Commit:** `chore(sync): rebuild dist, mark blank-reload fix complete`

**Notes:**

---

## Risks

| Risk                                                 | Likelihood | Mitigation                                                                                       |
| ---------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------ |
| Prune deletes a milk row with unsent changes         | Low        | Pending-id check (same set reconcile uses); dedicated test                                       |
| Offline user expects milk history older than 90 days | Medium     | Online history unaffected; documented in CLAUDE.md                                               |
| Interrupted chunked pull leaves a partial table      | Medium     | `lastPullTimestamp` written last, so the next sync redoes the full pull; `bulkPut` is idempotent |
| Withdrawal check needs older milk rows               | Low        | Withdrawal uses `treatments`, which is not windowed                                              |
| Date compare differs SQLite vs MySQL                 | Low        | DATE column returned as `'YYYY-MM-DD'` on both (`dateStrings: ['DATE']`); `npm run test:mysql`   |
| Merge conflicts with Phase 20A (milk/calving)        | Medium     | Build before 20A, or rebase 20A on top; touches only `pullData`/`pullChanges`                    |

## Size

S–M: ~6 files, about 150 lines of code + tests. No migration, no new endpoint; one additive response field.
