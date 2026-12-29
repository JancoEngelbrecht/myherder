# Frontend components and design

Moved out of `CLAUDE.md` (the rules most tasks need stay there). Keep this file current when the behaviour changes.

## i18n

Two locales: `en.json` and `af.json` in `client/src/i18n/`. Locale persisted to `localStorage('locale')`. All user-facing strings must have entries in both files. Keys are namespaced: `nav`, `login`, `dashboard`, `cows`, `cowForm`, `cowDetail`, `status`, `sex`, `analytics`, `common`, `sync`, `placeholder`, `featureFlags`, `users`, `settings`, `audit`, `profile`, `superAdmin`, `systemHealth`.

## Frontend Component Architecture (Atomic Design)

All frontend components live under `client/src/components/` in atomic tiers:

| Tier          | Path                    | Contents                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **atoms**     | `components/atoms/`     | SyncIndicator — purely visual, no children                                                                                                                                                                                                                                                                                                                                                               |
| **molecules** | `components/molecules/` | TeatSelector, AnimalSearchDropdown, **ChipMultiSelect** (one row of toggle chips), **ConfirmDialog**, **DateInput**, **DateTimeInput**, MedicationFormFields, MedicationQuickAddDialog, **TreatmentFormFields** (medicines, date, withdrawal preview, cost, vet, notes: log, group, edit), **MilkTakenOutRow** (one milk taken out entry; `canEdit`/`canDelete` switches, `showWhen` for date + session) |
| **organisms** | `components/organisms/` | AppHeader, BottomNav, AnimalCard, **AnimalGroupPicker** (group chips + tick list, `v-model` = animal ids; logic in `composables/useAnimalGroupFilter.ts`), **MilkTakenOut** (milk screen: session list, add/edit/delete), **MilkTakenOutHistory** (Milk History card)                                                                                                                                    |
| **views**     | `src/views/`            | Full pages — never import from `components/` root                                                                                                                                                                                                                                                                                                                                                        |

**Rules:**

- Always import from the correct tier path (e.g. `../components/organisms/AppHeader.vue`)
- Never place components in the flat `components/` root — always use a tier subfolder
- New components must be assigned to the lowest fitting tier
- **Reuse before building:** before writing new UI, check `components/` tiers and the global classes in `client/src/style.css` (e.g. `.btn-icon`, `.chip`, `.badge`, `.card`) and use what exists — never re-create an existing style/component under a new name; override only size/colour in scoped CSS. When the same markup or styling is needed in a second place, extract it into a shared component (lowest fitting tier) or a global class instead of copying it
- **Every delete action** must use `ConfirmDialog` (`molecules/ConfirmDialog.vue`) — never inline a delete dialog
  - Props: `:show`, `:message`, `:confirm-label`, `:cancel-label`, `:loading`; emits `@confirm`, `@cancel`
- Display issue types via `issueTypesStore.getByCode(code)?.name|emoji` — never i18n keys
- Milk withdrawal badge: always guard with `if (animal.value?.sex === 'male') return false`
- **Date fields** use `DateInput` (`molecules/DateInput.vue`) — never a native `type="date"`; date+time fields use `DateTimeInput` (v-model local `YYYY-MM-DDTHH:mm`, `min`/`max` the same format) — never `type="datetime-local"`. It always shows dd/mm/yyyy and keeps ISO `YYYY-MM-DD` in `v-model` (`''` while incomplete/invalid); props `min`, `max`, `required`, `disabled`, `id`; emits `change`. Display dates with `formatDate()`/`formatDateTime()` from `utils/format.ts` (day first on every locale), never bare `toLocaleDateString()`

**Action buttons in detail views:**

- Use `.actions-section` flex container + `.action-btn` class
- Mobile: `flex: 1 1 100%` (stacked, full width)
- Desktop ≥600px: `flex: 0 1 auto; width: auto` (side by side, auto width)

## Design System

CSS custom properties defined in `client/src/style.css`:

- Colors: primary `#2D6A4F`, danger `#D62828`, warning `#E07C24`, bg `#F4F1EC`, surface `#FFFFFF`, border `#E5E0D8`
- Fonts: DM Sans (body), JetBrains Mono (numbers/tags/badges)
- Border radius: 12px default, 8px small, 16px large
- Global utility classes: `.btn-primary`, `.btn-secondary`, `.btn-danger`, `.card`, `.badge`, `.badge-{status}`, `.form-group`, `.form-input`, `.page`, `.fab`, `.spinner`, `.empty-state`, `.mono`
- Note: `.btn-*` classes all have `width: 100%` by default — override with `.btn-sm-pill` or scoped `width: auto`
- **Filter chips:** `.filter-chips` (scrollable row) + `.chip` + `.chip-count` are global. Direct children of `.page-content` get full-bleed scroll (negative margins extend to viewport edges). Use `.filter-chips-wrap` for wrapping (non-scrolling) chip rows inside panels.

## Milk History: milk taken out (Phase 32)

Milk History (`views/MilkHistoryView.vue`) shows a collapsed **"Milk taken out: 23 L (4)"** card (`organisms/MilkTakenOutHistory.vue`) above the cows' milkings; opened, each entry newest first with date, session, reason, note, who (`molecules/MilkTakenOutRow.vue`, `show-when`). Delete only (ConfirmDialog, `milkTakenOut.deleteConfirm`), for the entry's recorder or an admin (`canChangeTakenOut` in `utils/milkTakenOut.ts`, also used by the milk screen); edits stay on the milk screen. The card follows the dates (an empty box = no limit: the start of the kept window / today), the session and the recorder (applied on the device: the route has no recorder filter). A cow, a search or Discarded only hide it (milk taken out belongs to no cow and is not discarded milk), and so does a worker without `can_record_milk`. It carries its own total for the whole range; the summary bar stays the milkings' "given" litres. Like the milkings it reads again when a filter or the dates change, not after a sync. Data: store `loadRange` (see offline-sync.md). Never call this milk "withdrawal": that is the medicine word.

## Suggested tag and name for new animals (Phase 33)

- Farm admin sets four patterns in Settings → **Reference generator** (own page `views/admin/ReferenceGeneratorView.vue`, route `/admin/reference-generator`, admin only; section `organisms/AnimalNumberingSettings.vue`), with a live example.
- `stores/farmSettings.ts` reads `/api/settings` for **every** user on login, app start and farm switch (`auth.ts`), and keeps it in `localStorage` under `farm_settings:<farm_id>`, so a worker's device has the patterns offline. `ensureKept()` reads the kept copy without a request. An answer without any pattern key (login not accepted by the server) keeps the device's patterns.
- `utils/animalNumbering.ts` (pure): `suggest({ patterns, sex, dob, tags })`. The next number = highest number in the tags matching the tag pattern for that sex and **birth year**, + 1; the name uses the same number. Females and males count separately. Tags of another shape are ignored.
- `composables/useNumberSuggestion.ts` on the new-animal form (`AnimalFormView`): runs when sex or date of birth changes, after "Save & next calf", and after a `TAG_TAKEN` (skipping the taken tag). Reads tags via `animalsStore.allTags()` (device herd, both sexes, dead and sold included: tags are unique farm-wide; each pattern only matches its own shape, so the counts stay separate). Tags found taken while the form is open (server `TAG_TAKEN` or the device check) are remembered until it closes. Fills a box only if empty or still holding its last suggestion. Nothing before the device's first download (`phoneFinishedPull()`), nothing on edit.
- Form order on a new animal: Sex (starts blank, required) → Date of birth → Tag → Name.
- Not used by bulk add in Herd Management.
