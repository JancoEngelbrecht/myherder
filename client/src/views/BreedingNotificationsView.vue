<template>
  <div class="page">
    <AppHeader :title="t('breeding.notificationsTitle')" show-back back-to="/breed" />

    <div class="page-content">
      <!-- Filter chips -->
      <div class="filter-chips">
        <button
          v-for="f in filters"
          :key="f.value"
          class="chip"
          :class="{ active: activeFilter === f.value }"
          @click="activeFilter = f.value"
        >
          {{ f.label }}
          <span v-if="f.count > 0" class="chip-count">{{ f.count }}</span>
        </button>
      </div>

      <!-- Time filter chips -->
      <div class="filter-chips">
        <button
          v-for="tf in timeFilters"
          :key="tf.value"
          class="chip chip-time"
          :class="{ active: activeTimeFilter === tf.value }"
          @click="activeTimeFilter = tf.value"
        >
          {{ tf.label }}
          <span v-if="tf.count > 0" class="chip-count">{{ tf.count }}</span>
        </button>
      </div>

      <!-- Loading -->
      <div v-if="breedingStore.loading || breedingStore.upcomingLoading" class="empty-state">
        <span class="spinner" />
        <p>{{ t('common.loading') }}</p>
      </div>

      <!-- "All" grouped view -->
      <template v-else-if="activeFilter === 'all'">
        <!-- Needs Attention -->
        <section v-if="timeFilteredAttention.length" class="section attention-section">
          <div class="attention-header">
            <h3 class="group-label attention-label">{{ t('breeding.needsAttention') }}</h3>
            <button class="btn-secondary btn-sm-dismiss" @click="openDismissAll">
              {{ t('breeding.dismissAll') }}
            </button>
          </div>
          <BreedingAlertRow
            v-for="item in timeFilteredAttention"
            :key="`${item.id}-${item.alert_type}`"
            class="attention-row"
            :tag="item.tag_number"
            :name="item.animal_name"
            :muted="item.muted"
            :label="overdueLabel(item)"
            badge-class="overdue"
            dismissible
            @open="goToRepro(item.animal_id)"
            @dismiss="openDismiss(item, item.alert_type)"
          />
        </section>

        <!-- Upcoming heats -->
        <section v-if="timeFilteredHeats.length" class="section">
          <div class="alert-group">
            <h3 class="group-label">
              <AppIcon name="flame" :size="13" /> {{ t('breeding.upcoming.heats') }}
            </h3>
            <BreedingAlertRow
              v-for="ev in visibleHeats"
              :key="ev.id"
              :tag="ev.tag_number"
              :name="ev.animal_name"
              :muted="ev.muted"
              :label="heatLabel(ev)"
              badge-class="heat"
              dismissible
              @open="goToRepro(ev.animal_id)"
              @dismiss="openDismiss(ev, 'heat')"
            />
            <button
              v-if="timeFilteredHeats.length > ALERT_PREVIEW"
              class="show-more-btn"
              @click="showAll.heats = !showAll.heats"
            >
              {{
                showAll.heats
                  ? t('breeding.showLess')
                  : t('breeding.showAll', { count: timeFilteredHeats.length })
              }}
            </button>
          </div>
        </section>

        <!-- Upcoming calvings -->
        <section v-if="timeFilteredCalvings.length" class="section">
          <div class="alert-group">
            <h3 class="group-label">
              <AppIcon name="baby" :size="13" /> {{ t('breeding.upcoming.calvings') }}
            </h3>
            <BreedingAlertRow
              v-for="ev in visibleCalvings"
              :key="ev.id"
              :tag="ev.tag_number"
              :name="ev.animal_name"
              :muted="ev.muted"
              :label="alertLabel(ev.expected_calving)"
              badge-class="calving"
              dismissible
              @open="goToRepro(ev.animal_id)"
              @dismiss="openDismiss(ev, 'calving')"
            />
            <button
              v-if="timeFilteredCalvings.length > ALERT_PREVIEW"
              class="show-more-btn"
              @click="showAll.calvings = !showAll.calvings"
            >
              {{
                showAll.calvings
                  ? t('breeding.showLess')
                  : t('breeding.showAll', { count: timeFilteredCalvings.length })
              }}
            </button>
          </div>
        </section>

        <!-- Upcoming preg checks -->
        <section v-if="timeFilteredPregChecks.length" class="section">
          <div class="alert-group">
            <h3 class="group-label">
              <AppIcon name="stethoscope" :size="13" /> {{ t('breeding.upcoming.pregChecks') }}
            </h3>
            <BreedingAlertRow
              v-for="ev in visiblePregChecks"
              :key="ev.id"
              :tag="ev.tag_number"
              :name="ev.animal_name"
              :muted="ev.muted"
              :label="alertLabel(ev.expected_preg_check)"
              badge-class="check"
              dismissible
              @open="goToRepro(ev.animal_id)"
              @dismiss="openDismiss(ev, 'preg_check')"
            />
            <button
              v-if="timeFilteredPregChecks.length > ALERT_PREVIEW"
              class="show-more-btn"
              @click="showAll.pregChecks = !showAll.pregChecks"
            >
              {{
                showAll.pregChecks
                  ? t('breeding.showLess')
                  : t('breeding.showAll', { count: timeFilteredPregChecks.length })
              }}
            </button>
          </div>
        </section>

        <!-- Upcoming dry-offs: Accept / Not yet (hides only the dry-off) -->
        <section v-if="timeFilteredDryOffs.length" class="section">
          <div class="alert-group">
            <h3 class="group-label">
              <AppIcon name="leaf" :size="13" /> {{ t('breeding.upcoming.dryOffs') }}
            </h3>
            <div v-for="ev in visibleDryOffs" :key="ev.id" class="card dryoff-card">
              <BreedingAlertRow
                plain
                :tag="ev.tag_number"
                :name="ev.animal_name"
                :muted="ev.muted"
                :label="alertLabel(ev.expected_dry_off)"
                badge-class="dryoff"
                @open="goToRepro(ev.animal_id)"
              />
              <div class="dryoff-actions">
                <button class="btn-primary btn-sm-action" @click="acceptDryOff(ev)">
                  {{ t('breeding.dryOff.accept') }}
                </button>
                <button class="btn-secondary btn-sm-action" @click="openDismiss(ev, 'dry_off')">
                  {{ t('breeding.dryOff.reject') }}
                </button>
              </div>
            </div>
            <button
              v-if="timeFilteredDryOffs.length > ALERT_PREVIEW"
              class="show-more-btn"
              @click="showAll.dryOffs = !showAll.dryOffs"
            >
              {{
                showAll.dryOffs
                  ? t('breeding.showLess')
                  : t('breeding.showAll', { count: timeFilteredDryOffs.length })
              }}
            </button>
          </div>
        </section>

        <!-- Heifers ready to breed (no event behind them: no Dismiss) -->
        <section v-if="timeFilteredHeifers.length" class="section">
          <div class="alert-group">
            <h3 class="group-label">
              <AppIcon name="sprout" :size="13" /> {{ t('breeding.upcoming.heifersReady') }}
            </h3>
            <BreedingAlertRow
              v-for="ev in visibleHeifers"
              :key="ev.id"
              :tag="ev.tag_number"
              :name="ev.animal_name"
              :muted="ev.muted"
              :label="heiferLabel(ev.ready_date)"
              badge-class="heifer"
              @open="goToRepro(ev.animal_id)"
            />
            <button
              v-if="timeFilteredHeifers.length > ALERT_PREVIEW"
              class="show-more-btn"
              @click="showAll.heifersReady = !showAll.heifersReady"
            >
              {{
                showAll.heifersReady
                  ? t('breeding.showLess')
                  : t('breeding.showAll', { count: timeFilteredHeifers.length })
              }}
            </button>
          </div>
        </section>

        <!-- Empty -->
        <div v-if="filteredTotalCount === 0" class="empty-state">
          <p>
            {{
              breedingStore.upcomingNotOnPhone
                ? t('common.notOnPhoneYet')
                : t('breeding.noNotifications')
            }}
          </p>
        </div>
      </template>

      <!-- Category filter — flat list -->
      <template v-else>
        <section v-if="filteredItems.length" class="section">
          <template v-for="item in filteredItems" :key="`${item.id}-${item._isOverdue}`">
            <!-- Dry-off card layout -->
            <div v-if="item._isDryOff" class="card dryoff-card">
              <BreedingAlertRow
                plain
                :tag="item.tag_number"
                :name="item.animal_name"
                :muted="item.muted"
                :label="item._label"
                :badge-class="item._badgeClass"
                @open="goToRepro(item.animal_id)"
              />
              <div class="dryoff-actions">
                <button class="btn-primary btn-sm-action" @click="acceptDryOff(item)">
                  {{ t('breeding.dryOff.accept') }}
                </button>
                <button class="btn-secondary btn-sm-action" @click="openDismiss(item, 'dry_off')">
                  {{ t('breeding.dryOff.reject') }}
                </button>
              </div>
            </div>

            <!-- Standard alert row -->
            <BreedingAlertRow
              v-else
              :tag="item.tag_number"
              :name="item.animal_name"
              :muted="item.muted"
              :label="item._label"
              :badge-class="item._badgeClass"
              :dismissible="item._alertType !== 'heifer_ready'"
              @open="goToRepro(item.animal_id)"
              @dismiss="openDismiss(item, item._alertType)"
            />
          </template>
        </section>

        <div v-else class="empty-state">
          <p>
            {{
              breedingStore.upcomingNotOnPhone
                ? t('common.notOnPhoneYet')
                : t('breeding.noNotifications')
            }}
          </p>
        </div>
      </template>
    </div>

    <!-- Dismiss single dialog -->
    <ConfirmDialog
      :show="!!dismissTarget"
      :message="dismissMessage"
      :confirm-label="t('breeding.dismiss')"
      :cancel-label="t('common.cancel')"
      :loading="dismissing"
      @confirm="doDismiss"
      @cancel="dismissTarget = null"
    />

    <!-- Dismiss all dialog -->
    <ConfirmDialog
      :show="showDismissAll"
      :message="t('breeding.dismissAllConfirm', { count: dismissAllItems.length })"
      :confirm-label="t('breeding.dismissAll')"
      :cancel-label="t('common.cancel')"
      :loading="dismissingAll"
      @confirm="doDismissAll"
      @cancel="showDismissAll = false"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, reactive, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import AppHeader from '../components/organisms/AppHeader.vue'
