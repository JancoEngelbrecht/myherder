<template>
  <div class="page">
    <AppHeader :title="t('milkHistory.title')" show-back back-to="/milk" />

    <div class="page-content">
      <!-- Date range -->
      <div class="date-range-row">
        <div class="date-field">
          <label class="filter-label" for="milk-history-from">{{
            t('milkHistory.dateFrom')
          }}</label>
          <DateInput id="milk-history-from" v-model="dateFrom" @change="resetAndFetch" />
        </div>
        <span class="filter-sep">&ndash;</span>
        <div class="date-field">
          <label class="filter-label" for="milk-history-to">{{ t('milkHistory.dateTo') }}</label>
          <DateInput id="milk-history-to" v-model="dateTo" @change="resetAndFetch" />
        </div>
      </div>

      <!-- Search -->
      <div class="search-bar">
        <SearchInput
          v-model="searchQuery"
          :placeholder="t('milkHistory.searchPlaceholder')"
          @update:model-value="resetAndFetch"
        />
      </div>

      <!-- Advanced filters toggle -->
      <button class="advanced-toggle" @click="showAdvanced = !showAdvanced">
        {{ t('milkHistory.advancedFilters') }}
        <span v-if="advancedFilterCount > 0" class="filter-badge">{{ advancedFilterCount }}</span>
        <span class="toggle-arrow" :class="{ open: showAdvanced }">&#9662;</span>
      </button>

      <div v-if="showAdvanced" class="advanced-filters">
        <!-- Session filter -->
        <div class="filter-group">
          <span class="filter-group-title">{{ t('milkHistory.filterSession') }}</span>
          <div class="filter-chips filter-chips-wrap">
            <button
              class="chip"
              :class="{ active: sessionFilter === '' }"
              :aria-pressed="sessionFilter === ''"
              @click="setSessionFilter('')"
            >
              {{ t('milkHistory.filterAllSessions') }}
            </button>
            <button
              v-for="s in sessions"
              :key="s"
              class="chip"
              :class="{ active: sessionFilter === s }"
              :aria-pressed="sessionFilter === s"
              @click="setSessionFilter(s)"
            >
              {{ t(`milkHistory.${s}`) }}
            </button>
          </div>
        </div>

        <div class="filter-divider" />

        <!-- Cow filter -->
        <div class="filter-group">
          <span class="filter-group-title">{{ t('milkHistory.filterCow') }}</span>
          <AnimalSearchDropdown
            v-model="animalFilter"
            :placeholder="t('milkHistory.searchPlaceholder')"
            sex-filter="female"
            include-dead
          />
        </div>

        <div class="filter-divider" />

        <!-- Discarded only -->
        <div class="filter-group">
          <div class="filter-chips filter-chips-wrap">
            <button
              class="chip chip-accent"
              :class="{ active: discardedOnly }"
              :aria-pressed="discardedOnly"
              @click="toggleDiscarded"
            >
              {{ t('milkHistory.filterDiscarded') }}
            </button>
          </div>
        </div>

        <div class="filter-divider" />

        <!-- Recorded by -->
        <div class="filter-group">
          <span class="filter-group-title">{{ t('milkHistory.filterRecordedBy') }}</span>
          <select
            v-model="recorderFilter"
            class="form-select filter-select"
            @change="resetAndFetch"
          >
            <option value="">{{ t('milkHistory.filterAllRecorders') }}</option>
            <option v-for="rec in recorders" :key="rec.id" :value="rec.id">
              {{ rec.full_name }}
            </option>
          </select>
        </div>
      </div>

      <!-- Summary bar -->
      <div v-if="!loading && total > 0" class="summary-bar">
        {{ t('milkHistory.summaryCount', { count: records.length }) }} &bull;
        {{ t('milkHistory.summaryLitres', { litres: pageLitres }) }}
      </div>

      <!-- Offline: the phone only keeps recent milk history -->
      <p v-if="partialOffline && !loading" class="offline-note">
        {{ t('milkHistory.offlinePartial', { from: formatDate(keptFromDate) }) }}
      </p>

      <p v-if="notOnPhone && !loading" class="offline-note" role="status">
        {{ t('common.notOnPhoneYet') }}
      </p>

      <!-- Milk taken out: for the chosen dates, session and recorder; never with a cow filter -->
      <MilkTakenOutHistory
        v-if="showTakenOut && takenOut.length"
        :rows="takenOut"
        @delete="askDeleteTakenOut"
      />

      <!-- Loading -->
      <div v-if="loading" class="empty-state">
        <span class="spinner" />
        <p>{{ t('common.loading') }}</p>
      </div>

      <!-- Empty -->
      <div v-else-if="records.length === 0 && !notOnPhone" class="empty-state">
        <p>{{ t('milkHistory.noRecords') }}</p>
      </div>

      <!-- Record list -->
      <div v-else class="record-list">
        <MilkRecordCard
          v-for="rec in records"
          :key="rec.id"
          :record="rec"
          :can-delete="canDelete(rec)"
          @delete="askDelete"
        />
      </div>

      <!-- Pagination -->
      <div>
        <PaginationBar
          :total="total"
          :page="page"
          :limit="limit"
          @update:page="onPageChange"
          @update:limit="onLimitChange"
        />
      </div>
    </div>

    <ConfirmDialog
      :show="!!deleting"
      :message="deleteMessage"
      :confirm-label="t('common.delete')"
      :cancel-label="t('common.cancel')"
      :loading="deleteLoading"
      @confirm="executeDelete"
      @cancel="deleting = null"
    />

    <ConfirmDialog
      :show="!!deletingTakenOut"
      :message="takenOutDeleteMessage"
      :confirm-label="t('common.delete')"
      :cancel-label="t('common.cancel')"
      :loading="deleteLoading"
      @confirm="executeDeleteTakenOut"
      @cancel="deletingTakenOut = null"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import AppHeader from '../components/organisms/AppHeader.vue'
