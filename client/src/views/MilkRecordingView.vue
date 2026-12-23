<template>
  <div class="page">
    <AppHeader :title="t('milkRecording.title')" show-back back-to="/" />

    <div class="controls">
      <!-- Date picker -->
      <div class="date-row">
        <label class="control-label" for="milk-session-date">{{ t('milkRecording.date') }}</label>
        <!-- Not v-model: entries are saved against this date, so it only takes complete dates -->
        <DateInput
          id="milk-session-date"
          :model-value="selectedDate"
          class="session-date"
          :max="today"
          required
          @update:model-value="onDateChange"
        />
      </div>

      <!-- Time picker — drives the derived session badge -->
      <div class="time-row">
        <label class="control-label">{{ t('milkRecording.sessionTime') }}</label>
        <input
          :value="selectedTime"
          type="time"
          class="form-input time-input"
          @input="chooseTime(($event.target as HTMLInputElement).value)"
        />
        <span class="derived-session-badge"> → {{ t(`milkRecording.${selectedSession}`) }} </span>
      </div>

      <!-- Search -->
      <div>
        <SearchInput v-model="searchQuery" :placeholder="t('milkRecording.search')" />
      </div>
    </div>

    <!-- A new session started while this one is still open: stays until the worker decides -->
    <div v-if="startedSession" class="session-notice" role="alert" data-session-choice>
      <p>
        {{
          t('milkRecording.sessionStarted', {
            current: t(`milkRecording.${startedSession}`),
            session: t(`milkRecording.${selectedSession}`),
            date: formatDate(selectedDate),
          })
        }}
      </p>
      <div class="session-notice-actions">
        <button type="button" class="btn-primary" @click="onSwitch">
          {{ t('milkRecording.sessionSwitch', { current: t(`milkRecording.${startedSession}`) }) }}
        </button>
        <button type="button" class="btn-secondary" @click="keepSession">
          {{ t('milkRecording.sessionKeep', { session: t(`milkRecording.${selectedSession}`) }) }}
        </button>
      </div>
    </div>

    <!-- View history link -->
    <div class="history-link-row">
      <router-link to="/milk/history" class="history-link">
        {{ t('milkRecording.viewHistory') }}
        <AppIcon name="arrow-right" :size="14" />
      </router-link>
    </div>

    <!-- Error banner -->
    <div v-if="milkStore.error && !milkStore.loading" class="fetch-error-banner">
      {{ resolveError(milkStore.error, t) }}
      <button
        v-if="milkStore.offlineUnavailable"
        type="button"
        class="btn-secondary retry-btn"
        @click="loadRecords({ force: true })"
      >
        {{ t('common.retry') }}
      </button>
    </div>

    <!-- Offline inside the kept history: working from this phone, nothing is wrong -->
    <p v-if="milkStore.offlineLocal && !milkStore.loading" class="offline-note" role="status">
      {{ t('milkRecording.offlineNotice') }}
    </p>

    <!-- Offline, and this phone never finished downloading the herd -->
    <p v-if="animalsStore.partialHerd && !animalsStore.loading" class="offline-note" role="status">
      {{ t('animals.herdIncomplete') }}
    </p>

    <!-- The herd could not load (not an offline answer: that one shows the phone's herd) -->
    <div v-if="herdFailed" class="fetch-error-banner">
      {{ resolveError(animalsStore.error, t) }}
    </div>

    <!-- Milk taken out of this session's usable milk (Phase 29 part B) -->
    <!-- Always mounted: a half-typed entry survives a session change or reload -->
    <MilkTakenOut
      ref="takenOutPanel"
      :date="selectedDate"
      :session="selectedSession"
      :readonly="milkStore.loading || milkStore.offlineUnavailable || dateFieldEmpty"
      :usable="summary.usableBeforeTakenOut"
    />

    <!-- Loading (the session, or the whole herd: never list cows from a partial herd) -->
    <div v-if="milkStore.loading || herdLoading || !withdrawalReady" class="empty-state">
      <span class="spinner" />
      <p>{{ t('common.loading') }}</p>
    </div>

    <!-- No cow in milk matches the search: say which animals do, and why they aren't here -->
    <div v-else-if="filteredCows.length === 0 && notInMilkMatches.length" class="empty-state">
      <p>{{ t('milkRecording.notInMilkMatches') }}</p>
      <ul class="not-in-milk-list">
        <li v-for="m in notInMilkMatches" :key="m.animal.id">
          <router-link :to="`/animals/${m.animal.id}`" class="not-in-milk-link">
            <span class="mono">{{ m.animal.tag_number }}</span>
            <span v-if="m.animal.name"> · {{ m.animal.name }}</span>
            <span> · {{ t(`milkRecording.notInMilkReason.${m.reason}`) }}</span>
          </router-link>
        </li>
      </ul>
    </div>

    <!-- No cows (not when the herd failed to load: the banner above says so) -->
    <div v-else-if="filteredCows.length === 0 && !herdFailed" class="empty-state">
      <p>{{ t('milkRecording.noActiveCows') }}</p>
    </div>

    <!-- Cow list -->
    <div v-else class="cow-list">
      <MilkEntryCard
        v-for="cow in filteredCows"
        :key="cow.id"
        :cow="cow"
        :record="milkStore.getRecord(cow.id)"
        :sync-status="milkStore.getStatus(cow.id)"
        :on-withdrawal="isOnWithdrawal(cow.id)"
        :withdrawal-until="withdrawalEndDate(cow.id)"
        :readonly="milkStore.offlineUnavailable || dateFieldEmpty"
        :duplicate-sample="duplicateSamples.has(sampleKey(milkStore.getRecord(cow.id)))"
        :calf-day="cardUse(cow) ? calfDayOf(cow) : null"
        :calved-on="cow.last_calving_date ? String(cow.last_calving_date).slice(0, 10) : null"
        :milk-use="cardUse(cow)"
        @update="(litres) => handleUpdate(cow.id, litres)"
        @update-sample="(sample) => handleSampleUpdate(cow.id, sample)"
        @update-use="(use) => handleUseUpdate(cow.id, use)"
      />
    </div>

    <ConfirmDialog
      :show="confirmSwitch"
      :message="t('milkRecording.sessionLose')"
      :confirm-label="t('milkRecording.sessionSwitchAnyway')"
      :cancel-label="t('common.cancel')"
      data-session-choice
      @confirm="switchNow"
      @cancel="confirmSwitch = false"
    />

    <!-- Summary footer -->
    <!-- Milk given and usable milk, always named apart (Phase 29) -->
    <div v-if="!milkStore.loading && qualifyingCows.length > 0" class="summary-footer">
      <div>
        {{
          t('milkRecording.summaryRecorded', {
            recorded: summary.recorded,
            total: qualifyingCows.length,
          })
        }}
      </div>
      <div data-summary-litres>{{ summaryLitres }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import AppHeader from '../components/organisms/AppHeader.vue'
import AppIcon from '../components/atoms/AppIcon.vue'
import MilkEntryCard from '../components/molecules/MilkEntryCard.vue'
import MilkTakenOut from '../components/organisms/MilkTakenOut.vue'
import { useMilkTakenOutStore } from '../stores/milkTakenOut'
import SearchInput from '../components/atoms/SearchInput.vue'
import DateInput from '../components/molecules/DateInput.vue'
import ConfirmDialog from '../components/molecules/ConfirmDialog.vue'
import { useAnimalsStore, computeLifePhase } from '../stores/animals'
import { useSpeciesStore } from '../stores/species'
import { useBreedTypesStore } from '../stores/breedTypes'
import { isInMilkPhase } from '../utils/inMilk'
import { useMilkRecordsStore } from '../stores/milkRecords'
import { resolveError } from '../utils/apiError'
import { useMilkSessionClock } from '../composables/useMilkSessionClock'
import { useToast } from '../composables/useToast'
import { formatDate } from '../utils/format'
import { deriveSession } from '../utils/milkSession'
import { calfMilkDay, defaultMilkUse, isDiscardingUse, type CalfChoice } from '../utils/calfMilk'
import { isOnline, animalsVersion, milkVersion, queuedChanges } from '../services/syncManager'
import { watchQueued } from '../services/offlineRead'
import { fetchMilkWithdrawals, readMilkWithdrawals } from '../services/milkWithdrawals'
import db from '../db/indexedDB'

const { t } = useI18n()
const toast = useToast()

const animalsStore = useAnimalsStore()
const milkStore = useMilkRecordsStore()
const takenOutStore = useMilkTakenOutStore()
const takenOutPanel = ref<{ hasUnsaved: () => boolean } | null>(null)

const searchQuery = ref('')

// A change of date or session (e.g. the time crosses a boundary, see deriveSession)
// triggers the loadRecords watcher below
const {
  today,
  selectedDate,
  selectedTime,
  selectedSession,
  startedSession,
  choose,
  chooseTime,
  chooseDate,
  switchToCurrent,
  keepSession,
  noteEntry,
} = useMilkSessionClock({
  // A half-typed milk taken out entry holds the session too
  hasUnsaved: () => milkStore.hasUnsaved() || !!takenOutPanel.value?.hasUnsaved(),
  onMoved: (from) =>
    toast.show(
      t('milkRecording.sessionMoved', {
        session: t(`milkRecording.${selectedSession.value}`),
        date: formatDate(selectedDate.value),
      }),
      'info',
      15000,
      {
        label: t('milkRecording.sessionBack', {
          session: t(`milkRecording.${deriveSession(from.time)}`),
        }),
        onClick: () => choose(from.date, from.time),
      }
    ),
})

// Values the server refused, or a sample number without litres, go with the session
const confirmSwitch = ref(false)
function onSwitch() {
  if (milkStore.wouldLose()) confirmSwitch.value = true
  else switchNow()
}
function switchNow() {
  confirmSwitch.value = false
  switchToCurrent()
}

// ── Qualifying cows: every animal in milk ("Melk") ───────────────────────────
// Calved cows / ewes that are active, pregnant or sick (not dry, sold or dead):
// the same rule as the Melk badge and the dashboard's cows_expected.

const speciesStore = useSpeciesStore()
const breedTypesStore = useBreedTypesStore()
function phaseOf(c) {
  return computeLifePhase(
    c,
    c.breed_type_id ? breedTypesStore.getById(c.breed_type_id) : null,
    speciesStore.lifePhasesFor(c)
  )
}

// The store may still hold a herd-list page (one page or a filtered set) until the
// whole herd arrives: listing from it would hide cows that are in milk
const herdLoading = computed(() => !animalsStore.fullHerd && animalsStore.loading)
const herdFailed = computed(
  () => !animalsStore.fullHerd && !animalsStore.loading && !!animalsStore.error
)

const qualifyingCows = computed(() =>
  animalsStore.fullHerd ? animalsStore.animals.filter((c) => isInMilkPhase(c, phaseOf(c))) : []
)

const searchTerm = computed(() => searchQuery.value.toLowerCase().trim())

function matchesSearch(c, q: string) {
  return c.tag_number.toLowerCase().includes(q) || (c.name && c.name.toLowerCase().includes(q))
}

const filteredCows = computed(() => {
  const q = searchTerm.value
  if (!q) return qualifyingCows.value
  return qualifyingCows.value.filter((c) => matchesSearch(c, q))
})

// ── Searched animals that aren't in milk ──────────────────────────────────────
// A farmer searching a tag that isn't listed learns why (dead, sold, dry, …)
// instead of thinking the cow is missing.

const NOT_IN_MILK_SHOWN = 3

function notInMilkReason(c): string {
  if (c.status === 'dead' || c.status === 'sold' || c.status === 'dry') return c.status
  if (c.sex === 'male') return 'male'
  return 'notCalved'
}

const notInMilkMatches = computed(() => {
  const q = searchTerm.value
  if (!q || filteredCows.value.length || !animalsStore.fullHerd) return []
  const inMilk = new Set(qualifyingCows.value.map((c) => c.id))
  return animalsStore.animals
    .filter((c) => !inMilk.has(c.id) && matchesSearch(c, q))
    .slice(0, NOT_IN_MILK_SHOWN)
    .map((animal) => ({ animal, reason: notInMilkReason(animal) }))
})

// ── Withdrawal helpers ────────────────────────────────────────────────────────

// The cards show before the server's withdrawal list answers (a slow link), and a cow on
// withdrawal never looks clean (her milk would go to the tank as fit):
//  - until the newest load has a good answer, the withdrawals kept on this phone count: the
//    last server list (it comes with every sync, also for milkers who may not see
//    treatments) and the treatments stored here;
//  - after a good answer the server's list rules (a treatment deleted elsewhere clears), plus
//    the phone's treatments with a change still queued: the server has not seen those yet;
//  - a request that fails or gets no answer counts as "not answered", it never replaces the
//    last good list; and only the newest load's answer is used.
const serverWithdrawal = ref<any[]>([])
const phoneWithdrawal = ref<any[]>([])
const queuedTreatments = ref<Set<string>>(new Set())
const localWithdrawalRead = ref(false)
const withdrawalAnswered = ref(false)
// The cards stay hidden until one of the two is known
const withdrawalReady = computed(() => withdrawalAnswered.value || localWithdrawalRead.value)

const endsAfter = (a: any, b: any) =>
  !b?.withdrawal_end_milk || new Date(a.withdrawal_end_milk) > new Date(b.withdrawal_end_milk)

/** Rows of an answer that cannot lift a flag (not certainly good and newest): they only add. */
function addKnownWithdrawals(rows: any[]) {
  const known = [...serverWithdrawal.value]
  for (const row of rows) {
    const at = known.findIndex((w) => w.animal_id === row.animal_id)
    if (at === -1) known.push(row)
    else if (endsAfter(row, known[at])) known[at] = row
  }
  serverWithdrawal.value = known
}

/** The withdrawals kept on this phone: the last server list, the treatments, and which are still queued. */
async function readLocalWithdrawal(queuedAtStart?: Awaited<ReturnType<typeof watchQueued>>) {
  try {
    const now = Date.now()
    const saved = await readMilkWithdrawals()
    const rows = await db.treatments
      .filter(
        (t: any) =>
          !t.deleted_at &&
          !!t.withdrawal_end_milk &&
          new Date(t.withdrawal_end_milk).getTime() > now
      )
      .toArray()
    // Queued at the start or by now: one pushed while the request was out is still unseen by its answer
    const queued = queuedAtStart ? await queuedAtStart() : await queuedChanges('treatments')
    // A good answer that came meanwhile rules: an older kept list must not add to it
    if (!withdrawalAnswered.value) addKnownWithdrawals(saved)
    phoneWithdrawal.value = rows
    queuedTreatments.value = queued.ids
    localWithdrawalRead.value = true
  } catch (e) {
    // Unreadable: the cards wait for the server's list instead
    console.warn('[milk] local withdrawals unavailable', e)
  }
}

// O(1) lookup: indexed by animal_id (backend returns animal_id, not cow_id)
const withdrawalMap = computed(() => {
  const map = {}
  for (const w of serverWithdrawal.value) {
    map[w.animal_id] = w
  }
  for (const t of phoneWithdrawal.value) {
    if (withdrawalAnswered.value && !queuedTreatments.value.has(t.id)) continue
    if (endsAfter(t, map[t.animal_id])) map[t.animal_id] = t
  }
  return map
})

function isOnWithdrawal(cowId) {
  const entry = withdrawalMap.value[cowId]
  if (!entry?.withdrawal_end_milk) return false
  return new Date(entry.withdrawal_end_milk).getTime() > Date.now()
}

function withdrawalEndDate(cowId) {
  return withdrawalMap.value[cowId]?.withdrawal_end_milk ?? null
}

// ── Calf milk (Phase 29) ──────────────────────────────────────────────────────
// For 5 days after calving (the session's date counts, not today) the card advises that
// the milk is for the calf; the worker chooses Calf or Use. Withdrawal wins over both.

function calfDayOf(cow): number | null {
  return calfMilkDay(cow.last_calving_date, selectedDate.value)
}

// Milkings kept on this device for cows inside their calf days: the cow's last choice
// decides the advice. Read again on a new session and after a sync.
const calfHistory = ref<Record<string, any[]>>({})
let historyLoad = 0
const calfCowIds = computed(() =>
  qualifyingCows.value
    .filter((c) => calfDayOf(c) != null)
    .map((c) => c.id)
    .sort()
    .join(',')
)

async function loadCalfHistory() {
  const load = ++historyLoad
  const ids = calfCowIds.value ? calfCowIds.value.split(',') : []
  if (!ids.length) {
    calfHistory.value = {}
    return
  }
  try {
    const rows = await db.milkRecords.where('animal_id').anyOf(ids).toArray()
    if (load !== historyLoad) return
    const byCow: Record<string, any[]> = {}
    for (const r of rows) (byCow[r.animal_id] ??= []).push(r)
    calfHistory.value = byCow
  } catch (e) {
    // Unreadable: every cow in her calf days starts on Calf
    console.warn('[milk] calf milk history unavailable', e)
  }
}

/**
 * What the Calf/Use buttons show, or null when the cow has none: the record's own choice
 * once saved (a milking saved without one shows as Use), else the advice. No buttons
 * on withdrawal, nor on a milking the server marked as withdrawal milk.
 */
function cardUse(cow): CalfChoice | null {
  const calfDay = calfDayOf(cow)
  if (!calfDay || isOnWithdrawal(cow.id)) return null
  const r = milkStore.getRecord(cow.id)
  if (r?.milk_use === 'withdrawal') return null
  if (r?.milk_use === 'calf' || r?.milk_use === 'used') return r.milk_use
  if (r && r.litres != null) return 'used'
  return defaultMilkUse({
    calvedOn: cow.last_calving_date,
    date: selectedDate.value,
    session: selectedSession.value,
    history: calfHistory.value[cow.id] ?? [],
  })
}

/** The milk use a litres save of this cow carries. */
function milkUseFor(cowId: string) {
  if (isOnWithdrawal(cowId)) return 'withdrawal'
  // Marked as withdrawal milk by the server (maybe after it was saved): it stays so
  if (milkStore.getRecord(cowId)?.milk_use === 'withdrawal') return 'withdrawal'
  const cow = animalsStore.animals.find((c) => c.id === cowId)
  const shown = cow ? cardUse(cow) : null
  if (shown) return shown
  // Outside the calf days a litres edit keeps a choice made earlier
  const r = milkStore.getRecord(cowId)
  return r?.milk_use === 'calf' || r?.milk_use === 'used' ? r.milk_use : null
}

// ── Summary ─────────────────────────────────────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100

const summary = computed(() => {
  let recorded = 0,
    given = 0,
    withdrawal = 0,
    calf = 0
  for (const c of qualifyingCows.value) {
    const r = milkStore.getRecord(c.id)
    // A sample number typed without litres is not saved yet: not a recorded milking
    if (r && r.litres != null) {
      recorded++
      const litres = Number(r.litres) || 0
      given += litres
      // Withdrawal wins: the screen's flag, or what the server decided
      if (isOnWithdrawal(c.id) || (r.milk_discarded && r.milk_use !== 'calf')) withdrawal += litres
      else if (r.milk_use === 'calf') calf += litres
    }
  }
  // Milk taken out of the session (part B): not per cow, never clamped at 0
  const takenOut = takenOutStore.rows.reduce((s, r) => s + (Number(r.litres) || 0), 0)
  return {
    recorded,
    given: round2(given),
    withdrawal: round2(withdrawal),
    calf: round2(calf),
    takenOut: round2(takenOut),
    usableBeforeTakenOut: round2(given - withdrawal - calf),
    usable: round2(given - withdrawal - calf - takenOut),
  }
})

/** "Given 420 L • Withdrawal 12 L • Calf 18 L • Usable 390 L" (empty parts left out). */
const summaryLitres = computed(() => {
  const s = summary.value
  const parts = [t('milkRecording.summaryGiven', { litres: s.given })]
  if (s.withdrawal) parts.push(t('milkRecording.summaryWithdrawal', { litres: s.withdrawal }))
  if (s.calf) parts.push(t('milkRecording.summaryCalf', { litres: s.calf }))
  if (s.takenOut) parts.push(t('milkRecording.summaryTakenOut', { litres: s.takenOut }))
  parts.push(t('milkRecording.summaryUsable', { litres: s.usable }))
  return parts.join(' • ')
})

// ── Sample numbers ────────────────────────────────────────────────────────────

/** Comparison key: trimmed, case-insensitive; '' when the cow has no sample number. */
function sampleKey(record: any): string {
  return (record?.sample_number ?? '').trim().toUpperCase()
}

/** Sample numbers used by two or more listed cows in this session (warn, never block).
 * Only cows on this screen count: a match with a cow no longer in milk can't be found. */
const duplicateSamples = computed(() => {
  const seen = new Set<string>()
  const dupes = new Set<string>()
  for (const cow of qualifyingCows.value) {
    const key = sampleKey(milkStore.getRecord(cow.id))
    if (!key) continue
    if (seen.has(key)) dupes.add(key)
    else seen.add(key)
  }
  return dupes
})

// ── Actions ───────────────────────────────────────────────────────────────────

/** litres null = the box was cleared: the cow has no milking this session. */
function handleUpdate(cowId, litres: number | null) {
  noteEntry()
  if (litres === null) milkStore.removeRecord(cowId)
  else milkStore.autoSave(cowId, { litres }, saveContext(cowId))
}

function handleSampleUpdate(cowId, sampleNumber: string) {
  noteEntry()
  milkStore.autoSave(cowId, { sampleNumber }, saveContext(cowId))
}

/** Calf or Use pressed: saved at once on a saved milking, else it goes with the litres. */
function handleUseUpdate(cowId, milkUse: CalfChoice) {
  noteEntry()
  milkStore.autoSave(cowId, { milkUse }, saveContext(cowId))
}

/** The session being recorded + this cow's withdrawal state and milk use. */
function saveContext(cowId) {
  const onWithdrawal = isOnWithdrawal(cowId)
  const endDate = withdrawalEndDate(cowId)
  const milkUse = milkUseFor(cowId)
  return {
    session: selectedSession.value,
    date: selectedDate.value,
    sessionTime: selectedTime.value,
    milkUse,
    discarded: isDiscardingUse(milkUse),
    discardReason:
      onWithdrawal && endDate
        ? t('milkRecording.withdrawalDiscard', { date: formatDate(endDate) })
        : // Withdrawal milk marked by the server keeps its reason
          milkUse === 'withdrawal'
          ? (milkStore.getRecord(cowId)?.discard_reason ?? null)
          : null,
  }
}

// The date box is empty or half typed: entries would land on the previous date
// while the box shows something else, so the cards are read-only until it's valid
const dateFieldEmpty = ref(false)
// The date changed without the box (a new milking day): the box shows it, so it is valid
watch(selectedDate, () => (dateFieldEmpty.value = false))

function onDateChange(value: string) {
  dateFieldEmpty.value = !value
  if (!value || value === selectedDate.value) return
  chooseDate(value)
}

let withdrawalLoad = 0

/**
 * Refresh the withdrawal list on every session/date change (and after a sync) so stale
 * data doesn't linger. The server's answer is not waited for: the phone's own withdrawals
 * cover the cards until it comes.
 */
async function loadWithdrawals(opts: { force?: boolean } = {}) {
  const load = ++withdrawalLoad
  withdrawalAnswered.value = false
  let queuedAtStart: Awaited<ReturnType<typeof watchQueued>> | undefined
  try {
    queuedAtStart = await watchQueued('treatments')
  } catch (e) {
    console.warn('[milk] could not read the treatment queue', e)
  }
  // A flag goes only on the server's own answer, and only the newest; an older one just adds
  // what it lists. No answer, or a refusal: nothing is lifted.
  const askServer = async () => {
    const data = await fetchMilkWithdrawals()
    if (load !== withdrawalLoad) return addKnownWithdrawals(data)
    await readLocalWithdrawal(queuedAtStart)
    if (load !== withdrawalLoad) return addKnownWithdrawals(data)
    serverWithdrawal.value = data
    withdrawalAnswered.value = true
  }
  if (isOnline.value || opts.force) {
    void askServer().catch((e) => console.warn('[milk] no new withdrawal list', e))
  }
  await readLocalWithdrawal(queuedAtStart)
}

/** `force`: the farmer tapped Retry, so the server is asked even on a weak signal. */
async function loadRecords(opts: { force?: boolean } = {}) {
  await Promise.all([
    loadWithdrawals(opts),
    milkStore.fetchSession(selectedDate.value, selectedSession.value, opts),
    takenOutStore.load(selectedDate.value, selectedSession.value, opts),
  ])
}

// ── Init ──────────────────────────────────────────────────────────────────────

onMounted(async () => {
  // The phone's herd shows at once; the server's copy replaces it when it arrives.
  // The session's records load alongside (not after a slow herd request), so a
  // listed cow never looks unrecorded or off withdrawal while the herd still loads
  await Promise.all([animalsStore.fetchAll(), loadRecords()])
})

watch([selectedDate, selectedSession], () => loadRecords())
watch([selectedDate, selectedSession, calfCowIds], () => loadCalfHistory(), { immediate: true })

// A session that was read-only without the server loads properly once back online
watch(isOnline, (online) => {
  if (online && (milkStore.offlineUnavailable || milkStore.offlineLocal)) loadRecords()
  // Only the withdrawal request failed: ask again, so flags are not left on the unsure list
  else if (online && !withdrawalAnswered.value) void loadWithdrawals()
})

// A sync changed the herd (e.g. an animal deleted or merged elsewhere): reload the
// cow list so no one records milk on an animal that is gone. Entries are untouched.
watch(animalsVersion, () => animalsStore.fetchAll())

// A sync pushed or pulled milk records or treatments: the session shows what the phone holds
// now (never touching a value being typed), and the withdrawals are read again, since a
// treatment pushed meanwhile is no longer "queued" but may be missing from an older answer
watch(milkVersion, () => {
  void milkStore.refreshFromPhone()
  void takenOutStore.refreshFromPhone()
  void loadWithdrawals()
  void loadCalfHistory()
})
</script>

<style scoped>
.retry-btn {
  display: block;
  width: auto;
  margin: 8px auto 0;
  padding: 6px 16px;
}

/* Floats below the header: seen far down the list, and the cards never shift under a finger */
.session-notice {
  position: fixed;
  top: calc(var(--header-height) + 8px);
  left: 0;
  right: 0;
  z-index: 10;
  max-width: 600px;
  margin: 0 auto;
  width: calc(100% - 2rem);
  padding: 10px 14px;
  background: var(--surface);
  border: 1px solid var(--warning);
  border-left-width: 4px;
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-card);
  font-size: 0.9rem;
  font-weight: 500;
}

.session-notice p {
  margin: 0 0 8px;
}

.session-notice-actions {
  display: flex;
  gap: 8px;
}

.session-notice-actions button {
  flex: 1;
  width: auto;
  padding: 8px 10px;
  font-size: 0.85rem;
}

.session-notice-actions .btn-secondary {
  background: var(--surface);
  color: var(--primary);
  border: 1px solid var(--primary);
}

/* Same inset as the error banner on this screen */
.offline-note {
  margin: 0 1rem 12px;
}

.not-in-milk-list {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.not-in-milk-link {
  color: var(--primary);
  font-weight: 500;
}

.fetch-error-banner {
  background: var(--danger-light);
  color: var(--danger);
  padding: 10px 14px;
  margin: 0 1rem;
  border-radius: var(--radius-sm);
  font-size: 0.85rem;
  font-weight: 500;
  border: 1px solid rgba(220, 38, 38, 0.2);
  border-left: 3px solid var(--danger);
}

.controls {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  padding: 1rem;
  padding-top: calc(var(--header-height) + 1rem);
}

.date-row,
.time-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.control-label {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
}

.session-date {
  flex: 1;
  max-width: 180px;
}

.session-date :deep(.date-input-text) {
  margin: 0;
  font-size: 0.9rem;
}

.time-input {
  width: 120px;
  margin: 0;
  font-family: var(--font-mono);
  font-size: 0.9rem;
}

.derived-session-badge {
  display: inline-flex;
  align-items: center;
  padding: 0.35rem 0.7rem;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--primary);
  font-family: var(--font-mono);
  font-size: 0.82rem;
  font-weight: 600;
  white-space: nowrap;
}

.cow-list {
  display: grid;
  grid-template-columns: 1fr;
  gap: 0.6rem;
  padding: 0.75rem 1rem;
  /* Clears the two-line footer (recorded; given and usable litres) */
  padding-bottom: 6.5rem;
}

@media (min-width: 720px) {
  .cow-list {
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 14px;
  }
}

.history-link-row {
  padding: 0.25rem 1rem 0;
  text-align: right;
}

.history-link {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--primary);
  text-decoration: none;
  opacity: 0.85;
  transition: opacity 0.15s;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.history-link:hover {
  opacity: 1;
  text-decoration: underline;
}

.summary-footer {
  position: fixed;
  bottom: var(--nav-height);
  left: 0;
  right: 0;
  background: var(--surface);
  border-top: 1px solid var(--border);
  padding: 0.6rem 1rem;
  font-size: 0.82rem;
  color: var(--text-secondary);
  text-align: center;
  font-family: var(--font-mono);
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
</style>
