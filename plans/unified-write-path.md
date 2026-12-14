# Phase 19.5: Unified write path (data integrity)

> Parent: [PLAN.md](../PLAN.md) → Phase 19.5 — **build before Phase 20** (20B and 20C build on this)
> Status: COMPLETE 2026-12-14 — reviewed, verified on MariaDB 11.4 (`npm run test:mysql`), merged to main
> Migration: 041 (`sync_tombstones`). Phase 20 migrations move to 042–044.

## Why

There are two separate ways data gets saved, and they don't agree:

- **Online (REST routes):** each route validates the input, turns lists into JSON text, works out withdrawal dates, links medications, changes animal status, writes the audit log, and so on.
- **Offline (`/api/sync/push` → `syncService.ts`):** a generic table writer copies the client's fields straight into the table and skips all of those rules.

So anything captured offline is lost, half-saved, or saved without its rules. On top of that, the same rule is written in several places with small differences between the copies.

### Reproduced 2026-12-14 (throwaway supertest against the real app)

| #   | Scenario                                                                | Result today                                                                                                                                                           |
| --- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Offline treatment (real client payload with `medications: [...]`)       | `error: Failed to apply change`: `medications` is not on the allowed list, so the insert hits `medication_id NOT NULL`. Never saved.                                   |
| R2  | Offline health issue (`issue_types` and `affected_teats` sent as lists) | `error`: SQLite can't store a list (MySQL breaks differently). Never saved.                                                                                            |
| R3  | Offline create, then an offline edit (10 → 25 L), synced in one batch   | create `applied`, edit `conflict`, **25 L silently lost** (stored 10). The create stamps server time, which beats the edit's earlier phone time. Affects every entity. |
| R4  | Offline milk for a cow on withdrawal                                    | `milk_discarded = 0`. Treated-cow milk is recorded as saleable.                                                                                                        |
| R5  | Worker deletes an animal via sync                                       | `applied`. REST is admin-only. Tag not renamed, so it can't be reused.                                                                                                 |
| R6  | Pull vs REST shape                                                      | Pull returns `issue_types` as a JSON _string_; REST returns a list. The phone cache holds both shapes, so offline edits of fetched issues also fail (same as R2).      |

### Full findings list

**Sync skips the rules (offline data is lost or wrong)**

- Treatments: no medication link rows, no withdrawal dates, no life-phase / male check. Delete leaves `treatment_medications` rows behind.
- Health issues: lists not stored as JSON; resolving doesn't set `resolved_at` (skews cure-rate and days-to-resolve analytics); delete skips the "linked treatments" block and leaves comments behind.
- Breeding events: `heat_signs` / `calving_details` lists fail; no auto-dates (`expected_*`); no `STATUS_TRANSITIONS` (pregnant / dry / active); no female-only or sire checks. _(20B already found the status part; this phase replaces 20B Slice 1.)_
- Milk: no withdrawal auto-discard, no male check, litres not rounded.
- Animals: `is_external` and `purpose` silently dropped; `species_id` not derived; offline delete doesn't rename the tag.
- Medications: sync requires admin, REST requires `can_manage_medications`. Sync delete is a hard delete (fails on FK); REST deactivates.
- Breed / issue types: sync lets clients change the "immutable" `code`; sync delete skips the "in use" check (issue types are referenced by code text, so this orphans health issues).
- No audit log for any sync write. No Joi validation on sync data (negative litres etc.).
- Sync never checks that `animal_id`, `sire_id` or `health_issue_id` belong to the user's farm (tenant integrity).

**Sync is more permissive than REST**

- Animal delete: REST admin-only; sync allows workers with `can_manage_animals`.
- Delete of milk, treatment and health records: REST admin-only; sync allows the record's owner.
- Breeding event edit: REST admin-only (except dismiss); sync lets the owner change any field.

**Client write path**

- Stores queue a change _before_ calling REST. REST makes its own new ID, so a 15 s timeout, or the 30 s poll firing during a slow REST call, pushes the queued copy with the phone's ID: **duplicate** treatments, issues and events (and a permanent tag error for animals).
- Updates queue the whole merged record, so a phone overwrites fields it never touched.
- A conflict result is dequeued silently; the farmer never knows their edit didn't apply.
- After 5 failed attempts an item can be discarded, so the data is lost, and permanent errors (validation, permission) still burn 5 retries first.
- The service worker (`public/sw-custom.js`) has a second copy of the push logic. It ignores `serverData`, never counts attempts, and can push at the same time as the page.

