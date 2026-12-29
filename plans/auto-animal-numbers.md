# Phase 33: Suggested Tag and Name for New Animals

> Status: DEPLOYED 2026-12-29 (main 608ec16d). Reviewed, 4 fixes; update e2e 40/40. Audited 2026-12-29 (PASS WITH CHANGES, all changes written in). Branch `phase-33-auto-tags` (worktree `myherder.worktrees/phase-33`, off `origin/main` 77f34388).
> Asked by the user: workers type the tag and name by hand for every calf. Each farm should set its own numbering recipe, and the form should fill in the next number.
> Renumbering the existing males (BUL-) is **out of scope**. The user wants to discuss it after this phase is built.

## Progress board

| Slice | What                                                 | Status                    | Claimed by   | Last update |
| ----- | ---------------------------------------------------- | ------------------------- | ------------ | ----------- |
| 1     | Admin sets the numbering recipe, sees a live example | BUILT                     | main session | 2026-12-29  |
| 2     | Add form fills in tag and name, offline too          | BUILT                     | main session | 2026-12-29  |
| Close | Docs, gate, then /code-review in a separate session  | GATE DONE, review pending | main session | 2026-12-29  |

**Claim protocol:** before starting a slice, put your session name and the date in "Claimed by" and commit that line. Edit only the slice's **Owns** files and their tests. Never touch `server/services/writes/**`, `offlineWrite.ts`, `offlineCrud.ts` or the Dexie schema: this phase needs none of them. Log every finished slice at the bottom.

## Why

ANGORA numbers calves by birth year plus that year's count: tag `2601`, `2602` …, name `26001`, `26002` …. Bulls get `BUL-` in front and have **their own count**: tag `BUL-2601`, name `BUL-26001`. Today a worker works out the next number in their head and types it twice. Other farms use other systems, so the recipe has to be a setting and not code.

## What changes for the farmer

- **Settings → Animal numbering** (farm admin only). Four boxes, each empty by default:
  - Tag pattern for females, e.g. `{YY}{SEQ:2}`
  - Name pattern for females, e.g. `{YY}{SEQ:3}`
  - Tag pattern for males, e.g. `BUL-{YY}{SEQ:2}`
  - Name pattern for males, e.g. `BUL-{YY}{SEQ:3}`
  - A short help line lists the building blocks. A live example underneath shows what the next calf born this year would get.
- **Add animal / add calf after calving:** the form starts with **Sex** (blank, the worker must tap Female or Male), then **Date of birth**. Once both are filled in, the Tag and Name boxes fill with the next free number. They are only a **suggestion**: the worker can type over them. Changing the date of birth or the sex picks a new suggestion, unless the worker has already typed something there.
- No date of birth means no suggestion: the year always comes from the **birth year**, never from today.
- An empty pattern means no suggestion, which is how things work today. Farms that set nothing see no change.
- Editing an existing animal never changes its tag or name.
- Works offline: the next number comes from the herd stored on the device.

## Decisions (user, 2026-12-29)

1. Bull prefix is `BUL-`, on both the tag and the name.
2. Females and males have **separate counts** (heifer `2601` and bull `BUL-2601` can both exist).
3. The year is always the **birth year**.
4. Next number = **highest number already used** for that sex, pattern and year, **+ 1**. It is not a count of animals, because deleting an animal would then repeat a number.
5. Two digits is fine. A 100th calf becomes `26100` (the number grows and is never cut off).
6. **Suggestion only**: always editable.
7. Two offline devices may both suggest `2605`. The second save is refused by the existing duplicate-tag check (`TAG_TAKEN`, Phase 24), and the worker picks another number. No server-side number handout.
8. The **farm admin** sets the patterns (existing `/settings` screen, `requiresAdmin`).
9. Existing animals are not renumbered (separate discussion later).
10. `BUL-` on both tag and name; patterns start empty (no change for other farms); dead and sold animals keep their numbers (agreed 2026-12-29).
11. Form order: Sex → Date of birth → Tag → Name (see slice 2).
12. Old DevisaMelk tags that don't fit the pattern are simply ignored.
13. **Offline is a must:** the worker in the field with no signal gets a suggestion from the herd on the device. The only time there is no suggestion is while a device's **first-ever** herd download is still running (`phoneFinishedPull()` false): the tag box stays empty, as today. Once that download has finished, the suggestion works with or without signal.
14. **Sex starts blank** on a new animal, so a bull never gets a heifer number by mistake (user, after the audit).
15. Bulk add in Herd Management is out of scope.

## Pattern language

