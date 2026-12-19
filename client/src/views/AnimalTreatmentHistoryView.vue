<template>
  <div class="page">
    <AppHeader
      :title="animal ? animal.tag_number : ''"
      :show-back="true"
      :back-to="`/animals/${animalId}`"
    />

    <div class="page-content">
      <div v-if="loading" class="center-spinner">
        <div class="spinner" />
      </div>

      <div v-else-if="error" class="error-state">
        <p>{{ error }}</p>
        <button class="btn-secondary" style="width: auto; margin-top: 8px" @click="load">
          {{ t('common.retry') }}
        </button>
      </div>

      <template v-else>
        <div class="list-header">
          <h2 class="list-title">{{ t('cowDetail.treatments') }}</h2>
          <RouterLink :to="`/log/treatment?animal_id=${animalId}`" class="btn-primary btn-sm-pill">
            + {{ t('cowDetail.logTreatment') }}
          </RouterLink>
        </div>

        <!-- On withdrawal badge (females only) -->
        <div v-if="onWithdrawal" class="withdrawal-active-badge">
          <AppIcon name="ban" :size="14" /> {{ t('cowDetail.onWithdrawal') }}
          <span class="mono">{{ formatDateTime(animalWithdrawalEnd) }}</span>
        </div>

        <!-- The phone never finished downloading: an empty list is not "no treatments" -->
        <p v-if="treatmentsStore.cowNotOnPhone" class="offline-note" role="status">
          {{ t('common.notOnPhoneYet') }}
        </p>

        <div
          v-if="animalTreatments.length === 0 && !treatmentsStore.cowNotOnPhone"
          class="empty-state"
        >
          <p class="empty-state-text">{{ t('cowDetail.noTreatments') }}</p>
        </div>

        <div v-else class="card treatment-list-card">
          <RouterLink
            v-for="tx in animalTreatments"
            :key="tx.id"
            :to="`/treatments/${tx.id}`"
            class="treatment-item"
          >
            <div class="tx-top">
              <span class="tx-date mono">{{ formatDate(tx.treatment_date) }}</span>
              <div class="tx-top-right">
                <span v-if="tx.administered_by_name" class="tx-detail">{{
                  tx.administered_by_name
                }}</span>
                <span class="tx-chevron">›</span>
              </div>
            </div>
            <!-- Multiple medications (new format) -->
            <template v-if="tx.medications && tx.medications.length">
              <div v-for="med in tx.medications" :key="med.medication_id" class="tx-med-row">
                <span class="tx-med">{{ med.medication_name }}</span>
                <span v-if="med.dosage" class="tx-dosage mono">{{ med.dosage }}</span>
              </div>
            </template>
            <!-- Fallback for old single-medication records -->
            <template v-else>
              <div class="tx-med-row">
                <span class="tx-med">{{ tx.medication_name }}</span>
                <span v-if="tx.dosage" class="tx-dosage mono">{{ tx.dosage }}</span>
              </div>
            </template>
            <div
              v-if="
                animal?.sex !== 'male' &&
                !['heifer', 'calf', 'lamb'].includes(lifePhase) &&
                tx.withdrawal_end_milk &&
                new Date(tx.withdrawal_end_milk) > new Date()
              "
              class="tx-withdrawal"
            >
              <AppIcon name="droplets" :size="13" /> {{ t('cowDetail.milkClear') }}:
              <span class="mono">{{ formatDateTime(tx.withdrawal_end_milk) }}</span>
            </div>
          </RouterLink>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAnimalsStore, computeLifePhase, type AnimalView } from '../stores/animals'
import { useSpeciesStore } from '../stores/species'
import { useTreatmentsStore } from '../stores/treatments'
import { useBreedTypesStore } from '../stores/breedTypes'
import { resolveError } from '../utils/apiError'
import { formatDate, formatDateTime } from '../utils/format'
import AppHeader from '../components/organisms/AppHeader.vue'
import AppIcon from '../components/atoms/AppIcon.vue'

