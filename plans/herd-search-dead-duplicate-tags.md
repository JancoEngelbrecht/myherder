# Fix: Dead Animals Can't Be Found, Duplicate Tags Fail Late (Phase 24)

> Status: PLANNED — not started
> Base: main after Phase 23 (`plans/offline-stale-herd-fix.md`) is shipped
> Scope: one small server change (error code + body on duplicate tag), client herd list / milk screen / animal form / sync panel, i18n, docs. No migration, no new endpoint, no Dexie version bump.

## Why

Found on Angora on 2026-12-17 (production DB, audit log, access log).

**What happened (cow 1513, confirmed from audit_log, sync_log and the access log):**

1. 1513 (id `1b6d3b44…`, imported as 15013, renamed to 1513 at 07:01:29 UTC) is `active`, phase `cow`. Janco's phone (device `63bcbd2f…`) pulled the import and the rename in the morning (pulls 06:30, 06:49 full, 07:01:41, 07:07) and kept pulling all day.
2. Offline, he could not find 1513 on the milk screen, nor in the herd list.
   - **Herd list: explained.** Offline, the herd list ignores the search term (second bug below), so typing 1513 still showed the whole unsorted herd (~150 cows).
   - **Milk screen: most likely a partial herd on screen.** User typed `1513`, evening session. The phone's IndexedDB held her correctly, the search is a plain tag/name `includes`, and she passes `isInMilkPhase`. But the milk screen builds its list from the **shared** `animalsStore.animals`, which the herd list fills with **one page (20) or a filtered set**. On mount the milk screen calls `fetchAll()` and only falls back to IndexedDB once the request fails: on weak signal that is the axios `timeout: 15000`. Until then it lists whatever page the herd list left behind, and a search finds nothing. Coming back after creating her, the full herd had loaded → real 1513 + the local copy ("listed twice"). Not provable from server logs (offline requests leave none), but the mechanism is real: fixed by slice 4b.
   - Ruled out: the service worker. Its `/api` NetworkFirst route (`vite.config.js`, `urlPattern: /^\/api\//`) **never matches**: Workbox tests a RegExp against `url.href` (`https://…/api/…`), so no API response is ever cached. Not the cause here; tracked separately (see Not doing).
3. He created 1513 again (offline). The form had no way to know the tag was taken; the create was queued and the copy showed on the milk screen next to the real 1513 ("listed twice").
4. He recorded 3 L on the **real** 1513. At 14:05:19 the push of 9 changes came back `partial` (sync_log): 8 milk records applied, the animal create refused by `assertTagFree()` in `server/services/writes/animals.ts` → `409 "A record with that value already exists"` (code `DUPLICATE`, no `data`, so `syncService.toResult` returns `status: 'error', retryable: false`). The entry landed in Failed items with that generic text; the local copy stayed on the phone.

**While checking, more problems of the same family:**

- **Offline herd list ignores almost every filter.** `animalsStore.fetchAll()`'s offline fallback (`stores/animals.ts`, `isOfflineError` branch) applies only `status` / `exclude_status`: **no search, sex, breed, life phase, in-milk, pregnant, and no paging**.
- **Dead animals can't be found by searching.** With the status chip on "All", [`AnimalListView.vue` `loadAnimals()`](../client/src/views/AnimalListView.vue) always sends `exclude_status=dead`, **even while a search term is typed**. On Angora 781 of 929 animals are dead after the DevisaMelk import (every HISTORIES cow went in as dead), some possibly alive: a farmer searching for one of them finds nothing and will re-create her, hitting the same late 409. The user asked for this explicitly: a search must find an animal even when she's dead.

**Root causes:**

- Tag uniqueness is only checked on the server, so an offline create learns about a clash only at sync, with an unhelpful message and no link to the animal that holds the tag.
- The offline herd list does not mirror the server's list filters.
- The "hide dead" rule is applied to searches, where the user is looking for one specific animal.

