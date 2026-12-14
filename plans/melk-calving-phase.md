# Phase 20B: "Melk" (in milk) + calving makes a cow

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: NOT STARTED — decisions locked 2026-12-14
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first
> Siblings: [20A Quick wins](farmer-quick-wins.md) · [20C Bulk treatment](bulk-treatment.md) · [20D Breeding alerts](breeding-push-alerts.md)

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                                                              |
| ------------- | ---------------------------------------------------------------------------------- |
| Status        | NOT STARTED                                                                        |
| Current slice | —                                                                                  |
| Branch        | `phase-20b`                                                                        |
| Last commit   | —                                                                                  |
| Last updated  | —                                                                                  |
| Blockers      | Phase 19.5 unified write path (done on `feat/unified-write-path`) — merge it first |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

## Problems found

1. `kpi.ts:93` `milking_count` = `female AND status IN (active, pregnant, sick)`, which also counts heifers and heifer calves.
2. `kpi.ts:96` `heifer_count` only counts **manual** overrides (`life_phase_override IN ('heifer','ewe')`), so age-based heifers are missing. That makes `replacement_rate` wrong too.
3. Life phase is age-only (≥ `heifer_min_months` = cow). Farmers define a **cow** as a female that has calved.
4. ~~Breeding events created offline never change the animal's status.~~ **Fixed in Phase 19.5:** sync push now runs through `server/services/writes/breedingEvents.ts`, which applies `STATUS_TRANSITIONS` (`applyStatusTransition`) for REST and sync alike.

## Design: one concept, no new column

"Has calved" and "Cow" are the same thing. We do **not** add a `has_calved` column. We reuse the existing `animals.life_phase_override` field (already in the form, sync and API):

- **Logging a `calving` event sets `life_phase_override = 'cow'`**, online or offline. The farmer can also simply pick "Cow" in the animal form; for an existing herd that means "she has calved before".
- **Auto phase for female cattle:**
  - `calf` while younger than `calf_max_months`
  - otherwise `heifer`, whatever the age
  - a female only becomes `cow` by calving or by being set to Cow
- **Override always wins**, so manual corrections keep working.
- **Sheep are unchanged.** Lambing does not touch the phase (the ewe phase already covers it).
- **`isInMilk(animal)`** = female AND phase `cow` AND status IN (`active`, `pregnant`, `sick`).
- **Display:**
  - an `active` animal that is in milk shows a **Melk** badge instead of "Aktief"
  - a pregnant cow in milk shows **Dragtig** plus a small **Melk** chip
  - bulls, calves and heifers with status `active` still show "Aktief"

**No backfill needed:** all three production farms were wiped on 2026-12-14 (0 animals). Dev seed data must be updated so seeded cows have `life_phase_override: 'cow'` (or a calving event).

### Scope

**In scope**

- Calving → cow
- Heifer stays heifer until calved
- Derived Melk badge, filter and KPI
- Fix `heifer_count`
- Fix offline status transitions
- Phase choice on batch-add

**Out of scope**

- New status values
- Sheep phase changes
- Dropping the dead `animals.is_dry` column

**Assumptions**

- Statuses stay `active | dry | pregnant | sick | sold | dead`
- Deleting a calving event does **not** revert her to heifer; the admin can change the phase in the form

---

- [x] **Foundation: shared breeding side effects** — done by Phase 19.5. `server/services/writes/breedingEvents.ts` `applyStatusTransition()` runs for REST and sync push in the same transaction (covered by `server/tests/syncPersistence.test.ts`). Extend it there; do not add a separate service.

- [ ] **Slice 1: Calving makes her a cow; heifers stay heifers**
  - Layers: service / helpers (server + client) / API / seeds / tests
  - Files:
    - `server/services/writes/breedingEvents.ts` `applyStatusTransition()`: `calving` → `life_phase_override = 'cow'` (cattle only)
    - `server/helpers/lifePhase.ts` + `client/src/stores/animals.ts` `computeLifePhase()`: female cattle auto rule above (`heifer_min_months` no longer used for cattle females). Both mirrors share one test case table.
    - `server/routes/animals.ts`: `POST /animals/batch` `defaults` accepts `life_phase_override` (so a real herd can be bulk-added as Cows)
    - batch-add UI (`admin/HerdManagement.vue` or wherever the batch form lives; confirm during audit): phase select in defaults
    - `admin/BreedTypeManagement.vue` + i18n: relabel `heifer_min_months` as **"Breeding age (months)"**, help text "Age at which a heifer is ready for her first insemination". Same column, no migration; it no longer drives any phase. 20D uses it for the `heifer_ready` alert.
    - `server/seeds/*`, `server/scripts/*demo*`: seeded adult cows get `life_phase_override: 'cow'`
  - Depends on: Foundation
  - Verify:
    - a 30-month female with no calving = `heifer`
    - after a calving (online **and** via sync push) she's `cow`
    - a 14-month female that calved = `cow` and now gets milk withdrawal on treatment (`NON_MILKING_PHASES`)
    - sheep phases unchanged
    - batch-add with phase Cow → all `cow`

- [ ] **Slice 2: "Melk" visible across the app + KPI fixes**
  - Layers: helper / API / UI / i18n / tests
  - Files:
    - `server/helpers/inMilk.ts` (new): `isInMilk()` + `inMilkSql()` (SQL that mirrors the phase rule: `life_phase_override = 'cow'` for cattle); `client/src/utils/inMilk.ts` (mirror)
    - `server/routes/analytics/kpi.ts`: `milking_count` and `cows_expected` use `inMilkSql()`; `heifer_count` = female cattle older than calf age without the cow phase (computed in SQL or via `computeLifePhase` over a lean select)
    - `server/routes/animals.ts`: `?in_milk=1` filter
    - `AnimalCard.vue`, `AnimalDetailView.vue`: badge via one `displayStatus(animal)` helper in `client/src/utils/inMilk.ts`
    - `AnimalListView.vue`: "Melk" filter chip
    - i18n `status.milking` "Melk"/"Milking"
  - Depends on: Slice 1
  - Verify: dashboard milking count excludes heifers; heifer count includes age-based heifers; the Melk chip shows only cows that are not dry and are alive; a bull with status `active` still shows "Aktief"

---

## Release

- [ ] CLAUDE.md: calving → cow rule, `in_milk` filter, batch `defaults.life_phase_override`; remove the stale `is_dry` query param from the Cows API line
- [ ] Full test suites, lint, typecheck, knip; rebuild `client/dist`

### Risks & Open Questions

- **Two `computeLifePhase` mirrors** (server + client) must stay identical. Use the same test case table in both suites.
- **`inMilkSql()` must match `computeLifePhase`.** Since cattle cows are now only ever `life_phase_override = 'cow'`, the SQL stays simple. Add a test that compares the SQL result with the JS result on the same fixtures.

---

## Deviations

> Anything built differently from this plan, and why. An agent must record a deviation here **before** committing it. Unrecorded deviations are treated as bugs in review.

_None yet._

## Handoff log

> Append-only, newest at the bottom. Add an entry at the end of every session, including unfinished or blocked ones.
>
> Format:
>
> ```
> ### YYYY-MM-DD HH:MM — <slice> — <DONE | PARTIAL | BLOCKED>
> - Done: …
> - Commit(s): …
> - Tests: BE x pass / FE y pass (or failing: …)
> - Next: …
> - Notes / open questions: …
> ```

_No sessions yet._
