<template>
  <div class="page">
    <AppHeader
      :title="animal ? animal.tag_number : t('breeding.reproTitle')"
      show-back
      :back-to="`/animals/${animalId}`"
    />

    <div class="page-content">
      <!-- Loading -->
      <div v-if="loading" class="empty-state">
        <span class="spinner" />
        <p>{{ t('common.loading') }}</p>
      </div>

      <div v-else-if="missingMessage" class="empty-state">
        <p>{{ missingMessage }}</p>
      </div>

      <template v-else>
        <div v-if="viewError" class="error-box">{{ viewError }}</div>

        <!-- Status banner -->
        <div class="status-banner" :class="bannerClass">
          <span class="banner-icon"><AppIcon :name="bannerIcon" :size="28" /></span>
          <div class="banner-body">
            <span class="banner-status">{{ bannerStatus }}</span>
            <span v-if="daysToCalving !== null" class="banner-sub">
              {{
                daysToCalving > 0
                  ? t('breeding.status.daysToCalving', { days: daysToCalving })
                  : t('breeding.status.overdue')
              }}
            </span>
          </div>
        </div>

        <!-- Gestation progress -->
        <div v-if="isPregnant && pregnancyEvent" class="gestation-card card">
          <div class="gestation-header">
            <span class="gestation-label">{{ t('breeding.gestationDays') }}</span>
            <span class="gestation-progress mono"
              >{{ gestationDays }} / {{ breedGestation }} {{ t('common.days') }}</span
            >
          </div>
          <div class="progress-track">
            <div class="progress-fill" :style="{ width: `${gestationPct}%` }" />
          </div>
          <div class="gestation-dates">
            <span class="mono">{{ formatDate(conceptionDate) }}</span>
            <span class="pct-label">{{ gestationPct }}%</span>
            <span class="mono">{{ formatDate(pregnancyEvent.expected_calving) }}</span>
          </div>
        </div>

        <!-- Key dates card -->
        <div v-if="hasKeyDates" class="card key-dates-card">
          <h3 class="section-label">{{ t('breeding.keyDates') }}</h3>
          <div class="dates-grid">
            <div v-if="keyDates.expected_next_heat" class="date-item">
              <span class="date-icon"><AppIcon name="flame" :size="18" /></span>
              <div class="date-body">
                <span class="date-key">{{ t('breeding.dates.nextHeat') }}</span>
                <span class="date-val mono">{{ formatDate(keyDates.expected_next_heat) }}</span>
              </div>
            </div>
            <div v-if="keyDates.expected_preg_check" class="date-item">
              <span class="date-icon"><AppIcon name="stethoscope" :size="18" /></span>
              <div class="date-body">
                <span class="date-key">{{ t('breeding.dates.pregCheck') }}</span>
                <span class="date-val mono">{{ formatDate(keyDates.expected_preg_check) }}</span>
              </div>
            </div>
            <div v-if="keyDates.expected_calving" class="date-item">
              <span class="date-icon"><AppIcon name="baby" :size="18" /></span>
              <div class="date-body">
                <span class="date-key">{{ t('breeding.dates.calving') }}</span>
                <span class="date-val mono">{{ formatDate(keyDates.expected_calving) }}</span>
              </div>
            </div>
            <div v-if="keyDates.expected_dry_off" class="date-item">
              <span class="date-icon"><AppIcon name="leaf" :size="18" /></span>
              <div class="date-body">
                <span class="date-key">{{ t('breeding.dates.dryOff') }}</span>
                <span class="date-val mono">{{ formatDate(keyDates.expected_dry_off) }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Lifetime stats -->
        <div v-if="lifetimeStats.calvings > 0" class="card">
          <h3 class="section-label">{{ t('breeding.lifetime.title') }}</h3>
          <div class="lifetime-grid">
            <div class="lifetime-item">
              <span class="lifetime-num mono">{{ lifetimeStats.calvings }}</span>
              <span class="lifetime-lbl">{{ t('breeding.lifetime.calvings') }}</span>
            </div>
            <div v-if="lifetimeStats.firstCalving" class="lifetime-item">
              <span class="lifetime-num mono">{{ formatDate(lifetimeStats.firstCalving) }}</span>
              <span class="lifetime-lbl">{{ t('breeding.lifetime.firstCalving') }}</span>
            </div>
            <div v-if="lifetimeStats.lastCalving" class="lifetime-item">
              <span class="lifetime-num mono">{{ formatDate(lifetimeStats.lastCalving) }}</span>
              <span class="lifetime-lbl">{{ t('breeding.lifetime.lastCalving') }}</span>
            </div>
          </div>
        </div>

        <AlertMuteToggles :animal-id="animalId" :types="muteTypes" />

        <!-- Action button -->
        <div class="actions-section">
          <RouterLink :to="`/breed/log?animal_id=${animalId}`" class="btn-primary action-btn">
            + {{ t('breeding.logEvent') }}
          </RouterLink>
          <RouterLink :to="`/animals/${animalId}`" class="btn-secondary action-btn">
            {{ t('breeding.viewProfile') }}
          </RouterLink>
        </div>

        <!-- Event timeline -->
        <section class="section">
          <h2 class="section-label">{{ t('breeding.recentEvents') }}</h2>

          <div v-if="animalEvents.length" class="events-list">
            <BreedingEventCard
              v-for="ev in animalEvents"
              :key="ev.id"
              :event="ev"
              :calves="calvesFor(ev)"
              :show-cow="false"
              :show-delete="authStore.isAdmin"
              @edit="goToEdit"
              @delete="confirmDelete"
            />
          </div>

          <div v-else class="empty-state">
            <p>
              {{ breedingStore.notOnPhone ? t('common.notOnPhoneYet') : t('breeding.noEvents') }}
            </p>
          </div>
        </section>
      </template>
    </div>

    <!-- Confirm delete -->
    <ConfirmDialog
      :show="!!deleteTargetId"
      :message="t('breeding.deleteConfirm')"
      :confirm-label="t('common.delete')"
      :cancel-label="t('common.cancel')"
      :loading="deleting"
      @confirm="doDelete"
      @cancel="deleteTargetId = null"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import AppHeader from '../components/organisms/AppHeader.vue'
import AppIcon from '../components/atoms/AppIcon.vue'
import BreedingEventCard from '../components/molecules/BreedingEventCard.vue'
import AlertMuteToggles from '../components/molecules/AlertMuteToggles.vue'
import ConfirmDialog from '../components/molecules/ConfirmDialog.vue'
import { useBreedingEventsStore } from '../stores/breedingEvents'
import { useAnimalsStore, type AnimalView } from '../stores/animals'
import { useAuthStore } from '../stores/auth'
import { useBreedTypesStore } from '../stores/breedTypes'
import { useToast } from '../composables/useToast'
import { useCalvesByEvent } from '../composables/useCalvesByEvent'
import { extractApiError, resolveError } from '../utils/apiError'
import { formatDate } from '../utils/format'
import { lastPregnancyEndMs } from '../config/breedingEventTypes'
import { ALERT_TYPES } from '../config/alertMutes'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const breedingStore = useBreedingEventsStore()
const animalsStore = useAnimalsStore()
const authStore = useAuthStore()
const breedTypesStore = useBreedTypesStore()
const toast = useToast()
const { calvesFor, loadCalves } = useCalvesByEvent()

const animalId = computed(() => route.params.id as string)
const animalEvents = ref([])
const loading = ref(true)
const deleteTargetId = ref(null)
const deleting = ref(false)

// The animal comes from the phone first, the server's copy replaces it (animals.fetchForView)
const animal = ref<any>(null)
const viewState = ref<AnimalView['state']>('found')
const viewError = ref('')

function applyView(view: AnimalView) {
  animal.value = view.animal
  viewState.value = view.state
  viewError.value = view.error ? resolveError(view.error, t) : ''
}

// Why there is no animal to show (nothing is drawn from a missing one)
const missingMessage = computed(() => {
  if (viewState.value === 'notFound') return t('errors.notFound')
  if (viewState.value === 'notOnPhone') return t('common.notOnPhoneYet')
  if (viewState.value === 'error') return viewError.value
  return ''
})

// Newest first by instant (cached rows can mix date formats)
const byDateDesc = (a, b) => Date.parse(b.event_date) - Date.parse(a.event_date)

const latestEvent = computed(() => [...animalEvents.value].sort(byDateDesc)[0] ?? null)

// The current pregnancy's dates: the newest event that has an expected calving
// (insemination or positive check), not the newest event overall (a later heat
// or calving has none), and only if no calving/abortion/negative check came after it
const pregnancyEvent = computed(() => {
  const cycleStart = lastPregnancyEndMs(animalEvents.value)
  return (
    [...animalEvents.value]
      .sort(byDateDesc)
      .find((ev) => ev.expected_calving && Date.parse(ev.event_date) > cycleStart) ?? null
  )
})

// Key dates: heat/check from the latest event; calving/dry-off from it too, or —
// while pregnant — from the pregnancy event (a check backfilled before its
// service has no dates of its own)
const keyDates = computed(() => {
  const ev = latestEvent.value
  if (!ev) return null
  const calvingFrom =
    !ev.expected_calving && isPregnant.value && pregnancyEvent.value ? pregnancyEvent.value : ev
  return {
    expected_next_heat: ev.expected_next_heat,
    expected_preg_check: ev.expected_preg_check,
    expected_calving: calvingFrom.expected_calving,
    expected_dry_off: calvingFrom.expected_dry_off,
  }
})

const hasKeyDates = computed(() => {
  const d = keyDates.value
  return !!(
    d &&
    (d.expected_next_heat || d.expected_preg_check || d.expected_calving || d.expected_dry_off)
  )
})

const isPregnant = computed(() => animal.value?.status === 'pregnant')

// "Late heifer" only matters until she is confirmed pregnant (or dry) or has calved
const muteTypes = computed(() =>
  ALERT_TYPES.filter(
    (type) =>
      type !== 'heifer_ready' ||
      (!['pregnant', 'dry'].includes(animal.value?.status) &&
        !animalEvents.value.some((e) => e.event_type === 'calving'))
  )
)

const breedGestation = computed(() => {
  if (!animal.value?.breed_type_id) return 283
  return breedTypesStore.getById(animal.value.breed_type_id)?.gestation_days ?? 283
})

// Conception = expected calving − gestation days: the same base as gestationPercent
const conceptionDate = computed(() => {
  const calving = pregnancyEvent.value?.expected_calving
  if (!calving) return null
  const d = new Date(calving)
  d.setDate(d.getDate() - breedGestation.value)
  return d
})

const gestationDays = computed(() => {
  if (!conceptionDate.value) return 0
  return Math.max(0, Math.round((Date.now() - conceptionDate.value.getTime()) / 86400000))
})

const gestationPct = computed(
  () =>
    breedingStore.gestationPercent(pregnancyEvent.value?.expected_calving, breedGestation.value) ??
    0
)

const daysToCalving = computed(() => {
  if (!isPregnant.value || !pregnancyEvent.value) return null
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const calving = new Date(pregnancyEvent.value.expected_calving)
  return Math.round((calving.getTime() - today.getTime()) / 86400000)
})

const bannerClass = computed(() => {
  if (isPregnant.value) return 'banner-pregnant'
  return 'banner-open'
})

const bannerIcon = computed(() => (isPregnant.value ? 'baby' : 'cow'))

const bannerStatus = computed(() =>
  isPregnant.value ? t('breeding.status.pregnant') : t('breeding.status.open')
)

const lifetimeStats = computed(() => {
  const calvings = animalEvents.value.filter((e) => e.event_type === 'calving')
  if (!calvings.length) return { calvings: 0, firstCalving: null, lastCalving: null }
  const sorted = [...calvings].sort(byDateDesc)
  return {
    calvings: calvings.length,
    firstCalving: sorted[sorted.length - 1].event_date,
    lastCalving: sorted[0].event_date,
  }
})

function goToEdit(id) {
  router.push(`/breed/edit/${id}?from=/animals/${animalId.value}/repro`)
}

function confirmDelete(id) {
  deleteTargetId.value = id
}

async function doDelete() {
  deleting.value = true
  const snapshot = [...animalEvents.value]
  try {
    animalEvents.value = animalEvents.value.filter((e) => e.id !== deleteTargetId.value)
    await breedingStore.deleteEvent(deleteTargetId.value)
  } catch (err) {
    animalEvents.value = snapshot
    toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    deleting.value = false
    deleteTargetId.value = null
  }
}

onMounted(async () => {
  loading.value = true
  loadCalves()
  if (!breedTypesStore.hasData) breedTypesStore.fetchActive().catch(() => {})
  // Side by side: she and her events each show as soon as the phone (or the server) has them
  // (a later answer must not be overwritten by the first one's late arrival here)
  let viewUpdated = false
  let eventsUpdated = false
  const [view, events] = await Promise.all([
    animalsStore.fetchForView(animalId.value, (later) => {
      viewUpdated = true
      applyView(later)
    }),
    breedingStore.fetchForCow(animalId.value, (rows) => {
      eventsUpdated = true
      animalEvents.value = rows
    }),
  ])
  if (!viewUpdated) applyView(view)
  if (!eventsUpdated) animalEvents.value = events
  loading.value = false
})
</script>

<style scoped>
.page-content {
  padding: calc(var(--header-height) + 1rem) 1rem 5rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

/* Status banner */
.status-banner {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.85rem 1rem;
  border-radius: 12px;
}

.banner-pregnant {
  background: color-mix(in srgb, #7b5ea7 10%, transparent);
  border: 1px solid color-mix(in srgb, #7b5ea7 30%, transparent);
}

.banner-pregnant .banner-icon {
  color: #7b5ea7;
}

.banner-open .banner-icon {
  color: var(--text-secondary);
}

.banner-open {
  background: var(--surface);
  border: 1px solid var(--border);
}

.banner-icon {
  flex-shrink: 0;
  display: flex;
  align-items: center;
}

.banner-body {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.banner-status {
  font-weight: 700;
  font-size: 1rem;
}

.banner-sub {
  font-size: 0.82rem;
  color: var(--text-secondary);
}

/* Gestation progress */
.gestation-card {
  padding: 0.85rem 1rem;
}

.gestation-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 0.6rem;
}

.gestation-label {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.gestation-progress {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--text);
}

.progress-track {
  height: 10px;
  background: var(--bg);
  border-radius: 5px;
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: #7b5ea7;
  border-radius: 5px;
  transition: width 0.4s ease;
}

.gestation-dates {
  display: flex;
  justify-content: space-between;
  margin-top: 0.4rem;
  font-size: 0.75rem;
  color: var(--text-muted);
}

.pct-label {
  font-weight: 700;
  color: #7b5ea7;
}

/* Key dates */
.key-dates-card {
  padding: 0.85rem 1rem;
}

.dates-grid {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  margin-top: 0.5rem;
}

.date-item {
  display: flex;
  align-items: center;
  gap: 0.6rem;
}

.date-icon {
  flex-shrink: 0;
  width: 1.4rem;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
}

.date-body {
  display: flex;
  justify-content: space-between;
  flex: 1;
  align-items: center;
}

.date-key {
  font-size: 0.85rem;
  color: var(--text-secondary);
}

.date-val {
  font-weight: 600;
  font-size: 0.85rem;
  color: var(--text);
}

/* Lifetime stats */
.lifetime-grid {
  display: flex;
  gap: 1rem;
  flex-wrap: wrap;
  margin-top: 0.5rem;
}

.lifetime-item {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.lifetime-num {
  font-size: 1.1rem;
  font-weight: 700;
  color: var(--primary);
}

.lifetime-lbl {
  font-size: 0.72rem;
  color: var(--text-secondary);
}

/* Actions */
.actions-section {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
}

.action-btn {
  flex: 1 1 100%;
  text-align: center;
  text-decoration: none;
}

@media (min-width: 600px) {
  .action-btn {
    flex: 0 1 auto;
    width: auto;
  }
}

/* Events list */
.section {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.events-list {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}
</style>