| Block      | Means                                           | Example (born 2026, number 7) |
| ---------- | ----------------------------------------------- | ----------------------------- |
| `{YY}`     | birth year, 2 digits                            | `26`                          |
| `{YYYY}`   | birth year, 4 digits                            | `2026`                        |
| `{SEQ:n}`  | the running number, padded to at least n digits | `{SEQ:3}` → `007`             |
| other text | copied as is                                    | `BUL-`, `ANG/`                |

Rules (checked on the server and in the settings screen):

- A **tag** pattern must contain exactly one `{SEQ:n}`, with n from 1 to 6. A **name** pattern may contain at most one.
- Only the blocks above; unknown `{…}` is refused. Max 50 characters after filling in, matching the column (`tag_number` is max 50).
- No `{YY}`/`{YYYY}` is allowed: the count then never starts over.

**Where the number comes from:** the **tag** pattern alone. The name uses the same number, so tag `2607` goes with name `26007`. The year is filled into the tag pattern, which then becomes a matcher (e.g. `^BUL-26(\d+)$`, case ignored). The device's animals are checked against it: same sex, not soft-deleted (deleted tags are renamed `__del_…`, so they never match anyway). The highest match + 1 is the suggestion; with no match it is 1. Dead and sold animals still count, so their numbers are never handed out again.

Counting by the matching tag, not by `dob`, means an animal whose date of birth is wrong or empty still blocks its number.

## Facts checked against the code (2026-12-29, `origin/main` 77f34388)

- Farm settings already exist as key/value rows: table `app_settings` (`key`, `value`, `farm_id`), route `server/routes/appSettings.ts`. **No migration needed.** `VALID_KEYS` is a whitelist, and `patchSchema` gives each key `Joi.string().max(255)`. GET returns only `PUBLIC_KEYS` + `milk_price_per_litre`; it is reachable without auth via `?farm_code` (login page).
- PATCH is `requireAdmin` and audit-logged. The `/settings` route has `meta: { form: true, requiresAdmin: true }`.
- Settings are **not** kept on the device today: `SettingsView`, `FinancialView` and `LoginView` call `api.get('/settings')` directly. There is no settings store.
- `AnimalFormView.vue` (610 lines) already reads `dob` and `sex` from the query (calving / offspring mode, `route.query.dob`), has `isEdit`, and shows the `TAG_TAKEN` error through `showTagTaken()`.
- Dexie `animals` table: `id, tag_number, name, status, sex, updated_at`. Dead and sold animals are kept on the device (confirmed in the audit, below).
- Sex values are `'female' | 'male'` (`server/services/writes/animals.ts`).
- Audit checks (2026-12-29):
  - Device keeps dead and sold animals: **confirmed**. `animalsStore.findTagOwner` scans `db.animals` (`!a.deleted_at`, any status) and is commented "dead and sold too … offline too".
  - `phoneFinishedPull()` is in `client/src/utils/phoneRead.ts`.
  - `server/tests/clientParity.test.ts` requires client utils directly (the pattern for shared rules).
  - `auth.ts` starts `initialSync()` after login (line ~210), which is where the settings load goes.
  - Form: `form.sex` defaults to `'female'` (line ~309). The offspring "next" branch resets tag, name and sex but keeps dob (the query). The old `from_calving` branch pre-fills `q.tag_number` and `q.sex`. `HerdManagement.vue` uses `batchCreate` (bulk add).

## Slices

Two vertical slices: each one gives the farmer something to see and use, followed by a closing gate.

### Slice 1: The admin sets the numbering recipe and sees an example

**Owns:**

- `client/src/utils/animalNumbering.ts` (new) + `client/src/tests/animalNumbering.test.ts`
- `server/routes/appSettings.ts` + `server/tests/appSettings.test.ts`
- `server/tests/clientParity.test.ts` (one new block)
- `client/src/stores/farmSettings.ts` (new) + its test
- `client/src/stores/auth.ts` (load call only)
- `client/src/views/admin/SettingsView.vue` + its test
- `client/src/i18n/en.json`, `client/src/i18n/af.json`

**Helper** `animalNumbering.ts` (pure, no Vue, no Dexie):

- `validatePattern(pattern, kind: 'tag' | 'name'): string | null` returns an error code or null.
- `fillPattern(pattern, year, seq): string`
- `nextSeq(tagPattern, year, existingTags: string[]): number`
- `suggest({ patterns, sex, dob, tags }): { tag: string | null, name: string | null }` returns nulls when there is no sex, no dob, no tag pattern for that sex, or an invalid pattern.
- Escape the literal text before building the matcher (`BUL-`, `.`, `+` …).
- Tests: the ANGORA examples (female `2601`/`26001`, male `BUL-2601`/`BUL-26001`); separate counts per sex; highest + 1 with gaps (2601, 2605 → 2606); a 100th → `26100`; other years ignored; case ignored; a `__del_` tag ignored; no sex or no dob → null; empty pattern → null; regex characters in the prefix; `{YYYY}`; no year block.