import AppIcon from '../components/atoms/AppIcon.vue'
import ConfirmDialog from '../components/molecules/ConfirmDialog.vue'
import BreedingAlertRow from '../components/molecules/BreedingAlertRow.vue'
import { useBreedingEventsStore } from '../stores/breedingEvents'
import { useToast } from '../composables/useToast'
import { extractApiError, resolveError } from '../utils/apiError'
import { isOfflineError } from '../services/syncManager'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const breedingStore = useBreedingEventsStore()
const toast = useToast()

// ── Filter state ─────────────────────────────────────────────────────────────
// A push alert opens /breed/notifications?type=<alert type>: start on that list
const FILTER_FOR_TYPE = {
  heat: 'heats',
  calving: 'calvings',
  preg_check: 'pregChecks',
  dry_off: 'dryOffs',
  heifer_ready: 'heifersReady',
}
const activeFilter = ref(FILTER_FOR_TYPE[String(route.query.type)] ?? 'all')
const activeTimeFilter = ref('anytime')

const ALERT_PREVIEW = 5
const showAll = reactive({
  heats: false,
  calvings: false,
  pregChecks: false,
  dryOffs: false,
  heifersReady: false,
})

// ── Time filter helper ───────────────────────────────────────────────────────
const attentionDateField = {
  heat: 'expected_next_heat',
  preg_check: 'expected_preg_check',
  calving: 'expected_calving',
  dry_off: 'expected_dry_off',
}

