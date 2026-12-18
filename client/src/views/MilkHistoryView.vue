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

      <!-- Loading -->
      <div v-if="loading" class="empty-state">
        <span class="spinner" />
        <p>{{ t('common.loading') }}</p>
      </div>

      <!-- Empty -->
      <div v-else-if="records.length === 0" class="empty-state">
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
import { useAuthStore } from '../stores/auth'
import { useMilkRecordsStore } from '../stores/milkRecords'
import api from '../services/api'
import db from '../db/indexedDB'
import { extractApiError, resolveError } from '../utils/apiError'
import { useToast } from '../composables/useToast'
import { offlineWindowFrom } from '../services/syncManager'
import { formatDate } from '../utils/format'
import { DERIVED_SESSIONS } from '../utils/milkSession'

const { t } = useI18n()
const toast = useToast()
const authStore = useAuthStore()
const milkStore = useMilkRecordsStore()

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
const animalFilter = ref(null)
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
const recorders = ref([])

const pageLitres = computed(() => {
  const sum = records.value.reduce((acc, r) => acc + Number(r.litres), 0)
  return Math.round(sum * 100) / 100
})

const advancedFilterCount = computed(() => {
  let n = 0
  if (sessionFilter.value) n++
  if (animalFilter.value) n++
  if (discardedOnly.value) n++
  if (recorderFilter.value) n++
  return n
})

async function fetchRecorders() {
  try {
    const { data } = await api.get('/milk-records/recorders')
    recorders.value = data
  } catch {
    // silently fail — dropdown just stays empty
  }
}