**Deletes reaching other phones**

- Hard-deleted treatments, health issues, breeding events, milk records, breed types and issue types send **no tombstone**, so other phones keep showing them.
- **Animal (cow) deletes**, which are soft deletes, _do_ reach phones via incremental pull. Gaps:
  1. "Force full sync" (Settings) and first login only _add_ records; they never remove local records the server no longer has. So the repair button doesn't repair a phone that's out of step.
  2. An offline delete via sync doesn't rename the tag, and workers can do it (see above).
  3. Pull still includes the legacy `cows` alias: animals are queried twice, and tombstones go out with `entityType: 'cows'`, which the phone can't apply.
  4. Offline records queued against a cow that was deleted meanwhile fail silently instead of showing why.

**Duplicated logic (DRY / SOLID)**

- Withdrawal auto-flag copied in milk POST and PUT (and missing in sync).
- JSON column parse/encode in three places (`parseRow`, `parseJsonFields`, species config).
- "Find animal in farm" lookup inline in ~6 places plus `findAnimalOrFail`.
- Permission / ownership checks hand-written per route, and again (differently) in `syncService.checkPermission`.
- `animals` / `cows` allowed-field lists copied word for word.
- `NON_MILKING_PHASES` and the withdrawal calc mirrored in the client by hand.
- Push logic in both `syncManager.ts` and `sw-custom.js`.

**Minor**