**Server** `appSettings.ts`:

- Add `tag_pattern_female`, `name_pattern_female`, `tag_pattern_male`, `name_pattern_male` to `VALID_KEYS`. The value is the pattern, or `''` to switch it off (allow empty for these four keys).
- Validate by **requiring the client helper**, the way `clientParity.test.ts` already requires `client/src/utils/withdrawal`. If requiring a client file from a route turns out to be a problem (build or tsconfig), use a small server copy plus a parity block in `clientParity.test.ts`. Note the choice in the log.
- GET: return the four keys **only to an authenticated caller** (JWT farm), never on the `farm_code` path the login page uses.
- Tests: save + read back; invalid pattern → 400; `''` clears; worker → 403 on PATCH; worker JWT can read the keys; not returned on the `farm_code` path.

**Store** `farmSettings.ts`:

- `load()`: `GET /settings`, kept in `localStorage` under a **farm-scoped key** (`farm_settings:<farm_id>`). When the request fails (offline), the kept copy is used. `patterns` is a computed value with the four keys.
- **Loaded for every user, not only admins** (audit point 1): call `load()` next to where `auth.ts` starts `initialSync()`, i.e. on login, on app start with a stored session, and after a farm switch / enter-farm. A failure stays quiet, and the kept copy is used.
- `SettingsView` calls `load()` again after saving.

**Settings screen:**

- New section "Animal numbering": four boxes, a help line with the blocks, an error under each box (from `validatePattern`) before saving, and a live example: "Next female born in 2026: tag 2601, name 26001" (and the same for male). The example uses the helper with no existing tags.
- i18n en + af: section title, four labels, help line, example lines, error texts.

**Verify (seen by a person):** as admin, type `BUL-{YY}{SEQ:2}` and the example shows `BUL-2601`. Save, reload, and it is still there. Type `{XX}` and an error shows and saving is blocked. Log in as a worker, turn off the network and reload: `localStorage` holds the patterns.

### Slice 2: The add form fills in tag and name, offline too

**Owns:**

- `client/src/views/AnimalFormView.vue` + `client/src/tests/AnimalFormView.test.ts`
- `client/src/composables/useNumberSuggestion.ts` (new) + its test
- `client/src/stores/animals.ts` (one new read helper only)
- `client/src/i18n/en.json`, `client/src/i18n/af.json`

**Field order** (decision 11): Sex → Date of birth → Tag → Name, then the rest as today. Same order on the edit form. Update the existing form tests that depend on the order.

**Sex starts blank on a new animal** (decision 14):

- `form.sex` starts as `''` instead of `'female'`. The offspring "next calf" reset also sets `''`, not `'female'`. Edit mode keeps the animal's sex. The old calving link still pre-fills `q.sex`.
- `validate()` already requires sex (`errors.sex`). Check that nothing else breaks on `''`: the life-phase options (`form.sex === 'male' ? … : …`), the sheep/life-phase computed at line ~278, and the `payload.sex === 'female'` branch in `handleSubmit`. Neither button is active until tapped.

**Herd read** (audit point 5): new `animalsStore.tagsForSex(sex): Promise<string[]>`, next to `findTagOwner`, with the same `db.animals` filter style (`!a.deleted_at`). Returns `[]` on a Dexie error, like `findTagOwner`.

**Composable** `useNumberSuggestion(form, { isEdit })`:

- Only for a new animal (`!isEdit`).
- Runs when `sex` or `dob` changes, and **when the form moves to the next calf** (audit point 2: twins can keep the same sex and dob, so a watcher alone would not fire). Expose `refresh()` and call it right after `router.replace` in the offspring "next" branch.
- Before suggesting: `phoneFinishedPull()` must be true (decision 13). Otherwise suggest nothing.
- Fills Tag / Name only when the box is empty or still holds the previous suggestion. It never overwrites what the worker typed, or a tag that came in through the old calving link (`q.tag_number`).
- After a save is refused with `TAG_TAKEN`, call `refresh()` once the store has the other animal (the existing error message stays).
- A small hint under the Tag box when it holds a suggestion: "Suggested, you can change it" (i18n en + af).

**Tests:**

- Female born 2026 → `2601`/`26001`; then switching to male → `BUL-2601`/`BUL-26001`.
- Typed text is never overwritten.
- No sex → no suggestion.
- **Twin heifers:** calf 1 saved, then calf 2 gets `2602`.
- Old calving link tag kept.
- Edit mode suggests nothing.
- Offline with the download finished → suggestion; first download unfinished → empty.
- Empty patterns → behaves as today.