function matchesTimeRange(dateStr, range) {
  if (range === 'anytime') return true
  if (!dateStr) return false
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const d = new Date(dateStr)
  d.setHours(0, 0, 0, 0)
  const diff = Math.round((d.getTime() - today.getTime()) / 86400000)
  switch (range) {
    case 'today':
      return diff <= 0
    case 'tomorrow':
      return diff === 1
    case 'week':
      return diff >= 0 && diff <= 7
    case 'nextWeek':
      return diff >= 0 && diff <= 14
    default:
      return true
  }
}

function isInTimeRange(dateStr) {
  return matchesTimeRange(dateStr, activeTimeFilter.value)
}

// ── Time-filtered lists ─────────────────────────────────────────────────────
const timeFilteredAttention = computed(() =>
  breedingStore.upcoming.needsAttention.filter((i) =>
    isInTimeRange(i[attentionDateField[i.alert_type]])
  )
)
// A heat on its second day (heat_day 2, dated yesterday) is still due today
const heatDate = (i) => (i.heat_day === 2 ? new Date().toISOString() : i.expected_next_heat)

const timeFilteredHeats = computed(() =>
  breedingStore.upcoming.heats.filter((i) => isInTimeRange(heatDate(i)))
)
const timeFilteredCalvings = computed(() =>
  breedingStore.upcoming.calvings.filter((i) => isInTimeRange(i.expected_calving))
)
const timeFilteredPregChecks = computed(() =>
  breedingStore.upcoming.pregChecks.filter((i) => isInTimeRange(i.expected_preg_check))
)
const timeFilteredDryOffs = computed(() =>
  breedingStore.upcoming.dryOffs.filter((i) => isInTimeRange(i.expected_dry_off))
)
const timeFilteredHeifers = computed(() =>
  breedingStore.upcoming.heifersReady.filter((i) => isInTimeRange(i.ready_date))
)

