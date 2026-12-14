# Remove Guided Tours

> Status: READY — Phase 19.5 complete (main `56e9c71`); build before Phase 20A
> Rechecked against main `56e9c71` on 2026-12-14: inventory unchanged; baseline frontend tests **842 passing (80 files)** → expect **831** after phase 2
> Replaces: [plans/guided-tours.md](guided-tours.md) (feature being removed)
> Scope: frontend only — no server, API, migration or database changes

## Why

The driver.js walkthroughs pop up on first visit to each screen and leave a floating "?" button on 15 screens. Farmers find them in the way. Remove the feature completely: code, text, styling, library and tests.

---

## Agent Protocol (read first)

Any agent or session working on this plan must follow these rules so the next one knows exactly where things stand.

Default flow (project build process): a fresh session checks this plan against the code → **one session builds phases 1–5** → `/code-review` in a **separate** session (phase 6). The "Can run alongside" column only matters if the user chooses to split the build across parallel agents.

1. **Find your work:** read the [Progress Board](#progress-board). Take the first phase whose status is `TODO` and whose dependencies are all `DONE`.
2. **Claim it before editing:** set its status to `IN PROGRESS (<agent name or session>, <YYYY-MM-DD HH:MM>)` and save this file. Never work on a phase someone else has claimed.
3. **Stay in your lane:** only edit the files listed under your phase's **Owns**. If you need to change any other file, stop and write it under the phase's **Notes** for the user to decide.
4. **Tick as you go:** tick each `- [ ]` task the moment it is done, so an interrupted run can resume from the first unticked box.
5. **Verify, then commit:** run the phase's **Verify** commands. Commit **only the files the phase owns** (`git add <paths>`, never `git add .` / `-A`, because the working tree holds unrelated uncommitted work). Use the commit message given in the phase.
6. **Close out:** set status to `DONE (<commit sha>)` and add a line to the [Progress Log](#progress-log).
7. **If you stop early or fail:** set status to `BLOCKED: <one-line reason>`, leave ticked boxes as they are, and log what is left.
8. **A stale claim** (`IN PROGRESS` older than 2 hours with no new log line) may be taken over: note it in the log first.

**Never touch** (sync/write-path code from Phase 19.5, not part of this plan): `server/**`, `client/src/stores/**`, `client/src/services/syncManager.*`, `client/public/sw-custom.js`, `client/src/components/**/SyncPanel.vue`, `server/migrations/**`.

---

## Progress Board

| Phase | Title                                 | Depends on      | Can run alongside | Status         |
| ----- | ------------------------------------- | --------------- | ----------------- | -------------- |
| 1A    | Strip tours from main views (8)       | —               | 1B, 4             | DONE (e0a1e8a) |
| 1B    | Strip tours from admin views (7)      | —               | 1A, 4             | DONE (236b277) |
| 2     | Delete tour composable, button, tests | 1A, 1B          | 4                 | DONE (da31718) |
| 3     | Remove CSS, i18n text, driver.js      | 2               | 4                 | DONE (558351d) |
| 4     | Demo tooling + docs                   | —               | 1A, 1B, 2, 3      | DONE (e881334) |
| 5     | Verification gate + manual check      | 1A, 1B, 2, 3, 4 | —                 | DONE           |
| 6     | Independent audit + ship              | 5               | —                 | TODO           |

## Progress Log

<!-- Newest last. Format: YYYY-MM-DD HH:MM — <agent> — <phase> — <what happened / commit sha> -->

- 2026-12-14 22:45 — main session — 1A — tours stripped from 8 main views; lint/typecheck/knip clean — e0a1e8a
- 2026-12-14 22:45 — main session — 1B — tours stripped from 7 admin views; MedicationManagement `t` still used by resolveError, kept — 236b277
- 2026-12-14 22:50 — main session — 2 — deleted useTour, TourButton + 11 tests; typecheck clean — da31718
- 2026-12-14 22:55 — main session — 3 — removed tour CSS (65 lines), tour i18n en+af (pure deletions), uninstalled driver.js — 558351d
- 2026-12-14 23:00 — main session — 4 — demo tour helpers removed (demos/ is git-ignored: local-only edit), 2 save selectors → form submit; old plans marked REMOVED/OBSOLETE; Argo SKILL.md skipped (shared KB repo, see notes)
- 2026-12-14 23:10 — main session — 5 — automated gate green (831 tests); manual browser check left to user
- 2026-12-14 23:50 — main session — 5 — browser check 137/137 (admin + worker); found pre-existing worker+milk blank-on-reload bug (49 MB full sync), logged in notes, not fixed

---

## Decisions (settled — do not reopen)

| Question                                    | Decision                                         | Reason                                                        |
| ------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| Keep a "help" entry anywhere?               | No                                               | User asked for complete removal                               |
| `data-tour="..."` attributes                | Remove the **attribute** only, never the element | Only tour anchors; keeping the element keeps layout identical |
| Demo scripts that click `data-tour` buttons | Switch to text/role selectors                    | Only 2 clicks depend on them                                  |
| Old `tour_completed_*` localStorage keys    | Leave them                                       | Harmless; nothing reads them                                  |
| Old plan [guided-tours.md](guided-tours.md) | Keep, mark `REMOVED`                             | Preserves history                                             |

---

## Phases

### Phase 1A — Main views

**Owns:** `client/src/views/DashboardView.vue`, `AnimalListView.vue`, `MilkRecordingView.vue`, `MilkHistoryView.vue`, `LogIssueView.vue`, `LogTreatmentView.vue`, `BreedingHubView.vue`, `AnalyticsView.vue` (all in `client/src/views/`)

In each file remove: the `useTour` import, the `TourButton` import, the `const { startTour } = useTour(...)` block, the `<TourButton … />` tag, and every `data-tour="..."` attribute. Then remove any variable/import that was **only** used by the tour steps (e.g. `animalLabel`, `t`/`useI18n`, `hasFarmContext`, `offline`): check usages before deleting.

- [x] DashboardView (`dashboard`)
- [x] AnimalListView (`animal-list`)
- [x] MilkRecordingView (`milk-recording`)
- [x] MilkHistoryView (`milk-history`)
- [x] LogIssueView (`health-issues`)
- [x] LogTreatmentView (`treatments`)
- [x] BreedingHubView (`breeding-hub`)
- [x] AnalyticsView (`analytics`)

**Verify:**

```bash
grep -n "useTour\|TourButton\|data-tour\|startTour" client/src/views/*.vue   # → 0 hits
npx eslint client/src/views/*.vue
```

**Commit:** `refactor(tours): remove guided tours from main views`

**Notes:**

### Phase 1B — Admin views

**Owns:** `client/src/views/admin/SettingsView.vue`, `UserManagement.vue`, `MedicationManagement.vue`, `IssueTypeManagement.vue`, `BreedTypeManagement.vue`, `AuditLogView.vue`, `ReportsView.vue`

Same removal steps as 1A.

- [x] SettingsView (`settings`)
- [x] UserManagement (`user-management`)
- [x] MedicationManagement (`medication-management`)
- [x] IssueTypeManagement (`issue-type-management`)
- [x] BreedTypeManagement (`breed-type-management`)
- [x] AuditLogView (`audit-log`)
- [x] ReportsView (`reports`)

**Verify:**

```bash
grep -n "useTour\|TourButton\|data-tour\|startTour" client/src/views/admin/*.vue   # → 0 hits
npx eslint client/src/views/admin/*.vue
```

**Commit:** `refactor(tours): remove guided tours from admin views`

**Notes:**

### Phase 2 — Delete tour code

**Owns:** the 4 files below (deletions only)

- [x] Delete `client/src/composables/useTour.ts`
- [x] Delete `client/src/components/atoms/TourButton.vue`
- [x] Delete `client/src/tests/useTour.test.ts` (6 tests)
- [x] Delete `client/src/tests/TourButton.test.ts` (5 tests)

**Verify:**

```bash
grep -rn "useTour\|TourButton" client/src   # → 0 hits
npm --prefix client run typecheck
```

**Commit:** `refactor(tours): delete tour composable, button and tests`

**Notes:**

### Phase 3 — Styling, text, dependency

**Owns:** `client/src/style.css`, `client/src/i18n/en.json`, `client/src/i18n/af.json`, `client/package.json`, `client/package-lock.json`

- [x] `style.css`: delete the `/* ===== Driver.js Tour Overrides ===== */` block (~line 853, ~65 lines; ends after the `.driver-popover-arrow` rules)
- [x] `en.json`: delete the whole top-level `tour` key (~line 1839)
- [x] `af.json`: delete the whole top-level `tour` key (~line 1839)
- [x] `cd client && npm uninstall driver.js`

**Verify:**

```bash
grep -rn "driver" client/src                     # → 0 hits
node -e "for (const l of ['en','af']) if (require('./client/src/i18n/'+l+'.json').tour) throw l"
grep -rn "t('tour\.\|\$t('tour\." client/src     # → 0 hits
```

**Commit:** `chore(tours): remove tour styles, i18n text and driver.js`

**Notes:** Delete only the `tour` object; keep neighbouring keys (19.5 added sync conflict keys elsewhere).

### Phase 4 — Demo tooling + docs

**Owns:** `demos/helpers.ts`, `demos/lifecycle.demo.ts`, `.agents/skills/argo-demo-videos/SKILL.md`, `plans/guided-tours.md`, `plans/frontend-audit-fixes.md`, `plans/animal-rename.md`

- [x] `demos/helpers.ts`: delete `TOUR_IDS`, `suppressAllTours()`, `dismissTour()` and their 9 call sites; fix the header comment
- [x] `demos/lifecycle.demo.ts`: replace `[data-tour="issue-save"]` (~line 148) and `[data-tour="treat-save"]` (~line 181) with `page.locator('form button[type="submit"]')`
- [ ] (skipped, see Notes) Argo `SKILL.md` (~lines 232–238): drop `data-tour` from the selector list; semantic class becomes first choice
- [x] `plans/guided-tours.md`: status → `REMOVED (see remove-guided-tours.md)`
- [x] `plans/frontend-audit-fixes.md` (useTour lazy-import item) and `plans/animal-rename.md` (step 5.7 data-tour rename): mark `OBSOLETE: tours removed`

**Verify:**

```bash
grep -rn "tour" demos/   # → 0 hits
```

**Commit:** `chore(tours): drop tour handling from demo tooling and docs`

**Notes:** Argo `SKILL.md` not edited: the source is the shared `ai-knowledgebase` repo (`.agents/` here is a git-ignored mirror). Preferring `data-tour` there is harmless with none left in MyHerder; change it in the knowledge base if wanted. `demos/helpers.ts`: `extractIds()` and the module ID state existed only to feed tour suppression (which also re-set `farm_id`, already set by the app at login), so they went too; total waits kept the same so video timing is unchanged.

### Phase 5 — Verification gate

**Owns:** nothing (read-only, except fixing failures in files from phases 1–4: log any fix)

- [x] `npm --prefix client run typecheck`
- [x] `npm run lint`
- [x] `npm run knip` (no new unused exports/files)
- [x] `cd client && npm run test:run`: expect 831 passing (842 baseline − 11 tour tests); record in the log
- [x] `npm run build`
- [x] `grep -rni "tour\|driver" client/src`: only unrelated hits (e.g. words like "detour")
- [x] Manual (`npm run dev`, as admin **and** as worker): Dashboard, animal list, milk recording, milk history, log issue, log treatment, breeding hub, analytics, settings, every admin screen: no "?" button, no popup on first visit
- [x] FAB buttons (add animal, add user, log breeding, etc.) in the same place and working
- [x] Log issue and log treatment still save

**Notes:** Automated gate green (2026-12-14 23:10): 831/831 tests (78 files), lint/typecheck clean, build OK; knip only lists 3 pre-existing server seed scripts. Browser check done with Playwright on a throwaway SQLite DB (seed 001+002; seed 003 fails on its own: still uses `cow_id`). Admin 15 screens + worker 8 screens, 390×844, fresh browser (= first visit): no tour button, no tour popup, no JS/5xx errors, FABs bottom-right, log issue + log treatment saved (DB rows confirmed) as admin and worker: 137/137 checks. **Pre-existing bug found (not tour-related, same on 56e9c71):** worker with `can_record_milk` gets a blank app after reload while the 49 MB full sync (114k milk records) loads; not fixed here (out of scope).

### Phase 6 — Audit + ship

**Owns:** `client/dist/`, `PLAN.md`, `CLAUDE.md`, `MEMORY.md`

- [ ] `/code-review` in a separate session, then fix. Up to 3 review→fix rounds, stop early when a round is clean. Log each round
- [ ] Rebuild `client/dist` and commit it
- [ ] `CLAUDE.md`: frontend count still reads `645+` (actual ~831), so no change needed unless you refresh it
- [ ] `PLAN.md`: Phase 21 → `COMPLETE`, sub-plan link marked `(COMPLETE)`
- [ ] This file: status → `COMPLETE`

**Commit:** `chore(tours): rebuild dist, mark tour removal complete`

**Notes:**

---

## Risks

| Risk                                                                 | Likelihood          | Mitigation                                  |
| -------------------------------------------------------------------- | ------------------- | ------------------------------------------- |
| Leftover import/variable breaks build                                | Low                 | typecheck + lint + knip in phase 5          |
| Removing a wrapper element changes layout                            | Low                 | Remove the **attribute** only               |
| Demo video script breaks                                             | Medium if forgotten | Phase 4 updates both selectors              |
| Committing unrelated work from the shared working tree               | Medium              | Protocol rule 5: `git add` only owned paths |
| Merge conflicts with Phase 20 views (esp. `LogTreatmentView` in 20A) | Medium              | Build before 20A starts                     |

## Size

S — about 20 files touched, almost all deletions. No migration, no API change, no data impact.
