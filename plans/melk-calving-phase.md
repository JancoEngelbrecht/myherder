# Phase 20B: "Melk" (in milk) + calving makes a cow

> Parent: [PLAN.md](../PLAN.md) → Phase 20 (Farmer Feedback Round)
> Status: DONE (deployed) — decisions locked 2026-12-14
> **Gate:** run the [Phase 20 prerequisite check](../PLAN.md#phase-20-farmer-feedback-round--not-started) first
> Siblings: [20A Quick wins](farmer-quick-wins.md) · [20C Bulk treatment](bulk-treatment.md) · [20D Breeding alerts](breeding-push-alerts.md)

## Progress

> Updated by the agent working on this sub-plan, at the start and end of every slice. Read this first.

| Field         | Value                                                                     |
| ------------- | ------------------------------------------------------------------------- |
| Status        | DONE (deployed)                                                           |
| Current slice | — (all slices + release + 2 review rounds done)                           |
| Branch        | `phase-20b`                                                               |
| Last commit   | `0a2e3eb` (review round 2)                                                |
| Last updated  | 2026-12-15                                                                |
| Blockers      | None (prerequisite check passed 2026-12-15: BE 844 / FE 981 on `ab1aef7`) |

Mark slices `[x]` only when their **Verify** step passes, and add the commit hash, e.g. `- [x] **Slice 1: …** — \`abc1234\``. A partly done slice stays `[ ]`, and the Handoff log says what's left.

**Owns** (stage only these): `server/services/writes/breedingEvents.ts`, `server/helpers/lifePhase.ts`, `server/helpers/inMilk.ts`, `server/routes/analytics/kpi.ts`, `server/routes/animals.ts` (`lifePhaseSql()` + `in_milk` filter only), `client/src/stores/animals.ts` (`computeLifePhase`), `client/src/utils/lifePhase.ts` (new), `client/src/utils/inMilk.ts`, `client/src/style.css` (`.badge-milking` only), `AnimalCard.vue`, `AnimalDetailView.vue`, `AnimalListView.vue`, `admin/BreedTypeManagement.vue`, `server/seeds/*`, `server/scripts/*demo*`, `client/src/i18n/{en,af}.json`, related tests, this plan file.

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
- Breeding-age relabel

**Out of scope**

- New status values
- Sheep phase changes
- Dropping the dead `animals.is_dry` column

**Assumptions**

- Statuses stay `active | dry | pregnant | sick | sold | dead`
- Deleting a calving event does **not** revert her to heifer; the admin can change the phase in the form

---

- [x] **Foundation: shared breeding side effects** — done by Phase 19.5. `server/services/writes/breedingEvents.ts` `applyStatusTransition()` runs for REST and sync push in the same transaction (covered by `server/tests/syncPersistence.test.ts`). Extend it there; do not add a separate service.

- [x] **Slice 1: Calving makes her a cow; heifers stay heifers** — `276b6ce`
  - Layers: service / helpers (server + client) / API / seeds / tests
  - Files:
    - `server/services/writes/breedingEvents.ts` `applyStatusTransition()` (private helper, ~line 60): `calving` → also set `life_phase_override = 'cow'` (cattle only; resolve species via the animal's `species_id`). It runs inside the write context's transaction for REST and sync push alike.
    - `server/helpers/lifePhase.ts` + `client/src/stores/animals.ts` `computeLifePhase()`: female cattle auto rule above (`heifer_min_months` no longer used for cattle females). Both mirrors share one test case table.
      - The client function has **two paths**: the species-config walk (`useSpeciesTerms().lifePhasesConfig`, used by AnimalCard/AnimalDetailView/HerdManagement) and the legacy cattle fallback (MilkRecordingView, treatments store). Both follow the rule. Move it to `client/src/utils/lifePhase.ts` (re-exported from `stores/animals.ts`, so imports don't change) so `server/tests/clientParity.test.ts` can require it without Pinia/Dexie; the shared case table lives there.
      - A female with **no dob** is `heifer` too (it was `cow`): she only becomes a cow by calving or override.
    - `server/routes/animals.ts` `lifePhaseSql()` (~line 62): the SQL copy behind `GET /animals?life_phase=` must follow the same rule (female cattle → `calf` or `heifer`, never auto `cow`).
    - **Already exists, verify only:** `POST /animals/batch` accepts `defaults.life_phase_override` (`server/services/writes/animals.ts` `batchSchema`) and `admin/HerdManagement.vue` has the phase select, so a real herd can be bulk-added as Cows today
    - `admin/BreedTypeManagement.vue` + i18n: relabel `heifer_min_months` as **"Breeding age (months)"**, help text "Age at which a heifer is ready for her first insemination". Same column, no migration; it no longer drives any phase. 20D uses it for the `heifer_ready` alert.
    - `server/seeds/*`, `server/scripts/*demo*`: seeded adult cows get `life_phase_override: 'cow'`
  - Depends on: Foundation
  - Verify:
    - a 30-month female with no calving = `heifer`
    - after a calving (online **and** via sync push) she's `cow`
    - a 14-month female that calved = `cow` and now gets milk withdrawal on treatment (server: `skipsMilkWithdrawal()` in `services/writes/treatments.ts`; client mirror: `NON_MILKING_PHASES` in `client/src/utils/withdrawal.ts`)
    - sheep phases unchanged
    - batch-add with phase Cow → all `cow`

- [x] **Slice 2: "Melk" visible across the app + KPI fixes** — `9ed5930`
  - Layers: helper / API / UI / i18n / tests
  - Files:
    - `server/helpers/inMilk.ts` (new): `isInMilk()` + `inMilkSql()` (SQL that mirrors the phase rule: `life_phase_override = 'cow'` for cattle; for sheep the `ewe` phase, auto or override, see Deviations); `client/src/utils/inMilk.ts` (mirror)
    - `server/routes/analytics/kpi.ts` (`/herd-summary` ~line 92, `/daily-kpis` `expected` ~line 32): `milking_count` and `cows_expected` use `inMilkSql()` (`cows_expected` today counts `active, pregnant` females, no `sick`); `heifer_count` = female cattle older than calf age without the cow phase (computed in SQL or via `computeLifePhase` over a lean select)
    - `server/routes/animals.ts`: `?in_milk=1` filter
    - `AnimalCard.vue`, `AnimalDetailView.vue`: badge via one `displayStatus(animal)` helper in `client/src/utils/inMilk.ts`
    - `AnimalListView.vue`: "Melk" filter chip
    - i18n `status.milking` "Melk"/"Milking"
  - Depends on: Slice 1
  - Verify: dashboard milking count excludes heifers; heifer count includes age-based heifers; the Melk chip shows only cows that are not dry and are alive; a bull with status `active` still shows "Aktief"

---

## Release

- [x] CLAUDE.md: calving → cow rule, `in_milk` filter, batch `defaults.life_phase_override` (exists, undocumented); remove the stale `is_dry` query param from the Cows API line
- [x] Full test suites, lint, typecheck, knip; rebuild `client/dist` — `80a0356` (BE 904 / FE 997, MariaDB 36/36 files; knip only pre-existing items)

### Risks & Open Questions

- **Two `computeLifePhase` mirrors** (server + client) must stay identical. Use the same test case table in both suites.
- **Knock-on effects of "heifer until calved"** (intended, but worth knowing): `MilkRecordingView` only lists `cow`/`ewe` phases, so an adult female that was never set to Cow and never calved drops off the milk list; `skipsMilkWithdrawal()` skips milk withdrawal for heifers, so a milked cow mis-entered without the Cow phase gets no milk withdrawal on treatment. The farmer must set phase Cow when adding an existing herd (batch-add has the select).
- **`inMilkSql()` must match `computeLifePhase`.** Since cattle cows are now only ever `life_phase_override = 'cow'`, the SQL stays simple. Add a test that compares the SQL result with the JS result on the same fixtures.

---

## Deviations

> Anything built differently from this plan, and why. An agent must record a deviation here **before** committing it. Unrecorded deviations are treated as bugs in review.

- **Plan check 2026-12-15 (plan fixed, no code yet):**
  - Added `server/routes/animals.ts` `lifePhaseSql()` to Slice 1: a third copy of the phase rule the plan missed.
  - Client `computeLifePhase` has a species-config path as well as the legacy one; both follow the rule. It moves to `client/src/utils/lifePhase.ts` (new file, re-exported) so the server parity test can load it.
  - No-dob female cattle become `heifer` (were `cow`), from the "only by calving or override" rule.
  - **Sheep in milk:** `isInMilk` = female AND phase `cow` **or `ewe`** AND status active/pregnant/sick. A strict `cow`-only rule would drop SKAAP's `milking_count`/`cows_expected` to 0, which contradicts "sheep are unchanged"; `MilkRecordingView` already treats `{cow, ewe}` as milkable. Sheep `heifer_count` is 0 (sheep have no heifer phase).
  - Melk badge needs a `.badge-milking` colour in `client/src/style.css` (outside the original Owns, added).
  - `HerdManagement` batch phase select and `batchSchema.defaults.life_phase_override` confirmed present. `kpi.ts` line refs still right (±1).
  - 20A impact: none of the 20B files use a date input; `formatDate()` not involved.
- **S1 client species-path bull age (pre-existing bug, fixed):** the shared case table showed the client's species-config walk applied the breed's `young_bull_min_months` to the _start_ of the young-bull phase, so a 13-month male of a breed with bull age 12 was `young_bull` on the client and `bull` on the server. It now moves the young bull → bull boundary, like the server. The `heifer_min_months` mapping is dropped from that walk (breeding age, no longer a phase boundary).
- **S1 test fixtures:** tests that used an unphased adult female as a milking cow (treatment withdrawal, offline milk discard, withdrawal-days analytics, MilkRecordingView, offline treatment store) now set `life_phase_override: 'cow'`, since such a female is a heifer now. Two treatment tests assert the new rule (30-month uncalved → no milk withdrawal; 14-month calved → withdrawal).
- **S1 seeds:** seeds 001 and 003 end with `markSeededCows()`: females with a calving event or older than 30 months get `life_phase_override: 'cow'` (seed rows bypass the calving write). Seed 003 records milk only for cows. `scripts/demo_farm_seed.js` marks its milking/pregnant/dry/sold/dead groups. **Pre-existing, not fixed:** seed 003 fails at its treatments insert (`animal_id NULL`: it reads the old `issue.cow_id` at ~line 439), and `demo_farm_seed.js` still inserts into the pre-038 `cows` table with `cow_id`; both were broken before 20B.
- **S1 labels:** the "Auto (by age)" phase option labels are left as they are (sheep farms see them too).
- **S2 one SQL rule:** `lifePhaseSql()` moved from `routes/animals.ts` into `server/helpers/inMilk.ts` (aliases as parameters) next to `inMilkSql()`, so the `life_phase` filter, the `in_milk` filter and the KPIs share it. Queries LEFT JOIN `breed_types` and `species`.
- **S2 KPI details:** `heifer_count` leaves out sold/dead heifers (it feeds `replacement_rate`). `cows_expected` now includes sick cows in milk (it was active/pregnant only), as the plan's `inMilkSql()` implies.
- **S2 `in_milk=0`** is accepted too (animals not in milk), like `pregnant=0`.
- **S2 Melk only where milk is recorded:** the Melk badge, chip and list filter show only when the farm's `milkRecording` feature flag is on, so a farm that doesn't milk (e.g. a mutton flock, where every adult ewe would read "Melk") keeps "Aktief". KPIs are not gated.
- **S2 sick cows:** a sick animal in milk keeps "Siek" plus the Melk chip, like a pregnant one (the plan only named pregnant).
- **S2 tests:** new `client/src/tests/inMilk.test.ts`; in-milk SQL vs `isInMilk()` in `server/tests/animals.test.ts`; server vs client `isInMilk` in `clientParity.test.ts`; KPI deltas in `analytics/kpi.test.ts` (replaces the old override-only heifer test).
- **Review round 1 fixes:**
  - **Sheep through the client's species-blind path (high):** `MilkRecordingView`, the treatments store (offline withdrawal + withdrawal list) and `AnimalTreatmentHistoryView` called `computeLifePhase()` without species config, so an adult ewe became `heifer`: off the milk list, and no milk withdrawal offline while the server gives one. They now pass `useSpeciesStore().lifePhasesFor(animal)` (new: the animal's own species, else the farm's). `client/src/stores/species.ts`, `stores/treatments.ts`, `MilkRecordingView.vue` and `AnimalTreatmentHistoryView.vue` are outside Owns, changed for this. Tests: ewe listed for milking, ewe gets offline milk withdrawal, uncalved heifer gets none.
  - **Cached animal after a calving (medium):** `stores/breedingEvents.ts` (outside Owns) patches the cached animal after a calving, online or queued: cattle female → `status: 'active'`, `life_phase_override: 'cow'`, keeping the server `updated_at` as the clash base. The milk list and Melk badge are right before the next pull. Other status transitions still wait for the pull (pre-existing).
  - **Calving guard (medium):** the server sets the cow phase only for a female whose species is cattle or unset (was "not sheep"). Males can't get a calving anyway (`findAnimal` female-only check).
- **Review round 1, not changed:**
  - Non-cattle/sheep species treated as cattle by `lifePhaseSql()`: only cattle and sheep exist and there is no route to add a species; the whole app has the same assumption.
  - The offline animal list ignores the Melk chip (and every other filter): pre-existing for all filters.
  - `cows_expected` counts pregnant and sick cows in milk, but `MilkRecordingView` lists only `status = 'active'` animals. Pregnant was already counted before 20B; sick is new (plan's `inMilkSql()`). **Open question for the user:** should the milk recording list show pregnant/sick cows in milk too? Left as is.
  - Hard-coded 30-month cutoff in `markSeededCows()`: dev seed only.
- **Review round 2 fix:** editing a breeding event into a `calving` also updates the cached animal (`updateEvent`), not only new events.
- **Review round 2, not changed (decisions for the user, see Handoff):**
  - **No backfill:** the plan assumes 0 production animals (wipe of 2026-12-14). If farmers re-entered herds after the wipe (20A shipped 2026-12-15), every adult female without a phase becomes a heifer on deploy: off the milk list, out of the milking KPIs, no milk withdrawal. Check the production count before deploying; if it's above 0, a data migration (calving event → `cow`, or adult females → `cow`) needs a number outside 20C/20D's 043/044.
  - **Melk vs milk recording list:** same open question as round 1 (pregnant/sick cows show Melk and count in `cows_expected` but aren't on the recording list).
  - **"Auto (by age)" label:** picking Auto on a cow makes her a heifer without a warning. Left alone (sheep see the same label); worth a hint if the farmers trip over it.
  - Melk and the status chips are one either/or row (no "Melk + Pregnant"): acceptable for now.
  - A calving logged on a sheep doesn't update the cached status: not a valid sheep event type; cosmetic.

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

### 2026-12-15 — plan check + S1 + S2 + Release + review rounds 1–2 — DONE (IN REVIEW)

- Done: prerequisite check (BE 844 / FE 981 on `main` `ab1aef7`); plan check (fixed: missed `lifePhaseSql()` copy, client species path, no-dob rule, sheep in milk; see Deviations); both slices; CLAUDE.md; two fresh auditor rounds with fixes.
- Commit(s): `276b6ce` S1, `9ed5930` S2, `80a0356` docs, `14149e8` review 1, `0a2e3eb` review 2. Branch `phase-20b`, not pushed.
- Tests: BE 904 pass / FE 1003 pass; lint, vue-tsc clean; knip only pre-existing items; MariaDB 11.4 (TZ=UTC) 36/36 files at `9ed5930` (later commits touch no SQL). Curl on a local dev server (temp seeded DB): `milking_count` = `cows_expected` = `?in_milk=1` count (61); a REST calving on heifer C067 made her `cow`, milking 62, heifers 11 → 10.
- Next: user decisions below, orchestrator `/code-review`, phone check, then merge + deploy.
- Decisions for the user before deploy:
  1. Production animal count since the 2026-12-14 wipe: if > 0, add a backfill (adult/calved females → `cow`), else they turn into heifers on deploy.
  2. Milk recording list: show pregnant/sick cows in milk too (matches Melk + `cows_expected`), or keep `active` only?
- Notes: plan file edits are in the working tree only (never staged, as instructed; they sit on top of the user's own uncommitted plan edits). Pre-existing, not fixed: seed 003 treatments insert (`issue.cow_id`), `demo_farm_seed.js` uses the pre-038 `cows` table. Status board (PLAN.md) for the orchestrator: 20B → IN REVIEW, branch `phase-20b`, 2026-12-15.

### 2026-12-15 — local end-to-end check (MariaDB in Docker) — DONE (IN REVIEW)

- Done: production build (`node dist/index.js`, `NODE_ENV=production`) on a fresh MariaDB 11.4 database (`mh-rehearsal`, TZ=UTC), all 43 migrations + production seed. Created a cattle and a sheep farm through `POST /api/farms`, then drove the phone scenarios through the API (script: batch-add as Cow, uncalved heifers, bull, calf, online calving, offline calving via `/sync/push`, sync pull, treatments, preg check, dry-off, calving delete, KPIs, `?in_milk`, `?life_phase`; sheep: ewe in milk, lambing, ewe withdrawal). 24/24 checks pass.
- Not covered: the screens themselves (badge, chip, milk list, offline cache after a calving). No browser tools, as instructed; those are covered by the frontend unit tests and stay on the phone checklist.
- Cleanup: test database dropped, container stopped.

### 2026-12-15 — production check for decision 1 (read-only) — RESOLVED

- Production since the wipe: ANGORA 2 animals (both female, `life_phase_override = 'cow'` already, 3 breeding events incl. 1 calving, no treatments/issues/milk); DEMO and SKAAP 0 animals.
- Both phases are set by hand, so 20B changes nothing for them. **No backfill and no wipe needed.** The user allowed removing them if easier; not done, as nothing needs it.
- Re-check this count right before deploying if more animals get added.

### 2026-12-15 — decision 2: milk recording list — DONE (IN REVIEW)

- User decision: show pregnant and sick cows in milk recording. `MilkRecordingView` now lists every animal in milk (`isInMilkPhase()` with the species-aware phase), the same rule as the Melk badge and `cows_expected`; dry, sold and dead stay off. Sick cows on withdrawal keep the existing withdrawal flag and auto-discard. Test updated (pregnant + sick listed, dry + sold not). CLAUDE.md note updated.
- Tests: FE 1003 pass; typecheck and lint clean. No server change.

### 2026-12-15 — `/code-review` on `phase-20b` + fixes — DONE (IN REVIEW)

- Fixed:
  - **Sheep while the species list isn't loaded (important ×2):** `getById()`/`farmSpecies` fall back to the cattle config, so offline before `/species` loads a ewe could be cached as a cow after a "calving", and the offline treatment store gave ewes no milk withdrawal. New `speciesStore.speciesCodeFor(animal)` (own species row, else the farm's `species_code` from the login, never a guessed cattle); `lifePhasesFor()` uses it and has a built-in sheep phase set. Tests: unloaded species on a sheep farm → no cow phase, ewe gets offline withdrawal.
  - **All status transitions mirrored locally (pre-existing):** `applyEventLocally()` applies the client copy of `STATUS_TRANSITIONS` (new in `client/src/config/breedingEventTypes.ts`, parity test against `server/helpers/breedingSchemas.ts`) to the cached animal for creates and edits, so an offline dry-off takes a cow off the milk list at once. The calving → cow phase stays cattle-only.
  - **Milk list breed type (nit):** `MilkRecordingView` passes the breed type, like the badge and the SQL.
  - **Sheep `heifer_count` = 0 (nit):** documented as cattle-only in CLAUDE.md (the old count of manual `ewe` overrides counted adult ewes, not replacements).
- Not changed:
  - **No backfill (important):** production checked read-only today: only ANGORA's 2 animals, both already `cow`. Re-check before deploy. A warning on "Auto" for adult females is left as a UX follow-up.
  - **Rejected offline calving keeps the cached cow (important):** every optimistic offline write works this way. The rejected change stays in the Sync panel's failed list, and the next full pull corrects the row. Undoing local side effects on rejection would be a syncManager-wide change.
- Files outside the original Owns: `client/src/stores/species.ts`, `client/src/config/breedingEventTypes.ts`, `client/src/stores/breedingEvents.ts`, `client/src/views/MilkRecordingView.vue`.
- Tests: BE 905 / FE 1007 pass; typecheck and lint clean.

### 2026-12-15 — Auto phase warning — DONE (IN REVIEW)

- User request: warn before a cow quietly becomes a heifer on "Auto".
- `AnimalFormView`: for a cattle female on Auto, a hint ("calf, then heifer until a calving is logged; choose Cow if she has calved"); when editing an animal saved as Cow and switching to Auto, an amber warning that she leaves the milk list and gets no milk withdrawal. `HerdManagement` batch add: the same hint for female batches on Auto. Sheep: no hint. New i18n keys (en + af): `animalForm.autoPhaseHint`, `animalForm.autoPhaseCowWarning`, `herdManagement.autoPhaseHint`. Tests in `AnimalFormView.test.ts` and `HerdManagement.test.ts`. Both views are outside the original Owns.
- **Incident:** at 13:58 the working-tree copies of `AnimalFormView.vue`, `HerdManagement.vue`, `en.json`, `af.json` and `AnimalFormView.test.ts` were found filled entirely with NUL bytes (unclean shutdown during an earlier, unrecorded attempt at this change; the session had restarted). Nothing was recoverable; they were restored from `HEAD` and the change was rebuilt. `git fsck` clean; all plan files and CLAUDE.md intact.
- Tests: FE 1011 pass; typecheck and lint clean. No server change.