import MilkRecordCard from '../components/molecules/MilkRecordCard.vue'
import SearchInput from '../components/atoms/SearchInput.vue'
import PaginationBar from '../components/atoms/PaginationBar.vue'
import AnimalSearchDropdown from '../components/molecules/AnimalSearchDropdown.vue'
import DateInput from '../components/molecules/DateInput.vue'
import ConfirmDialog from '../components/molecules/ConfirmDialog.vue'
import MilkTakenOutHistory from '../components/organisms/MilkTakenOutHistory.vue'
import { useAuthStore } from '../stores/auth'
import { useMilkRecordsStore } from '../stores/milkRecords'
import { useMilkTakenOutStore } from '../stores/milkTakenOut'
import api from '../services/api'
import { READ_TIMEOUT_MS, readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { createChangeLog } from '../utils/changeLog'
import { mayRead, phoneFinishedPull } from '../utils/phoneRead'
import {
  type MilkHistoryPage,
  type MilkHistoryQuery,
  knownRecorders,
  loadMilkHistoryContext,
  mergeServerMilkPage,
  readMilkHistoryPage,
  rememberRecorders,
} from '../utils/milkHistoryFilter'
import { extractApiError, resolveError } from '../utils/apiError'
import { useToast } from '../composables/useToast'
import { useRoute } from 'vue-router'
import { connection, offlineWindowFrom } from '../services/syncManager'
import { formatDate } from '../utils/format'
import { DERIVED_SESSIONS } from '../utils/milkSession'

const { t } = useI18n()
const toast = useToast()
const authStore = useAuthStore()
const milkStore = useMilkRecordsStore()
const takenOutStore = useMilkTakenOutStore()
const route = useRoute()

const sessions = DERIVED_SESSIONS

// Default: 3 months ago (1st of that month) → today
function defaultFrom() {
  const d = new Date()
  d.setDate(1)
  d.setMonth(d.getMonth() - 3)
  return d.toISOString().slice(0, 10)
}
function today() {
  return new Date().toISOString().slice(0, 10)
}

const dateFrom = ref(defaultFrom())
const dateTo = ref(today())
const searchQuery = ref('')
const sessionFilter = ref('')
// ?animal_id= opens one animal's milk (a treatment edit's "milk discarded" link)
const animalFilter = ref<string | null>((route.query.animal_id as string) || null)
const discardedOnly = ref(false)
const recorderFilter = ref('')
const showAdvanced = ref(false)

const records = ref([])
const total = ref(0)
const page = ref(1)
const limit = ref(20)
const loading = ref(false)
// Offline and the range starts before the history kept on this phone
const partialOffline = ref(false)
const keptFromDate = ref<string | null>(null)
const recorders = ref<Array<{ id: string; full_name: string }>>([])
// The phone never finished downloading and the server did not answer
const notOnPhone = ref(false)

const pageLitres = computed(() => {
  const sum = records.value.reduce((acc, r) => acc + Number(r.litres), 0)
  return Math.round(sum * 100) / 100
})

// Milk taken out belongs to no cow and is not discarded milk: those filters hide the card
const showTakenOut = computed(
  () =>
    !animalFilter.value &&
    !discardedOnly.value &&
    !searchQuery.value.trim() &&
    mayRead('can_record_milk')
)
// The route has no recorder filter: applied here
const takenOut = computed(() =>
  recorderFilter.value
    ? takenOutStore.rangeRows.filter((r) => r.recorded_by === recorderFilter.value)
    : takenOutStore.rangeRows
)

const advancedFilterCount = computed(() => {
  let n = 0
  if (sessionFilter.value) n++
  if (animalFilter.value) n++
  if (discardedOnly.value) n++
  if (recorderFilter.value) n++
  return n
})

// The dropdown asks the server only while online, and with a limit: offline it lists the
// recorders the phone can name (from the rows and the people it has seen)
async function fetchRecorders() {
  if (!mayRead('can_record_milk')) return
  const sameDb = sameFarmDb()
  try {
    recorders.value = knownRecorders(await loadMilkHistoryContext())
  } catch (e) {
    console.warn('[milkHistory] recorders not read', e)
  }
  if (connection.value !== 'online') return
  try {
    const { data } = await api.get('/milk-records/recorders', { timeout: READ_TIMEOUT_MS })
    if (!sameDb()) return
    recorders.value = data
    await rememberRecorders(data.map((r) => ({ recorded_by: r.id, recorded_by_name: r.full_name })))
  } catch {
    // no answer: the phone's list stays
  }
}

// What this phone deleted while a page was out: a late answer must not bring it back
const changes = createChangeLog()
// Only the newest read counts (filters and pages change quickly)
let fetchSeq = 0

function currentQuery(): MilkHistoryQuery {
  return {
    // An empty date box means no bound (the API rejects from=)
    from: dateFrom.value || undefined,
    to: dateTo.value || undefined,
    session: sessionFilter.value || undefined,
    animalId: animalFilter.value || undefined,
    recordedBy: recorderFilter.value || undefined,
    search: searchQuery.value || undefined,
    discarded: discardedOnly.value ? true : undefined,
    page: page.value,
    limit: limit.value,
  }
}

function show(read: MilkHistoryPage) {
  // A row of an animal the phone does not have (yet) says so instead of a blank title
  records.value = read.rows.map((r) =>
    r.animal_unknown ? { ...r, tag_number: t('milkHistory.unknownAnimal') } : r
  )
  total.value = read.total
  loading.value = false
}

async function fetchRecords() {
  const seq = ++fetchSeq
  const isLatest = () => seq === fetchSeq
  const sameDb = sameFarmDb()
  loading.value = true
  partialOffline.value = false
  notOnPhone.value = false
  try {
    if (!mayRead('can_record_milk')) {
      // Not this worker's data (a shared phone may hold another's): no request, no rows
      records.value = []
      total.value = 0
      return
    }
    const mark = changes.mark()
    const query = currentQuery()
    const whole = await phoneFinishedPull()
    const keptFrom = await offlineWindowFrom('milkRecords')
    const partial = !!keptFrom && (query.from ?? '') < keptFrom
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null

    const outcome = await readLocalFirst<MilkHistoryPage>({
      isLatest,
      tryServerWithoutLocal: true,
      local: async () => {
        const read = await readMilkHistoryPage(query, await loadMilkHistoryContext())
        // Nothing here is only said when the phone finished downloading and keeps this range
        return !read.rows.length && (!whole || partial) ? null : read
      },
      remote: async (config) => {
        queuedNow = await watchQueued('milkRecords')
        const { data } = await api.get('/milk-records', {
          params: serverParams(query),
          ...config,
        })
        return { rows: data.data, total: data.total }
      },
      apply: async (read, { fromCache }) => {
        if (fromCache) return show(read)
        const [queued, ctx] = await Promise.all([queuedNow!(), loadMilkHistoryContext()])
        if (!isLatest() || !sameDb()) return
        show(
          await mergeServerMilkPage({
            server: read,
            query,
            ctx,
            queued,
            removed: mark.removed(),
          })
        )
        rememberRecorders(read.rows).catch((e) => console.warn('[milkHistory] names', e))
      },
    })
    if (outcome.stale || !isLatest()) return
    // The note is for a range the phone cannot fully hold; never while the server may still answer
    partialOffline.value = partial && outcome.source !== 'server'
    keptFromDate.value = keptFrom
    if (outcome.error && !outcome.noAnswer) {
      toast.show(resolveError(extractApiError(outcome.error), t), 'error')
    }
    if (outcome.source === 'none') {
      records.value = []
      total.value = 0
      notOnPhone.value = !partial && !(outcome.error && !outcome.noAnswer)
    }
  } catch (err) {
    if (isLatest()) toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    if (isLatest()) loading.value = false
  }
}

function serverParams(q: MilkHistoryQuery) {
  const params: Record<string, unknown> = {
    page: q.page,
    limit: q.limit,
    from: q.from,
    to: q.to,
    sort: 'recording_date',
    order: 'desc',
  }
  if (q.search) params.search = q.search
  if (q.session) params.session = q.session
  if (q.animalId) params.animal_id = q.animalId
  if (q.discarded) params.discarded = true
  if (q.recordedBy) params.recorded_by = q.recordedBy
  return params
}

// ── Delete ────────────────────────────────────────────────────────────────────

const deleting = ref<any>(null)
const deleteLoading = ref(false)

/** The recorder may delete their own records; an admin may delete any. */
function canDelete(rec: any): boolean {
  if (authStore.isAdmin) return true
  return !!authStore.hasPermission('can_record_milk') && rec.recorded_by === authStore.user?.id
}

const deleteMessage = computed(() => {
  const rec = deleting.value
  if (!rec) return ''
  return t('milkHistory.confirmDelete', {
    litres: Number(rec.litres).toFixed(1),
    tag: rec.tag_number || '',
    session: t(`milkHistory.${rec.session}`),
    date: formatDate(rec.recording_date),
  })
})

const deletingTakenOut = ref<any>(null)
const takenOutDeleteMessage = computed(() => {
  const row = deletingTakenOut.value
  if (!row) return ''
  return t('milkTakenOut.deleteConfirm', {
    litres: Number(row.litres),
    reason: t(`milkTakenOut.reasons.${row.reason}`),
  })
})

function askDeleteTakenOut(row: any) {
  deletingTakenOut.value = row
}

function askDelete(rec: any) {
  deleting.value = rec
}

async function executeDelete() {
  const rec = deleting.value
  if (!rec) return
  deleteLoading.value = true
  // Answers already on their way must not bring the record back, whenever they arrive
  changes.remove(rec.id)
  try {
    await milkStore.deleteById(rec)
    toast.show(t('milkHistory.deleted'), 'success')
    // Read the page again: it fills up to a full page and the total drops (a page that
    // became empty gives way to the last one)
    if (page.value > 1 && records.value.length <= 1) page.value--
    await fetchRecords()
  } catch (err) {
    toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    deleting.value = null
    deleteLoading.value = false
  }
}

async function fetchTakenOut() {
  if (!showTakenOut.value) return
  try {
    await takenOutStore.loadRange(dateFrom.value, dateTo.value, { session: sessionFilter.value })
  } catch (err) {
    console.warn('[milkHistory] milk taken out not read', err)
  }
}

async function executeDeleteTakenOut() {
  const row = deletingTakenOut.value
  if (!row) return
  deleteLoading.value = true
  try {
    await takenOutStore.remove(row.id)
  } catch (err) {
    toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    deletingTakenOut.value = null
    deleteLoading.value = false
  }
}

function resetAndFetch() {
  page.value = 1
  fetchRecords()
  fetchTakenOut()
}

function setSessionFilter(value) {
  sessionFilter.value = value
  resetAndFetch()
}

function toggleDiscarded() {
  discardedOnly.value = !discardedOnly.value
  resetAndFetch()
}

function onPageChange(p) {
  page.value = p
  fetchRecords()
}

function onLimitChange(l) {
  limit.value = l
  resetAndFetch()
}

// Re-fetch when cow filter changes (emitted from CowSearchDropdown)
watch(animalFilter, resetAndFetch)

onMounted(() => {
  fetchRecords()
  fetchTakenOut()
  fetchRecorders()
})
</script>

<style scoped>
.page-content {
  padding-top: calc(var(--header-height) + 0.5rem);
  padding-bottom: calc(var(--nav-height) + 2rem);
}

.date-range-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  margin-bottom: 12px;
}