**Verify (seen by a person):** with ANGORA patterns set, turn off the network, add a calf: tap Male, pick a 2026 date of birth, and the boxes show the next `BUL-26..` numbers. Record twins from a calving and both calves get numbers in a row.

### Closing: docs and gate

**Owns:** `docs/reference/api.md` (settings keys), `docs/reference/frontend.md` (numbering helper + composable), `PLAN.md`, this plan

- Lint, typecheck (server + client), both test suites, `npm run test:mysql`, knip, format check.
- Then one `/code-review` in a separate session.

## Out of scope

- Bulk add in Herd Management (`HerdManagement.vue` → `animalsStore.batchCreate`): no suggestions there.
- Renumbering existing animals (to discuss after the build).
- `FinancialView` and `LoginView` keep calling `/settings` themselves.

## Risks

- **Offline collision:** accepted (decision 7). The existing `TAG_TAKEN` path covers it.
- **Partial herd on the device:** settled by decision 13 (no suggestion until the first download is done). Slice 2 test: offline + download finished → suggestion; first download unfinished → empty.
- **Herd on the device a little behind:** a calf added on another device since the last sync is not seen yet. The suggestion may repeat that number, and `TAG_TAKEN` catches it on sync (decision 7).
- **Old tags that don't fit the pattern** (e.g. imported DevisaMelk numbers) simply don't count. This matters for the later male renumbering talk.

## Audit outcome (2026-12-29, against `origin/main` 77f34388)

Verdict PASS WITH CHANGES. All changes are in this plan now:

1. Workers never open Settings, so the patterns are loaded for every user on login, app start and farm switch, and kept per farm (slice 1, Store).
2. Twins with the same sex and dob: the suggestion re-runs on "next calf" through `refresh()` (slice 2).
3. Sex starts blank (decision 14).
4. Re-cut from five layer slices into two vertical slices plus a closing gate.
5. Herd read goes through a store helper next to `findTagOwner`, not raw Dexie in the view.
6. Test that a tag from the old calving link is never overwritten.

Also added: an out-of-scope list (bulk add), and form tests to update for the new field order.

## Log

- 2026-12-29: plan written after the user answered the 9 questions.
- 2026-12-29: audited (PASS WITH CHANGES); user chose sex blank and approved all fixes; plan updated.
- 2026-12-29: user said "implement plan" in the same session; built both slices.
  - Slice 1 (commit 10aa61ab): server validation is a small server copy (`server/helpers/animalNumbering.ts`) plus a parity block. A route requiring a client file would not be in `dist/` in production. The numbering section is its own organism (`AnimalNumberingSettings.vue`, global `.card`), because SettingsView's styles are scoped. SettingsView now reads `/settings` once, through the store. Literal braces in i18n are escaped as `{'{'}`.
  - Slice 2: tag and name inputs got ids (`#animal-tag`, `#animal-name`). The composable is tested through `AnimalFormView.test.ts` (9 new tests: ANGORA numbers, own bull count, no sex, typed text kept, first download not done, no patterns, twins, old calving link, edit, TAG_TAKEN → next number). There is no separate composable test file.
  - Gate: lint (one warning already on main, in sync.ts), typecheck server + client, jest 1427, vitest 2030 (after review fixes), `test:mysql` 62/62 files (run with `TZ=UTC`, one run at a time), knip and format (nothing new).
- 2026-12-29: `/code-review` on the branch found 4 problems, all fixed with tests:
  1. Next number from **all** tags (both sexes), so a shared pattern never offers a cow's tag to a bull. Different patterns still count separately. `tagsForSex` replaced by `allTags`.
  2. The settings section refills only boxes the admin hasn't changed, so a slow save or read can't wipe typing.
  3. An answer without pattern keys (login not accepted) keeps the device's saved patterns.
  4. Taken tags are remembered for the life of the form, and the device's own taken check also offers the next number.
  - (The first `/code-review` ran in the main folder on another session's changes: DateInput, the dismiss button, AnimalReproView. Not Phase 33, left alone.)
- 2026-12-29: merged with main c41dd87a (Phase 34; clientParity conflict, both blocks kept), dist rebuilt, update e2e (`--update-from origin/main`) 40/40. Pushed 608ec16d. First deploy run failed at the upload (SSH timeout GitHub→host, nothing changed on the server), re-run succeeded. Live index hash matches the build.
- 2026-12-29 (user, after deploy): the numbering section moved out of the Settings page into its own screen **Reference generator** (`/admin/reference-generator`, `ReferenceGeneratorView.vue`), opened from a row in the Settings list (admin tools), like Breeding alerts.