// ── Counts (reflect active time filter) ─────────────────────────────────────
function countOverdueByType(alertType) {
  return timeFilteredAttention.value.filter((i) => i.alert_type === alertType).length
}

const heatsCount = computed(() => timeFilteredHeats.value.length + countOverdueByType('heat'))
const calvingsCount = computed(
  () => timeFilteredCalvings.value.length + countOverdueByType('calving')
)
const pregChecksCount = computed(
  () => timeFilteredPregChecks.value.length + countOverdueByType('preg_check')
)
const dryOffsCount = computed(
  () => timeFilteredDryOffs.value.length + countOverdueByType('dry_off')
)
const heifersCount = computed(() => timeFilteredHeifers.value.length)
const totalCount = computed(
  () =>
    timeFilteredAttention.value.length +
    timeFilteredHeifers.value.length +
    timeFilteredHeats.value.length +
    timeFilteredCalvings.value.length +
    timeFilteredPregChecks.value.length +
    timeFilteredDryOffs.value.length
)
const filteredTotalCount = totalCount

const filters = computed(() => [
  { value: 'all', label: t('breeding.filterAll'), count: totalCount.value },
  { value: 'heats', label: t('breeding.filterHeats'), count: heatsCount.value },
  { value: 'calvings', label: t('breeding.filterCalvings'), count: calvingsCount.value },
  { value: 'pregChecks', label: t('breeding.filterPregChecks'), count: pregChecksCount.value },
  { value: 'dryOffs', label: t('breeding.filterDryOffs'), count: dryOffsCount.value },
  { value: 'heifersReady', label: t('breeding.filterHeifers'), count: heifersCount.value },
])

function countForTimeRange(range) {
  const u = breedingStore.upcoming
  const att = u.needsAttention.filter((i) =>
    matchesTimeRange(i[attentionDateField[i.alert_type]], range)
  ).length
  const h = u.heats.filter((i) => matchesTimeRange(heatDate(i), range)).length
  const c = u.calvings.filter((i) => matchesTimeRange(i.expected_calving, range)).length
  const p = u.pregChecks.filter((i) => matchesTimeRange(i.expected_preg_check, range)).length
  const d = u.dryOffs.filter((i) => matchesTimeRange(i.expected_dry_off, range)).length
  const f = u.heifersReady.filter((i) => matchesTimeRange(i.ready_date, range)).length
  return att + h + c + p + d + f
}

const timeFilters = computed(() => [
  { value: 'anytime', label: t('breeding.filterAnytime') },
  { value: 'today', label: t('breeding.filterToday'), count: countForTimeRange('today') },
  { value: 'tomorrow', label: t('breeding.filterTomorrow'), count: countForTimeRange('tomorrow') },
  { value: 'week', label: t('breeding.filterThisWeek'), count: countForTimeRange('week') },
  { value: 'nextWeek', label: t('breeding.filterNextWeek'), count: countForTimeRange('nextWeek') },
])