const { t } = useI18n()
const route = useRoute()
const animalsStore = useAnimalsStore()
const treatmentsStore = useTreatmentsStore()
const breedTypesStore = useBreedTypesStore()

// UUID — keep as string
const animalId = route.params.id as string
const animal = ref(null)
const loading = ref(true)
const viewState = ref<AnimalView['state']>('found')
const viewError = ref('')

const animalTreatments = computed(() => treatmentsStore.getCowTreatments(animalId))

const lifePhase = computed(() => {
  if (!animal.value) return null
  const bt = animal.value.breed_type_id ? breedTypesStore.getById(animal.value.breed_type_id) : null
  return computeLifePhase(animal.value, bt, useSpeciesStore().lifePhasesFor(animal.value))
})

const onWithdrawal = computed(() => {
  if (animal.value?.sex === 'male') return false
  if (['heifer', 'calf', 'lamb'].includes(lifePhase.value)) return false
  const now = new Date()
  return animalTreatments.value.some(
    (tx) => tx.withdrawal_end_milk && new Date(tx.withdrawal_end_milk) > now
  )
})

const animalWithdrawalEnd = computed(() => {
  if (animal.value?.sex === 'male') return null
  if (['heifer', 'calf', 'lamb'].includes(lifePhase.value)) return null
  const now = new Date()
  const dates = animalTreatments.value
    .filter((tx) => tx.withdrawal_end_milk && new Date(tx.withdrawal_end_milk) > now)
    .map((tx) => new Date(tx.withdrawal_end_milk))
  if (!dates.length) return null
  return new Date(Math.max(...dates.map((d) => d.getTime())))
})

function applyView(view: AnimalView) {
  animal.value = view.animal
  viewState.value = view.state
  viewError.value = view.error ? resolveError(view.error, t) : ''
}

// Why there is no animal to show, or a refusal (4xx) of the list; no answer is not an error
const error = computed(() => {
  if (viewState.value === 'notFound') return t('errors.notFound')
  if (viewState.value === 'notOnPhone') return t('common.notOnPhoneYet')
  if (viewState.value === 'error') return viewError.value || t('common.error')
  return treatmentsStore.error ? resolveError(treatmentsStore.error, t) : ''
})

// She and her list load side by side: each shows as soon as the phone (or the server) has it
async function load() {
  loading.value = true
  let updated = false
  const [view] = await Promise.all([
    animalsStore.fetchForView(animalId, (later) => {
      updated = true
      applyView(later)
    }),
    treatmentsStore.fetchByCow(animalId),
  ])
  if (!updated) applyView(view)
  loading.value = false
}

onMounted(load)
</script>

<style scoped>
.center-spinner {
  display: flex;
  justify-content: center;
  padding: 40px;
}

.error-state {
  text-align: center;
  padding: 24px;
  color: var(--danger);
}

.withdrawal-active-badge {
  background: var(--danger-light);
  border: 1.5px solid rgba(220, 38, 38, 0.3);
  color: var(--danger);
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 0.85rem;
  font-weight: 600;
  margin-bottom: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.empty-state-text {
  font-size: 0.875rem;
  color: var(--text-muted);
  padding: 8px 0;
}

.treatment-list-card {
  padding: 0 16px;
}

.treatment-item {
  display: block;
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
  text-decoration: none;
  color: var(--text);
}

.treatment-item:last-child {
  border-bottom: none;
}

.tx-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
}

.tx-top-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tx-date {
  font-size: 0.78rem;
  color: var(--text-muted);
}

.tx-detail {
  font-size: 0.8rem;
  color: var(--text-secondary, #555);
}

.tx-chevron {
  color: var(--primary);
  font-size: 1.1rem;
  font-weight: 600;
  line-height: 1;
}

.tx-med-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 3px;
}

.tx-med {
  font-weight: 600;
  font-size: 0.9rem;
}

.tx-dosage {
  font-size: 0.78rem;
  color: var(--text-secondary, #555);
}

.tx-withdrawal {
  font-size: 0.8rem;
  color: var(--danger);
  margin-top: 4px;
}
</style>