.date-field {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.date-field :deep(.date-input-text) {
  font-size: 0.8125rem;
  padding-top: 8px;
  padding-bottom: 8px;
  padding-left: 10px;
}

.filter-label {
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.filter-sep {
  color: var(--text-secondary);
  font-size: 0.8rem;
  flex-shrink: 0;
  padding-bottom: 10px;
}

.search-bar {
  margin-bottom: 12px;
}

.advanced-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: 0.8125rem;
  font-weight: 600;
  cursor: pointer;
  padding: 0 0 12px;
}

.toggle-arrow {
  font-size: 0.7rem;
  transition: transform 0.2s;
}

.toggle-arrow.open {
  transform: rotate(180deg);
}

.filter-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--primary);
  color: #fff;
  border-radius: 100px;
  font-size: 0.625rem;
  font-weight: 700;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
}

.advanced-filters {
  background: var(--bg);
  border: 1.5px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 14px;
  margin-bottom: 16px;
  display: flex;
  flex-direction: column;
  gap: 0;
}

.filter-group {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 4px 0 12px;
}

.filter-group:last-child {
  padding-bottom: 4px;
}

.filter-group-title {
  font-size: 0.6875rem;
  font-weight: 700;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--text-secondary);
  opacity: 0.55;
}

.filter-divider {
  height: 1px;
  background: var(--border);
  margin: 0 0 12px;
}

.filter-select {
  max-width: 220px;
  font-size: 0.8125rem;
}

.chip-accent.active {
  background: var(--warning);
  border-color: var(--warning);
  color: #fff;
}

.summary-bar {
  padding: 0.5rem 1rem;
  font-size: 0.85rem;
  font-family: var(--font-mono);
  color: var(--text-secondary);
  background: var(--bg);
  border-bottom: 1px solid var(--border);
}

.record-list {
  display: grid;
  grid-template-columns: 1fr;
  gap: 0.6rem;
  padding: 0.75rem 1rem;
}

@media (min-width: 720px) {
  .record-list {
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: 14px;
  }
}
</style>