// ── Visible items (All view — sliced) ────────────────────────────────────────
const visibleHeats = computed(() =>
  showAll.heats ? timeFilteredHeats.value : timeFilteredHeats.value.slice(0, ALERT_PREVIEW)
)
const visibleCalvings = computed(() =>
  showAll.calvings ? timeFilteredCalvings.value : timeFilteredCalvings.value.slice(0, ALERT_PREVIEW)
)
const visiblePregChecks = computed(() =>
  showAll.pregChecks
    ? timeFilteredPregChecks.value
    : timeFilteredPregChecks.value.slice(0, ALERT_PREVIEW)
)
const visibleDryOffs = computed(() =>
  showAll.dryOffs ? timeFilteredDryOffs.value : timeFilteredDryOffs.value.slice(0, ALERT_PREVIEW)
)
const visibleHeifers = computed(() =>
  showAll.heifersReady
    ? timeFilteredHeifers.value
    : timeFilteredHeifers.value.slice(0, ALERT_PREVIEW)
)

// ── Category filter — flat list ──────────────────────────────────────────────
const categoryConfig = {
  heats: {
    dateField: 'expected_next_heat',
    alertType: 'heat',
    badgeClass: 'heat',
    isDryOff: false,
  },
  calvings: {
    dateField: 'expected_calving',
    alertType: 'calving',
    badgeClass: 'calving',
    isDryOff: false,
  },
  pregChecks: {
    dateField: 'expected_preg_check',
    alertType: 'preg_check',
    badgeClass: 'check',
    isDryOff: false,
  },
  dryOffs: {
    dateField: 'expected_dry_off',
    alertType: 'dry_off',
    badgeClass: 'dryoff',
    isDryOff: true,
  },
  heifersReady: {
    dateField: 'ready_date',
    alertType: 'heifer_ready',
    badgeClass: 'heifer',
    isDryOff: false,
  },
}

const filteredItems = computed(() => {
  const cfg = categoryConfig[activeFilter.value]
  if (!cfg) return []

  const overdue = breedingStore.upcoming.needsAttention
    .filter(
      (i) => i.alert_type === cfg.alertType && isInTimeRange(i[attentionDateField[i.alert_type]])
    )
    .map((i) => ({
      ...i,
      _isOverdue: true,
      _alertType: i.alert_type,
      _badgeClass: 'overdue',
      _label: overdueLabel(i),
      _isDryOff: cfg.isDryOff,
    }))

  const upcoming = breedingStore.upcoming[activeFilter.value]
    .filter((i) => isInTimeRange(cfg.alertType === 'heat' ? heatDate(i) : i[cfg.dateField]))
    .map((i) => ({
      ...i,
      _isOverdue: false,
      _alertType: cfg.alertType,
      _badgeClass: cfg.badgeClass,
      _label:
        cfg.alertType === 'heifer_ready'
          ? heiferLabel(i.ready_date)
          : cfg.alertType === 'heat'
            ? heatLabel(i)
            : alertLabel(i[cfg.dateField]),
      _isDryOff: cfg.isDryOff,
    }))
    .sort((a, b) => (a[cfg.dateField] || '').localeCompare(b[cfg.dateField] || ''))

  return [...overdue, ...upcoming]
})

// ── Label helpers ────────────────────────────────────────────────────────────
const overdueLabels = {
  heat: 'breeding.alert.overdueHeat',
  preg_check: 'breeding.alert.overduePregCheck',
  calving: 'breeding.alert.overdueCalving',
  dry_off: 'breeding.alert.overdueDryOff',
}

// A late calving says how late she is: it stays until her calving is logged
function overdueLabel(item) {
  if (item.alert_type === 'calving' && item.days_late > 0) {
    return t('breeding.alert.calvingDaysLate', { days: item.days_late })
  }
  return t(overdueLabels[item.alert_type] || 'breeding.alert.overdue')
}

// A heat shows on its expected day and the day after (heat_day 1, 2)
function heatLabel(item) {
  if (item.heat_day === 1) return t('breeding.alert.heatToday')
  if (item.heat_day === 2) return t('breeding.alert.heatDay2')
  return alertLabel(item.expected_next_heat)
}

function alertLabel(dateStr) {
  if (!dateStr) return ''
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const d = new Date(dateStr)
  d.setHours(0, 0, 0, 0)
  const diff = Math.round((d.getTime() - today.getTime()) / 86400000)
  if (diff === 0) return t('breeding.alert.today')
  if (diff < 0) return t('breeding.alert.overdue')
  return `${diff}d`
}