The Angora data question (are some "dead" cows really alive?) is **not** code: see [Data follow-up](#data-follow-up-not-code).

## Fixes

| #   | Fix                                                                                                   | Slice |
| --- | ----------------------------------------------------------------------------------------------------- | ----- |
| 1   | Server: a taken tag answers `code: TAG_TAKEN` + the animal holding it (REST body + sync push code)    | 1     |
| 2   | Offline herd list applies the same filters as the server (search, sex, breed, phase, in-milk, paging) | 2     |
| 3   | A herd search finds every animal, dead ones included (with their Dead badge)                          | 3     |
| 4   | Milk screen: a search with no cow in milk says which animals match and why they're not listed         | 4     |
| 4b  | Milk screen never lists a partial herd: the phone's herd shows at once, the server copy replaces it   | 4b    |
| 5   | Animal form: a taken tag is caught before saving (offline from the phone's herd, online from the 409) | 5     |
| 6   | Sync panel: a failed create with `TAG_TAKEN` says the tag is in use and what to do                    | 6     |

## Facts checked against the code (2026-12-17)

- `GET /api/animals` search = `tag_number LIKE %s% OR name LIKE %s%` (`server/routes/animals.ts` ~line 91). Prod is MySQL (case-insensitive collation), dev SQLite `LIKE` is case-insensitive for ASCII: the offline mirror must be case-insensitive.
- Server list filters: `search`, `status`, `exclude_status`, `sex`, `breed_type_id`, `species_id`, `life_phase` (`lifePhaseSql()`), `in_milk` (`inMilkSql()`), `pregnant` (`status = 'pregnant'` / `<> 'pregnant'`), `dim_min/max`, `calving_after/before`, `yield_min/max`, `page`/`limit` (only when sent), sort `sortCol`/`sortOrder` (check the default before mirroring it). Total is sent in `x-total-count`.
- Client mirrors exist for phase and in-milk: `computeLifePhase()` (`utils/lifePhase.ts`), `isInMilkPhase()` / `isInMilk()` (`utils/inMilk.ts`); the milk screen already calls `computeLifePhase(c, breedTypesStore.getById(id), speciesStore.lifePhasesFor(c))`. Reuse these; never write a third copy of the rules.
- `dim_*`, `calving_*`, `yield_*` need `last_calving_date` / milk averages that the server computes per request. Cached animal rows from `/sync/pull` don't carry them (verify). Offline these filters cannot be applied honestly: slice 2 skips them and says so.
- `AnimalCard` already shows a status badge (`displayStatus()`), so a dead animal in the list is visibly Dead without new UI.
- The phone's IndexedDB holds dead animals: `GET /api/animals` (no params) and `/sync/pull` return every non-deleted animal regardless of status (verify the pull query has no status filter). So a local tag check sees dead and sold animals.
- `assertTagFree(ctx, tag, exceptId?)` is used by create and update. It throws `DomainError(409, DUPLICATE_TAG)`, code defaults to `DUPLICATE`.
- `errorHandler.ts` sends `{ error: message, ...err.body }`. `code` is **not** in the REST body for 409s today, so the client cannot tell a tag clash from other 409s. `DomainError` options: `code`, `data`, `body`, `retryable`.
- **Do not set `data` on the TAG_TAKEN error.** `syncService.toResult` turns `409 + data` into `status: 'conflict'`, and the client's conflict path deletes the local row and stores `serverData`. For a tag clash that would silently swap the farmer's new animal (and anything queued against its id) for a different, possibly dead animal. It must stay a visible `error` with `code: 'TAG_TAKEN'`.
- Phase 23 (in flight) adds `lastCode` and `label` to queue entries and a `NOT_FOUND` hint in `SyncPanel.vue`. Slice 6 follows that pattern and must wait until Phase 23 is shipped.
- `POST /api/animals/batch` already reports taken tags (409 `Some tag numbers already exist in this farm` with the list) and is online-only. Unchanged.
- Herd "All" without a search keeps hiding dead animals (Phase 20 decision: dead = history). Only a typed search changes.

## Contract (fixed: slices build against this)

- **Server:** `assertTagFree` throws `DomainError(409, 'Tag number already in use', { code: 'TAG_TAKEN', body: { code: 'TAG_TAKEN', existing: { id, tag_number, name, status } } })`. No `data`. Sync push result: `{ status: 'error', code: 'TAG_TAKEN', retryable: false, error: 'Tag number already in use' }`.
- **Client util** `client/src/utils/animalListFilter.ts`:
  `filterAnimals(animals: any[], params: Record<string, any>, ctx: { lifePhaseOf(a): string | null }): { rows: any[]; total: number; skipped: string[] }`.
  Applies `search`, `status`, `exclude_status`, `sex`, `breed_type_id`, `species_id`, `life_phase`, `in_milk`, `pregnant`, then sort + `page`/`limit` (only when sent), and ignores `deleted_at` rows. `skipped` lists the filter keys it could not apply (`dim_min`, `dim_max`, `calving_after`, `calving_before`, `yield_min`, `yield_max`) that were present in `params`.
- **Client store** `animalsStore.findTagOwner(tag: string, exceptId?: string): Promise<any | null>`: a non-deleted animal in `db.animals` whose `tag_number` equals `tag.trim()` (case-insensitive), excluding `exceptId`.
- **Client store** `animalsStore.offlineSkippedFilters: Ref<string[]>`: the `skipped` list of the last offline fetch, `[]` after an online fetch.

---

## Agent Protocol (read first)

Default flow (project build process): a fresh session checks this plan against the code → **one session builds slices 1–7** → `/code-review` in a **separate** session (slice 8). Slices share `stores/animals.ts` and the i18n files, so build them **in order** unless the board says otherwise.

1. **Find your work:** read the [Progress Board](#progress-board). Take the first slice whose status is `TODO` and whose dependencies are all `DONE`.
2. **Claim it before editing:** set its status to `IN PROGRESS (<agent or session>, <YYYY-MM-DD HH:MM>)` and save this file. Never work on a slice someone else has claimed.
3. **Work only in the slice's Owns list.** If you need to change a file it doesn't list, stop and note it in the Progress Log.
4. **Tick each step** (`- [x]`) as it's done.
5. **Run the slice's Verify commands.** All must pass.
6. **Commit only your owned paths:** `git add <paths>` (never `git add -A` / `.`: the working tree may hold another plan's uncommitted work). Use the slice's commit message. Pre-commit runs lint + typecheck; don't skip hooks.
7. **Mark DONE:** status `DONE (<short sha>)`, one line in the Progress Log.

**Never touch:** `server/migrations/**`, the Dexie schema/version in `client/src/db/*`, `client/src/services/offlineWrite.ts`, `client/public/sw-custom.js`, `dev.sqlite3`, `server/services/syncService.ts` (the conflict/error split is used as-is). Until Phase 23 is shipped: `client/src/services/syncManager.ts`, `client/src/stores/sync.ts`, `client/src/components/molecules/SyncPanel.vue`, `client/src/views/MilkHistoryView.vue`.

---

## Progress Board

| Slice | Title                                         | Depends on       | Can run alongside | Status                           |
| ----- | --------------------------------------------- | ---------------- | ----------------- | -------------------------------- |
| 1     | Server: `TAG_TAKEN` code + existing animal    | —                | 2                 | DONE (0c9bb6c)                   |
| 2     | Offline herd list mirrors server filters      | —                | 1                 | DONE (bd5102f)                   |
| 3     | Herd search includes dead animals             | 2                | —                 | DONE (f31628e)                   |
| 4     | Milk screen: "not in the milking list" hint   | 3                | —                 | DONE (cc7fc56)                   |
| 4b    | Milk screen never lists a partial herd        | 2                | —                 | DONE (af23e59)                   |
| 5     | Animal form catches a taken tag before saving | 1, 4, 4b         | —                 | DONE (2867d4a)                   |
| 6     | Sync panel hint for `TAG_TAKEN`               | 1, Phase 23 ship | —                 | DONE (4481a8b, 41b7a06)          |
| 7     | Docs + verification gate + offline repro      | 1–6              | —                 | DONE                             |
| 8     | Independent `/code-review` + ship             | 7                | —                 | REVIEWED (2364b03), push pending |

## Progress Log

- 2026-12-17: plan written (investigation of the Angora "cow not found, created twice, sync says already exists" report).
- 2026-12-17: slices 1–7 built in one session (Phase 23 shipped first).
  - Slice 1 (0c9bb6c): deviation from the plan, on purpose: the tag check ignores letter case (`LOWER(tag_number) = ?`), so `c004` is taken when `C004` exists, like the offline check.
  - Slice 4b: `fetchAll()` callers checked: herd list (paged, unchanged), animal detail / repro / breeding hub / log breeding / auth warm-up (read the herd, don't list it for recording: unchanged). `cacheFirst` added to the milk screen and to `AnimalGroupPicker` (treat a group lists the herd for recording; one-line change outside the slice's Owns list).
  - Slice 6: Clear Failed (Phase 23) removes the failed create and its local animal row. Milk/treatments queued against that local animal fail `NOT_FOUND` ("Animal not found", the cow hint) and Clear Failed removes them too. No remapping (see Not doing). Extra fix 41b7a06: the failed entry summary left out bare true/false values (`c004 · female · active · false`).
  - Slice 7 gate: backend 1195/1195, client 1323/1323, lint clean, prettier clean on changed files, typecheck 0, knip only old findings, MariaDB 48/48 files.
  - Slice 7 repro: Playwright on a throwaway SQLite DB (dev servers, offline via the browser context), 17/17 checks. Server 409 TAG_TAKEN with the holder. Online and offline herd search finds dead C004 with a Dead badge. Milk search hint `C004 · Buttercup · Dead`. Form blocks `c004` offline with an Open link, nothing queued. Stale phone (C004 removed from IndexedDB): create queued, push refused, panel shows the tag-taken hint. Clear Failed empties the queue and drops the local row; the server keeps one C004. Slice 4b: the herd list held a 1-animal search and the full herd load was held for 12 s; the milk screen listed 60 cows from the phone's herd at once, and a search found C007.

- 2026-12-17: slice 8 review (auditor agent): no blockers. Fixed in 2364b03: the milk screen loaded the session's records only after the herd request, so with the cached herd shown at once a cow could look unrecorded / off withdrawal for up to 15 s; records now load alongside. The "No active cows" text is no longer shown under the herd error banner. Left as is: the batch create duplicate check is still case-sensitive on SQLite (MySQL collation makes it case-insensitive in prod); a cached herd from an interrupted first pull counted as the full herd (fixed afterwards on the user's request: see next line).
- 2026-12-17: partial first download: the phone's herd counts as whole only after a finished pull or a saved full herd load (`syncMeta.herdSavedAt`); `cacheFirst` otherwise waits for the server, and offline the milk screen and herd list say some animals may be missing (`animals.herdIncomplete`).

---

## Slice 1 — Server: `TAG_TAKEN` code + the animal holding the tag

**Owns:** `server/services/writes/animals.ts`, `server/tests/animals*.test.ts` (or the closest existing animals test file), `server/tests/sync*.test.ts` (push section only), `CLAUDE.md` (animals API bullet only).

- [x] `assertTagFree`: select `id, tag_number, name, status` of the clashing row; throw per the Contract (`code: 'TAG_TAKEN'`, `body: { code, existing }`, **no `data`**). Keep the `DUPLICATE_TAG` constant only if something else still uses it (knip will tell).
- [x] Message text: `'Tag number already in use'` (the client translates by `code`, so text is for logs/old clients).
- [x] Tests (REST): create with a tag held by an **active** animal → 409, `body.code === 'TAG_TAKEN'`, `body.existing.id` = that animal; same for a **dead** animal (status in body = `dead`); update renaming to a taken tag → same; renaming to its own tag → 200; a soft-deleted animal's old tag is free (deleted tags are renamed, so this already holds: assert it).
- [x] Tests (sync push): create with a taken tag → `status: 'error'`, `code: 'TAG_TAKEN'`, `retryable: false`, **not** `conflict`, and no `serverData`.
- [x] Tenant check: the same tag on another farm is free (assert `existing` never leaks another farm's animal).
- [x] CLAUDE.md: add to the animals API notes: "a taken tag (any non-deleted animal, dead/sold included) → 409 `{ error, code: 'TAG_TAKEN', existing: { id, tag_number, name, status } }`; sync push returns it as a permanent `error` with `code: 'TAG_TAKEN'` (never a conflict)."

**Verify:** `npm test -- --testPathPatterns="animals|sync"` · `npm run lint` · `npm run test:mysql` (case-insensitive collation: a tag differing only in case must also be `TAG_TAKEN` on MariaDB; document what SQLite does in the test name if it differs).

**Commit:** `fix(animals): a taken tag answers TAG_TAKEN with the animal that holds it`

## Slice 2 — Offline herd list mirrors the server's filters

**Owns:** `client/src/utils/animalListFilter.ts` (new), `client/src/stores/animals.ts` (offline fallback of `fetchAll` + `offlineSkippedFilters`), `client/src/views/AnimalListView.vue` (offline notice only), `client/src/tests/animalListFilter.test.ts` (new), `client/src/tests/animals.store.test.*` (offline fallback cases), `client/src/i18n/en.json` + `af.json` (`animals.offlineFiltersSkipped`).

- [x] `filterAnimals()` per the Contract. Search: `tag_number` or `name` contains the term, case-insensitive, trimmed, sliced to the server's `MAX_SEARCH_LENGTH`. `life_phase` / `in_milk` via the existing `computeLifePhase` / `isInMilk(Phase)` helpers through `ctx.lifePhaseOf`. `pregnant` `'1'|'true'` → status `pregnant`, `'0'|'false'` → not. Sort exactly as the server's default (read `sortCol`/`sortOrder` defaults first). Paging only when `page`/`limit` are present; `total` = count before paging.
- [x] Store offline branch: build `ctx.lifePhaseOf` from `useBreedTypesStore().getById` + `useSpeciesStore().lifePhasesFor`; `animals.value = rows`, `total.value = total`, `fullHerd.value = Object.keys(params).length === 0` (a filtered offline result is not the full herd), `offlineSkippedFilters.value = skipped`. Online branches set `offlineSkippedFilters.value = []`.
- [x] Herd list: when `offlineSkippedFilters.length`, show one quiet line under the chips: "Offline: days in milk, calving date and yield filters need a connection." (no red, no banner).
- [x] Tests: each filter alone; combinations (search + sex + phase); case-insensitive search on tag and name; `exclude_status` + `status`; paging + total; `deleted_at` rows never returned; skipped list. Store: offline fetch with `{ search: '13', page: 1, limit: 20, exclude_status: 'dead' }` returns only matching non-dead animals and the right total.

**Verify:** `cd client && npx vitest run src/tests/animalListFilter.test.ts src/tests/animals.store.test` · `npm --prefix client run typecheck` · `npm run lint`

**Commit:** `fix(herd): offline herd list applies the same filters as the server`

## Slice 3 — A herd search finds every animal, dead included

**Owns:** `client/src/views/AnimalListView.vue` (`loadAnimals()` + the comment), `client/src/tests/AnimalListView.test.*`.

- [x] In `loadAnimals()`: `exclude_status = 'dead'` only when **no search term** and no status chip. With a search term and "All", send no status filter. (The Melk chip and every explicit status chip behave as today.)
- [x] Update the comment: "Dead animals are history: hidden from the plain herd list, but a search finds every animal."
- [x] Check `AnimalCard` shows the Dead badge for such rows; no extra styling unless review asks.
- [x] Tests: "All" without search sends `exclude_status=dead`; "All" with search sends no `exclude_status`; Active chip with search sends `status=active` only; offline the same rules apply (through slice 2's filter).

**Verify:** `cd client && npx vitest run src/tests/AnimalListView` · `npm --prefix client run typecheck`

**Commit:** `fix(herd): searching the herd also finds dead animals`

## Slice 4 — Milk screen: say why a searched cow isn't listed

**Owns:** `client/src/views/MilkRecordingView.vue` (empty-state block + one computed), `client/src/tests/MilkRecordingView.test.*`, i18n (`milkRecording.notInMilkMatches`, `milkRecording.notInMilkReason.*`).

- [x] New computed `notInMilkMatches`: when `searchQuery` is set and `filteredCows` is empty, up to 3 animals from `animalsStore.animals` (the screen loads the full herd) matching the search by tag/name but not in milk.
- [x] Empty state when there are such matches: "Not in the milking list:" then per animal a row `tag · name · reason` linking to `/animals/:id`. Reason from status/phase: Dead, Sold, Dry, Not calved yet (heifer/calf), Male. Otherwise keep `milkRecording.noActiveCows`.
- [x] No action buttons here (status changes stay in the animal form, admin-gated as today).
- [x] Tests: search for a dead cow's tag → hint lists her with "Dead" and a link; search with no match anywhere → old empty text; search matching an in-milk cow → normal list (no hint).

**Verify:** `cd client && npx vitest run src/tests/MilkRecordingView` · `npm --prefix client run typecheck`

**Commit:** `feat(milk): a search with no cow in milk says which animals match and why`

## Slice 4b — Milk screen never lists a partial herd

**Owns:** `client/src/stores/animals.ts` (`fetchAll` option), `client/src/views/MilkRecordingView.vue` (mount + list guard), `client/src/tests/animals.store.test.*`, `client/src/tests/MilkRecordingView.test.*`.

Why: the milk screen shares `animalsStore.animals` with the herd list (one page / filtered set). On a weak signal the full load takes up to 15 s (axios timeout) before the IndexedDB fallback, and meanwhile the screen lists the leftover page: a cow "isn't there" (incident: 1513).

- [x] `fetchAll(params = {}, opts: { cacheFirst?: boolean } = {})`: when `cacheFirst` and the call is a full load, first read `db.animals` (non-deleted rows) and, if this call is still the latest (`seq === fetchSeq`) and the server hasn't answered yet, set `animals.value` to it with `fullHerd.value = true`; then continue the network load exactly as today (its result replaces the cached list; offline fallback unchanged). An empty IndexedDB (first login) skips the early set.
- [x] Milk screen: `onMounted` (and the `animalsVersion` refetch, if Phase 23 added it) call `fetchAll({}, { cacheFirst: true })`.
- [x] Milk screen guard: while `!animalsStore.fullHerd`, show the loading state instead of the cow list (never build `qualifyingCows` from a page).
- [x] Check other screens that need the whole herd and read `animalsStore.animals` after a `fetchAll()` (grep `fetchAll()` callers: offspring, dashboard counts, breeding pickers). List them in the Progress Log; add `cacheFirst` only where the screen lists animals for recording. Don't change the herd list itself.
- [x] Tests: store: `cacheFirst` sets the cached herd before a slow request resolves, then the server list replaces it; a newer `fetchAll` (e.g. herd list page) started meanwhile wins over both; no early set when IndexedDB is empty. View: with the store holding a 20-animal page and a pending full load, the milk screen shows loading, not the page; after the cached herd arrives, searching a cow that wasn't in the page finds her.

**Verify:** `cd client && npx vitest run src/tests/animals.store.test src/tests/MilkRecordingView` · `npm --prefix client run typecheck`

**Commit:** `fix(milk): the cow list never shows a partial herd while the herd loads`

## Slice 5 — Animal form catches a taken tag before saving

**Owns:** `client/src/stores/animals.ts` (`findTagOwner`), `client/src/views/AnimalFormView.vue` (validate + error display), `client/src/tests/AnimalFormView.test.*`, `client/src/tests/animals.store.test.*` (`findTagOwner`), i18n (`animalForm.tagTaken`, `animalForm.openTagOwner`).

- [x] `findTagOwner(tag, exceptId)` per the Contract (reads `db.animals`; best-effort: a DB error returns `null`, the server still guards).
- [x] In the form's save, after the existing required check: on create, and on edit when the tag changed, `const owner = await animalsStore.findTagOwner(form.tag_number, isEdit ? id : undefined)`. If found: `errors.tag_number = t('animalForm.tagTaken', { tag, status: t('status.' + owner.status) })`, show an "Open {tag}" link to `/animals/{owner.id}`, and do not save. Works the same in offspring mode.
- [x] Online fallback: when the save fails with 409 and `body.code === 'TAG_TAKEN'`, show the same inline error and link from `body.existing` (not the generic toast). Other errors unchanged (`resolveError(extractApiError(err), t)`).
- [x] Wording (en): "Tag {tag} is already used by an animal in your herd ({status})." Link: "Open {tag}". Afrikaans equivalent.
- [x] Tests: create with a tag held by a dead animal in `db.animals` → no `animalsStore.create` call, inline error with status Dead + link; edit keeping its own tag → saves; edit renaming to a taken tag → blocked; case-insensitive match; server 409 TAG_TAKEN → inline error from `body.existing`; generic 409 without code → old behaviour.

**Verify:** `cd client && npx vitest run src/tests/AnimalFormView src/tests/animals.store.test` · `npm --prefix client run typecheck` · `npm run lint`

**Commit:** `fix(animals): a taken tag is caught before saving, offline too`

## Slice 6 — Sync panel: a failed `TAG_TAKEN` create says what to do

**Starts only after Phase 23 is shipped** (it owns these files until then).

**Owns:** `client/src/components/molecules/SyncPanel.vue` (failed-item hint), `client/src/tests/SyncPanel.test.ts`, i18n (`sync.failedTagTakenHint`).

- [x] Next to Phase 23's `NOT_FOUND` hint: when `item.lastCode === 'TAG_TAKEN'`, show "This tag already belongs to another animal. Clear this entry, then search the herd for the tag (dead animals are found too)." Hide the raw `lastError` for it, as for `NOT_FOUND`.
- [x] Check what **Clear Failed** (Phase 23 slice 5) does with milk/treatment entries queued against the refused animal's local id: they fail `NOT_FOUND` on push and are cleared with it. Note the result in the Progress Log; don't add remapping (out of scope, see Not doing).
- [x] Tests: a failed animals create with `lastCode: 'TAG_TAKEN'` shows the hint and its label (tag); other codes unchanged.

**Verify:** `cd client && npx vitest run src/tests/SyncPanel.test.ts` · `npm --prefix client run typecheck`

**Commit:** `feat(sync): a refused duplicate tag says the tag is in use and what to do`

## Slice 7 — Docs, verification gate, offline repro

**Owns:** `CLAUDE.md` (Cows API search note), `PLAN.md` (Phase 24 status), this file.

- [x] CLAUDE.md "Cows API supports …" line: note the herd list sends `exclude_status=dead` only without a search term; offline the store mirrors the filters via `utils/animalListFilter.ts`.
- [x] Full gate: `npm test` · `cd client && npm run test:run` · `npm run lint` · `npm run format:check` · `npm run knip` · `npm --prefix client run typecheck` · `npm run test:mysql`.
- [x] Incident repro (slice 4b): DevTools network throttled to "Offline" **and** separately to a hanging connection (e.g. block `/api/animals` with a 15 s delay): open the herd list page 1, then the milk screen, search a cow that is not on that page → found at once from the cached herd. Note the result in the Progress Log.
- [x] Manual offline repro (dev, DevTools offline): mark a cow dead → offline, search her tag on the milk screen (hint shows "Dead" + link) → herd search finds her with Dead badge → add an animal with her tag (blocked with "Open" link). Then simulate a stale cache (delete her from `db.animals`), create offline, go online: sync panel shows the TAG_TAKEN hint; Clear Failed leaves nothing behind.
- [x] Update PLAN.md Phase 24 status; this board.

**Commit:** `docs: phase 24 herd search and duplicate tag notes`

## Slice 8 — Independent `/code-review` + ship

Separate session. Fix findings (up to 3 review → fix rounds), rebuild `client/dist`, ship per [[feedback_rebuild_dist]] / [[feedback_ship_from_worktree]].

---

## Not doing (and why)

- **Auto-merging an offline-created animal into the server animal with the same tag.** It would silently swap the farmer's entry for a different (possibly dead) animal and re-point queued milk to it. A visible error + clear path is safer.
- **Remapping queued milk/treatments from the refused local animal to the existing one.** Same reason; rare once slice 5 blocks the create up front. Revisit only if it happens again.
- **Changing what "All" shows without a search.** Dead stays hidden in the plain list (agreed design).
- **The service worker's `/api` cache that never matches** (`urlPattern: /^\/api\//` vs Workbox matching `url.href`). Making it work would serve stale API answers on top of IndexedDB and needs its own design; out of scope. Separate task: decide to fix or remove it, and correct CLAUDE.md's "NetworkFirst strategy for `/api` routes".
- **AnimalSearchDropdown (pickers for treatments, issues, breeding).** Recording on a dead animal should stay impossible there; pickers that need dead animals already pass `include-dead`.

## Data follow-up (not code)

Separate from this plan, needs the user's answers, done by Claude on production only after confirmation:

- The cow in the incident was 1513: active on the server, nothing to fix there. Her duplicate exists only on Janco's phone (Clear Failed removes it).
- Merge of 2026-12-17 07:01 removed Kirslee's **active** copies of **2214, 1709, 2022, 2216, 1906** and kept imported records that are `dead`. Check each with the farm.
- Dead but with breeding events since June 2026: **2306, 2022, 1601, 2020, 1119**.
- Kirslee batch-deleted 21 active cows on 2026-12-16 16:47 (2018, 1512, 2118, 2020, 1903, 1609, 1401, 1807, 2212, 1119, 1908, 2024, 1601, 1226, 1612, 2019, 2113, 1431, 1405, 1619, 1005); the import has most as dead, so likely deliberate. Confirm.
- Confirmed-alive cows: set status (`active`, `life_phase_override = 'cow'`, or `dry`) through the write service (audited), not raw SQL.