async function fetchRecords() {
  loading.value = true
  partialOffline.value = false
  try {
    const params: Record<string, unknown> = {
      page: page.value,
      limit: limit.value,
      // An empty date box means no bound (the API rejects from=)
      from: dateFrom.value || undefined,
      to: dateTo.value || undefined,
      sort: 'recording_date',
      order: 'desc',
    }
    if (searchQuery.value) params.search = searchQuery.value
    if (sessionFilter.value) params.session = sessionFilter.value
    if (animalFilter.value) params.animal_id = animalFilter.value
    if (discardedOnly.value) params.discarded = true
    if (recorderFilter.value) params.recorded_by = recorderFilter.value

    const { data } = await api.get('/milk-records', { params })
    let serverRecords = data.data
    const serverTotal = data.total

    // Merge unsynced local records on first page only
    if (page.value === 1) {
      const unsyncedLocal = await getUnsyncedLocal()
      if (unsyncedLocal.length > 0) {
        const serverIds = new Set(serverRecords.map((r) => r.id))
        const missing = unsyncedLocal.filter((r) => !serverIds.has(r.id))
        if (missing.length > 0) {
          serverRecords = [...missing, ...serverRecords]
          serverRecords.sort((a, b) =>
            (b.recording_date || '').localeCompare(a.recording_date || '')
          )
        }
        records.value = serverRecords
        total.value = serverTotal + missing.length
      } else {
        records.value = serverRecords
        total.value = serverTotal
      }
    } else {
      records.value = serverRecords
      total.value = serverTotal
    }
  } catch (err) {
    // Offline fallback: query IndexedDB only
    try {
      records.value = await getLocalRecords()
      total.value = records.value.length
      const keptFrom = await offlineWindowFrom('milkRecords')
      partialOffline.value = !!keptFrom && dateFrom.value < keptFrom
      keptFromDate.value = keptFrom
    } catch {
      toast.show(resolveError(extractApiError(err), t), 'error')
    }
  } finally {
    loading.value = false
  }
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

function askDelete(rec: any) {
  deleting.value = rec
}

async function executeDelete() {
  const rec = deleting.value
  if (!rec) return
  deleteLoading.value = true
  try {
    await milkStore.deleteById(rec)
    records.value = records.value.filter((r) => r.id !== rec.id)
    total.value = Math.max(0, total.value - 1)
    toast.show(t('milkHistory.deleted'), 'success')
  } catch (err) {
    toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    deleting.value = null
    deleteLoading.value = false
  }
}

/** Get unsynced records from IndexedDB matching current filters */
async function getUnsyncedLocal() {
  try {
    // Unsynced = still in the sync queue (cached server rows never carry synced_at)
    // Only creates: a queued edit of a record the server has would show twice
    const queued = await db.syncQueue.where('entityType').equals('milkRecords').toArray()
    const creates = queued.filter((e) => e.action === 'create')
    // A record saved offline has no recorded_by yet: it is the worker who queued it
    const queuedBy = new Map(creates.map((e) => [e.id, e.userId ?? null]))
    const queuedName = new Map(creates.map((e) => [e.id, e.userName ?? null]))
    if (!queuedBy.size) return []
    let local = (await db.milkRecords.bulkGet([...queuedBy.keys()])).map((r) =>
      r && !r.recorded_by ? { ...r, recorded_by: queuedBy.get(r.id) } : r
    )
    local = local.filter((r) => {
      if (!r) return false
      const d = (r.recording_date || '').slice(0, 10)
      return inDateRange(d)
    })
    if (sessionFilter.value) local = local.filter((r) => r.session === sessionFilter.value)
    if (animalFilter.value) local = local.filter((r) => r.animal_id === animalFilter.value)
    if (discardedOnly.value) local = local.filter((r) => r.milk_discarded)
    if (recorderFilter.value) local = local.filter((r) => r.recorded_by === recorderFilter.value)
    return await withDisplayFields(local, queuedName)
  } catch {
    return []
  }
}

/**
 * Rows kept on this phone (saved offline, pushed or pulled) lack the names the server
 * joins in (tag, cow name, recorder). Fill them from local data, for display only:
 * never written back. One read of the herd; a lookup failure leaves the rows as they are.
 */
async function withDisplayFields(rows: any[], queuedName = new Map<string, string | null>()) {
  const animalIds = [...new Set(rows.filter((r) => !r.tag_number).map((r) => r.animal_id))]
  let animalOf = new Map<string, any>()
  try {
    const animals = animalIds.length ? await db.animals.bulkGet(animalIds) : []
    animalOf = new Map(animalIds.map((id, i) => [id, animals[i]]))
  } catch {
    return rows
  }
  const me = authStore.user
  return rows.map((r) => {
    const row = { ...r }
    if (!row.tag_number) {
      const animal = animalOf.get(r.animal_id)
      // Gone from the phone (deleted or merged elsewhere): say so instead of a blank title
      row.tag_number = animal?.tag_number || t('milkHistory.unknownAnimal')
      if (!row.animal_name && animal?.name) row.animal_name = animal.name
    }
    if (!row.recorded_by_name) {
      if (me && row.recorded_by === me.id) row.recorded_by_name = me.full_name
      else if (queuedName.get(r.id)) row.recorded_by_name = queuedName.get(r.id)
    }
    return row
  })
}

/** Empty from/to boxes leave that side open */
function inDateRange(d: string) {
  return (!dateFrom.value || d >= dateFrom.value) && (!dateTo.value || d <= dateTo.value)
}

/** Get all local records matching current filters (full offline fallback) */
async function getLocalRecords() {
  let local = await withDisplayFields(await db.milkRecords.toArray())
  local = local.filter((r) => {
    const d = (r.recording_date || '').slice(0, 10)
    return inDateRange(d)
  })
  if (sessionFilter.value) local = local.filter((r) => r.session === sessionFilter.value)
  if (animalFilter.value) local = local.filter((r) => r.animal_id === animalFilter.value)
  if (discardedOnly.value) local = local.filter((r) => r.milk_discarded)
  if (recorderFilter.value) local = local.filter((r) => r.recorded_by === recorderFilter.value)
  if (searchQuery.value) {
    const q = searchQuery.value.toLowerCase()
    local = local.filter(
      (r) =>
        (r.tag_number || '').toLowerCase().includes(q) ||
        (r.animal_name || '').toLowerCase().includes(q) ||
        (r.recorded_by_name || '').toLowerCase().includes(q) ||
        (r.sample_number || '').toLowerCase().includes(q)
    )
  }
  local.sort((a, b) => (b.recording_date || '').localeCompare(a.recording_date || ''))
  return local
}

function resetAndFetch() {
  page.value = 1
  fetchRecords()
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