// Past or today: she is old enough now; ahead: days until breeding age
function heiferLabel(dateStr) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const d = new Date(dateStr)
  d.setHours(0, 0, 0, 0)
  const diff = Math.round((d.getTime() - today.getTime()) / 86400000)
  return diff <= 0
    ? t('breeding.alert.heiferReady')
    : t('breeding.alert.heiferReadyIn', { days: diff })
}

// ── Actions ──────────────────────────────────────────────────────────────────
// The alert to hide: the event and which of its alerts (heat, preg_check, calving, dry_off)
const dismissTarget = ref<{ item: any; alertType: string } | null>(null)
const dismissing = ref(false)
const showDismissAll = ref(false)
const dismissingAll = ref(false)
const dismissAllItems = ref<Array<{ id: string; alert_type: string }>>([])

const dismissMessage = computed(() =>
  dismissTarget.value
    ? t('breeding.dismissAlertConfirm', {
        alert: t(`breeding.alertName.${dismissTarget.value.alertType}`),
        tag: dismissTarget.value.item.tag_number,
      })
    : ''
)

function goToRepro(cowId) {
  router.push(`/animals/${cowId}/repro`)
}

function openDismiss(item, alertType) {
  dismissTarget.value = { item, alertType }
}

async function doDismiss() {
  if (!dismissTarget.value) return
  dismissing.value = true
  try {
    const { item, alertType } = dismissTarget.value
    await breedingStore.dismissEvent(item.id, alertType)
  } catch (err) {
    if (!isOfflineError(err)) toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    dismissing.value = false
    dismissTarget.value = null
  }
}

function openDismissAll() {
  dismissAllItems.value = timeFilteredAttention.value.map((i) => ({
    id: i.id,
    alert_type: i.alert_type,
  }))
  showDismissAll.value = true
}

async function doDismissAll() {
  dismissingAll.value = true
  try {
    await breedingStore.dismissBatch(dismissAllItems.value)
    await breedingStore.fetchUpcoming()
  } catch (err) {
    if (!isOfflineError(err)) toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    dismissingAll.value = false
    showDismissAll.value = false
    dismissAllItems.value = []
  }
}

async function acceptDryOff(ev) {
  try {
    await breedingStore.createEvent({
      animal_id: ev.animal_id,
      event_type: 'dry_off',
      event_date: new Date().toISOString().slice(0, 16),
    })
    await breedingStore.fetchUpcoming()
  } catch (err) {
    if (!isOfflineError(err)) toast.show(resolveError(extractApiError(err), t), 'error')
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────
onMounted(() => {
  breedingStore.fetchUpcoming()
})
</script>

<style scoped>
.page-content {
  padding: calc(var(--header-height) + 1rem) 1rem 2rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.section {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

/* ── View-specific chip variants ── */
.chip-time {
  border-style: dashed;
}

.chip-time.active {
  border-style: solid;
}

/* ── Alert groups ── */
.alert-group {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
}

.group-label {
  font-size: 0.78rem;
  font-weight: 700;
  color: var(--text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  margin: 0;
}

/* ── Attention section ── */
.attention-section {
  background: color-mix(in srgb, var(--danger) 6%, transparent);
  border: 1px solid color-mix(in srgb, var(--danger) 20%, transparent);
  border-radius: var(--radius);
  padding: 0.75rem;
}

.attention-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.attention-label {
  color: var(--danger);
}

.attention-row {
  background: var(--surface);
}

.btn-sm-dismiss {
  font-size: 0.72rem;
  padding: 4px 12px;
  min-height: 44px;
  width: auto;
  flex-shrink: 0;
}

/* ── Dry-off cards ── */
.dryoff-card {
  padding: 0;
  overflow: hidden;
}

.dryoff-actions {
  display: flex;
  gap: 0;
  border-top: 1px solid var(--border);
}

.btn-sm-action {
  flex: 1;
  font-size: 0.78rem;
  padding: 8px;
  border-radius: 0;
  width: auto;
}

.dryoff-actions .btn-sm-action:first-child {
  border-radius: 0 0 0 var(--radius);
}

.dryoff-actions .btn-sm-action:last-child {
  border-radius: 0 0 var(--radius) 0;
}

/* ── Show more ── */
.show-more-btn {
  background: none;
  border: none;
  color: var(--primary);
  font-size: 0.8rem;
  font-weight: 600;
  cursor: pointer;
  padding: 4px 0;
  text-align: left;
}

.show-more-btn:hover {
  text-decoration: underline;
}
</style>