- Milk REST duplicate pre-check includes `session_time`, but the DB unique key is `(farm_id, animal_id, session, recording_date)`. A second recorder at a different minute gets the generic 409.
- Breeding POST inserts the event and updates the animal status outside a transaction.
- Breed / issue type writes have no audit log.
- No sync tests for treatments, health issues or breeding events (that's why none of this was caught).

## Decisions (locked 2026-12-14)

1. **Conflicts: merge, flag clashes.** The phone sends only the fields the farmer changed, plus `baseUpdatedAt` (the server `updated_at` it last saw).
   - Applied if the server record hasn't changed since then.
   - If someone else changed it, their version is kept and the phone records a _visible_ conflict ("1 change not applied") with details.
   - Records created offline and never synced can't clash.
2. **Milk: one record per cow / session / day.** This matches the DB. The REST pre-check drops `session_time`.
3. **Hard deletes get tombstones** (migration 041), so every delete reaches every phone.

## Target design

```
routes/*.ts ─┐                           ┌─ services/writes/animals.ts
             ├─► services/writes/<x>.ts ─┤   milkRecords, treatments, healthIssues,
sync push ───┘   create / update / remove│   breedingEvents, medications,
                 (one rule set)          └─  breedTypes, issueTypes
                         │
         shared: context · policy · jsonColumns · lookups · tombstones · audit
```

- **One place per rule.** Each entity service owns its Joi schemas, permission policy, JSON encoding, side effects, tombstones and audit. Routes and sync are thin callers.
- **`WriteContext`** `{ user, farmId, trx, source: 'rest' | 'sync' }`. Every service call runs inside a transaction the caller provides.
- **`DomainError(status, message, { code, retryable, data })`.** `errorHandler` already honours `err.status`; sync maps the error to a per-item result.
- **Idempotent create.** Every create takes an optional client `id`. If that id already exists in the farm, the service returns the existing row (owner-checked) instead of inserting. REST and sync then converge on one record, which removes the duplicates.
- **Diff-based update.** `update(ctx, id, patch)` compares the patch with the existing row and only changed fields count. Permission is per field group (e.g. breeding dismiss fields: `can_log_breeding`; everything else: admin). A full-record sync payload and a partial REST body therefore behave the same.
- **Pull returns the same shape as REST** (JSON columns decoded by the same codec).

## Slices

Each slice: tests green, lint, typecheck, then commit. Run the 3-round independent audit after the final slice.

- [x] **Slice 0: Failing regression tests first** — `0520338` (regressions became syncPersistence.test.ts in `f44b35a`)
  - New `server/tests/syncPersistence.test.ts`, with real client payload shapes taken from the stores:
    - R1–R6
    - Permission parity (each REST-forbidden action is also refused via sync)
    - Tag rename on sync delete
    - Junction cleanup and tombstone on treatment delete
    - Breeding auto-dates and status via sync
    - `resolved_at` via sync
    - REST create with client `id` twice → one row
    - Offline create + edit → edit kept
    - Clash → `conflict` with `serverData`
  - Mark the cases that are expected to fail with `it.failing` so CI stays green. Each later slice flips its own cases to `it`.
  - Verify: suite runs; the `failing` set matches the findings table.

- [x] **Slice 1: Foundation (no behaviour change)** — `0520338`
  - `server/services/writes/context.ts`: `WriteContext`, `DomainError`, `runWrite(ctx, fn)`.
  - `server/services/writes/policy.ts`: `isAdmin`, `hasPermission`, `assertAllowed(ctx, rule)`, `assertOwnerOrAdmin`. `middleware/authorize.ts` re-uses `isAdmin` / `hasPermission` (one definition).
  - `server/services/writes/jsonColumns.ts`: `encode(row, cols)` / `decode(row, cols)`. Replaces `parseRow`, `parseJsonFields` and the species config parse.
  - `server/services/writes/lookups.ts`: `findAnimal(ctx, id, { female?, allowDeleted? })`, `assertInFarm(ctx, table, id)`. Replaces `findAnimalOrFail` and the inline copies.
  - `auditService.logAudit` takes an optional `qb` (trx). Same signature otherwise.
  - `breedingCalc.getBreedTimings` takes an optional `qb`.
  - Verify: full backend suite unchanged.

- [x] **Slice 2: Entity services, with routes moved onto them (online behaviour identical)** — `0520338`
  - One file per entity in `server/services/writes/`. Joi schemas move here from the routes.
  - `animals`: species derivation; `status_changed_at`; tag-rename soft delete (single + batch); duplicate tag → `DomainError(409)`; delete admin-only.
  - `milkRecords`: female-only; one shared `applyWithdrawalFlag()` (used by create + update); litres rounding; business-key duplicate check without `session_time` (decision 2) → 409 carrying `recorded_by_name`; edit by owner or admin; delete admin-only.
  - `treatments`: `medications[]` → junction rows + max withdrawal (life phase / male aware); `health_issue_id` farm check; delete removes the junction rows; no update (reject).
  - `healthIssues`: JSON encode; status-only update with `resolved_at`; delete blocked if treatments are linked; comments removed.
  - `breedingEvents`: female + sire checks; `calcDates` + carry-forward; `STATUS_TRANSITIONS`. Insert and status change in one transaction. Dismiss fields open to `can_log_breeding`; other edits admin-only.
  - `medications`: `can_manage_medications`; delete = deactivate.
  - `breedTypes` / `issueTypes`: `code` from name on create and immutable after; "in use" delete block; **add audit logging**.
  - Routes become: validate params → `db.transaction(trx => service.x(ctx, …))` → existing read query for the response.
  - Verify: every existing route test green with no edits to expectations (except the milk `session_time` 409 message).

- [x] **Slice 3: Sync push through the services** — `f44b35a`
  - `syncService.processChange` looks up the entity in a registry and calls the service. Each change runs in its own savepoint (`trx.transaction()`), so a failed treatment can't leave half its link rows behind. Delete `ENTITY_MAP.allowedFields`; Joi `stripUnknown` replaces it.
  - The `cows` alias maps to the animals service (one line). Remove it from pull.
  - Push schema: add optional `baseUpdatedAt`. Clash rule: conflict when `serverUpdatedAt > baseUpdatedAt`, compared at **second precision** (MySQL `datetime` drops milliseconds). Without a `baseUpdatedAt` (legacy queue entries) the patch is applied (better than today's drop).
  - Result: `{ status: 'applied' | 'conflict' | 'error', serverData?, error?, code?, retryable? }`. A duplicate milk business key → `conflict` + `serverData` (as today).
  - Verify: Slice 0 cases R1, R2, R4, R5, permissions, breeding and health flip to passing.

- [x] **Slice 4: Tombstones + pull shape** — `f44b35a`
  - Migration **041** `sync_tombstones (id, farm_id, entity_type, entity_id, deleted_at)`, index `(farm_id, deleted_at)`.
  - Services insert a tombstone on every hard delete (same transaction).
  - Pull: incremental merges soft-delete and tombstone rows (`> since`). JSON columns decoded (fixes R6).
  - Retention cron trims tombstones older than 90 days. Pull treats a `since` older than the retention window as a full pull.
  - Verify: hard delete on phone A is gone on phone B after the next pull; R6 passes.

- [x] **Slice 5: Client write path** — `58d5715`
  - Stores send their local uuid as `id` on REST POST (idempotent; kills the timeout/race duplicates). `animals.create` stops swapping ids.
  - Queue **patches**, not merged records: `enqueue(entity, action, id, patch, { baseUpdatedAt })`. `baseUpdatedAt` = the cached server `updated_at`, or none if the record was created offline.
  - **Queue compaction** inside a Dexie transaction:
    - create + update → one create
    - update + update → merged patch (keep the earliest base)
    - create + delete → both dropped (nothing sent)
    - update + delete → delete
    - Never merge into an entry marked `pushingSince` (in flight); append instead.
  - `pushChanges` marks entries in flight. On `conflict`: store `serverData`, dequeue, and add to a new Dexie table `syncConflicts` (schema v13). On `error`: retry only if `retryable`, otherwise straight to the failed list with the reason.
  - **Full pull reconciles:** replace each table's contents with the server set, keeping local rows that still have pending queue entries. "Force full sync" then really repairs a phone.
  - Offline treatment / milk: compute withdrawal locally for display. The rules move to runtime code in `shared/rules/` if both builds can import it (`shared/` is types-only today; check the Vite alias + server runtime resolution first). Otherwise keep the client mirror and add a parity test.
  - `SyncPanel.vue`: "N changes not applied" list (who / what / server value kept) + dismiss; failed items show the reason; discard goes through `ConfirmDialog`. i18n en + af.
  - Verify: Vitest for compaction, in-flight guard, conflict recording, full-pull reconcile. Manual: airplane mode → record milk → edit → reconnect → edited value on server.

- [x] **Slice 6: Service worker** — `58d5715`
  - On `sync`: if any window client is open, `postMessage('RUN_SYNC')` and let the page sync (one implementation). Otherwise push with the same result rules (attempts, `retryable`, conflicts, in-flight flag).
  - Verify: no double push with the page open (network log); background push still drains the queue with the page closed.

- [x] **Slice 7: Guard rails + docs** — this commit
  - `server/tests/architecture.test.ts`: fails if `server/routes/**` calls `.insert(` / `.update(` / `.delete(` on a domain table (keeps the single write path).
  - CLAUDE.md: sync push `baseUpdatedAt` + result `code` / `retryable`; creates accept `id`; pull JSON decoded + tombstones; milk uniqueness. MEMORY.md convention: "all domain writes go through `services/writes/*`".
  - Update 20B (drop its Slice 1 `breedingSideEffects.ts`; status transitions now live in the breeding service) and 20C (offline bulk = N idempotent creates through the treatment service). Renumber their migrations to 042–044.
  - `npm run knip`, lint, both test suites, typecheck, rebuild `client/dist`.

## Risks

- **Behaviour drift while moving code.** Slice 2 must not change online behaviour: existing route tests are the contract, and expectations stay as they are.
- **Queued items from phones running the old version** (full records, no `baseUpdatedAt`). The services accept them: unknown fields are stripped, and a missing base means apply. Keep the `cows` alias one more release.
- **Timestamp precision** (MySQL seconds vs JS milliseconds): compare at seconds.
- **Savepoints on MySQL + SQLite.** Knex nested transactions use `SAVEPOINT` on both; cover with a test where a treatment's second link row fails.
- **Stricter sync permissions** may turn some currently "working" worker deletes into errors. Correct behaviour, but those items show as failed with a reason.
- **Full-pull reconcile** must never delete unsynced local work. Guard with the pending-queue check and test it.
- **Push size:** 100 changes per push and per-change savepoints are fine; 20C's 500-item batches need `syncManager` chunking (already noted in 20C).

## Done means

Every value a farmer can capture, online or offline, lands in the database with the same validation, side effects, permissions and audit. Every delete reaches every phone. No offline edit disappears without the farmer seeing why. Each rule lives in exactly one place.
