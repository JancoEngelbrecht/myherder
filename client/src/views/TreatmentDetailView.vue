<template>
  <div class="page">
    <AppHeader :title="t('treatmentDetail.title')" :show-back="true" />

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

      <template v-else-if="treatment">
        <!-- After an edit: recorded milk the longer withdrawal marked discarded (Phase 28) -->
        <div v-if="discardedCount" class="card notice-card" data-test="milk-discarded">
          <AppIcon name="droplets" :size="16" />
          <span>{{ t('treatments.milkDiscarded', { n: discardedCount }, discardedCount) }}</span>
          <RouterLink :to="`/milk/history?animal_id=${treatment.animal_id}`" class="notice-link">
            {{ t('treatments.milkDiscardedLink') }}
          </RouterLink>
        </div>

        <!-- Date & cow -->
        <div class="card">
          <div class="detail-date mono">{{ formatDateTime(treatment.treatment_date) }}</div>
          <RouterLink :to="`/animals/${treatment.animal_id}`" class="animal-row">
            <span class="animal-emoji"><AppIcon name="cow" :size="20" /></span>
            <div class="animal-info">
              <span class="animal-tag mono">{{ treatment.tag_number }}</span>
              <span class="animal-name">{{ treatment.animal_name || '—' }}</span>
            </div>
            <span class="animal-chevron">›</span>
          </RouterLink>
        </div>

        <!-- Part of a batch ("treat a group") -->
        <div v-if="treatment.batch_id" class="card batch-card" data-test="batch-info">
          <p class="batch-text">
            <AppIcon name="users" :size="16" />
            {{ t('treatmentDetail.batchInfo', { n: treatment.batch_size ?? 1 }) }}
          </p>
          <button
            v-if="authStore.isAdmin"
            class="btn-danger btn-icon-label"
            data-test="delete-batch"
            @click="showBatchDialog = true"
          >
            <AppIcon name="trash-2" :size="16" />
            {{ t('treatmentDetail.deleteBatch') }}
          </button>
        </div>

        <!-- Medications -->
        <div class="card">
          <h3 class="section-label">{{ t('treatments.medications') }}</h3>
          <template v-if="treatment.medications && treatment.medications.length">
            <div v-for="med in treatment.medications" :key="med.medication_id" class="med-row">
              <span class="med-name">{{ med.medication_name }}</span>
              <span v-if="med.dosage" class="med-dosage mono">{{ med.dosage }}</span>
            </div>
          </template>
          <template v-else>
            <div class="med-row">
              <span class="med-name">{{ treatment.medication_name }}</span>
              <span v-if="treatment.dosage" class="med-dosage mono">{{ treatment.dosage }}</span>
            </div>
          </template>
        </div>

        <!-- Withdrawal (only if applicable) -->
        <div v-if="treatment.withdrawal_end_milk || treatment.withdrawal_end_meat" class="card">
          <h3 class="section-label">{{ t('treatmentDetail.withdrawal') }}</h3>
          <div
            v-if="treatment.withdrawal_end_milk"
            class="withdrawal-row"
            :class="{ active: isMilkActive }"
          >
            <AppIcon name="droplets" :size="16" />
            {{ t('cowDetail.milkClear') }}:
            <span class="mono">{{ formatDateTime(treatment.withdrawal_end_milk) }}</span>
            <span v-if="isMilkActive" class="active-tag">{{ t('treatmentDetail.active') }}</span>
          </div>
          <div
            v-if="treatment.withdrawal_end_meat"
            class="withdrawal-row"
            :class="{ active: isMeatActive }"
          >
            <AppIcon name="utensils" :size="16" />
            {{ t('treatments.meatClear') }}:
            <span class="mono">{{ formatDateTime(treatment.withdrawal_end_meat) }}</span>
            <span v-if="isMeatActive" class="active-tag">{{ t('treatmentDetail.active') }}</span>
          </div>
        </div>

        <!-- Details -->
        <div class="card">
          <h3 class="section-label">{{ t('treatmentDetail.details') }}</h3>
          <div class="detail-grid">
            <div class="detail-item">
              <span class="detail-label">{{ t('treatmentDetail.administeredBy') }}</span>
              <span class="detail-value">{{ treatment.administered_by_name }}</span>
            </div>
            <div v-if="treatment.cost != null" class="detail-item">
              <span class="detail-label">{{ t('treatments.cost') }}</span>
              <span class="detail-value mono">R{{ Number(treatment.cost).toFixed(2) }}</span>
            </div>
            <div class="detail-item">
              <span class="detail-label">{{ t('treatments.isVetVisit') }}</span>
              <span class="detail-value">{{
                treatment.is_vet_visit ? t('common.yes') : t('common.no')
              }}</span>
            </div>
            <div v-if="treatment.vet_name" class="detail-item">
              <span class="detail-label">{{ t('treatments.vetName') }}</span>
              <span class="detail-value">{{ treatment.vet_name }}</span>
            </div>
          </div>
          <div v-if="treatment.notes" class="detail-notes">
            <span class="detail-label">{{ t('common.notes') }}</span>
            <p class="notes-text">{{ treatment.notes }}</p>
          </div>
        </div>

        <!-- Edit (admin or whoever gave it) and admin delete -->
        <div v-if="canEdit || authStore.isAdmin" class="action-row">
          <RouterLink
            v-if="canEdit"
            :to="`/treatments/${route.params.id}/edit`"
            class="btn-secondary btn-icon-label"
            data-test="edit-one"
          >
            <AppIcon name="edit" :size="16" />
            {{ treatment.batch_id ? t('treatments.editThis') : t('treatments.edit') }}
          </RouterLink>
          <RouterLink
            v-if="treatment.batch_id && canEditGroup"
            :to="`/treatments/${route.params.id}/edit?group=1`"
            class="btn-secondary btn-icon-label"
            data-test="edit-group"
          >
            <AppIcon name="users" :size="16" />
            {{ t('treatments.editGroup') }}
          </RouterLink>
          <button v-if="authStore.isAdmin" class="btn-danger btn-icon-label" @click="confirmDelete">
            <AppIcon name="trash-2" :size="16" />
            {{ t('common.delete') }}
          </button>
        </div>
      </template>
    </div>

    <ConfirmDialog
      :show="showBatchDialog"
      :message="t('treatmentDetail.deleteBatchConfirm', { n: treatment?.batch_size ?? 1 })"
      :confirm-label="t('cowDetail.deleteYes')"
      :cancel-label="t('cowDetail.deleteNo')"
      :loading="deleting"
      @confirm="handleDeleteBatch"
      @cancel="showBatchDialog = false"
    />

    <ConfirmDialog
      :show="showDeleteDialog"
      :message="t('treatmentDetail.deleteConfirm')"
      :confirm-label="t('cowDetail.deleteYes')"
      :cancel-label="t('cowDetail.deleteNo')"
      :loading="deleting"
      @confirm="handleDelete"
      @cancel="showDeleteDialog = false"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useTreatmentsStore } from '../stores/treatments'
import { useAuthStore } from '../stores/auth'
import { formatDateTime } from '../utils/format'
import { extractApiError, resolveError } from '../utils/apiError'
import { NotOnPhoneError } from '../utils/phoneRead'
import AppHeader from '../components/organisms/AppHeader.vue'
import ConfirmDialog from '../components/molecules/ConfirmDialog.vue'
import AppIcon from '../components/atoms/AppIcon.vue'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const treatmentsStore = useTreatmentsStore()
const authStore = useAuthStore()

const treatment = ref(null)
const loading = ref(true)
const error = ref('')
const showDeleteDialog = ref(false)
const showBatchDialog = ref(false)
const deleting = ref(false)
// Rows of this treatment's group the device knows (for "edit whole group")
const batchRows = ref<any[]>([])

const discardedCount = computed(() => Number(route.query?.discarded) || 0)
const canEdit = computed(
  () =>
    authStore.isAdmin ||
    (!!treatment.value && treatment.value.administered_by === authStore.user?.id)
)
// A worker may edit the whole group only when every row of it is theirs
const canEditGroup = computed(() => {
  if (authStore.isAdmin) return true
  const size = Number(treatment.value?.batch_size) || 0
  return (
    batchRows.value.length >= size &&
    batchRows.value.length > 0 &&
    batchRows.value.every((r) => r.administered_by === authStore.user?.id)
  )
})

const isMilkActive = computed(
  () =>
    treatment.value?.withdrawal_end_milk &&
    new Date(treatment.value.withdrawal_end_milk) > new Date()
)
const isMeatActive = computed(
  () =>
    treatment.value?.withdrawal_end_meat &&
    new Date(treatment.value.withdrawal_end_meat) > new Date()
)

// The phone's copy shows first; the server's answer lands in the store a moment later
watch(
  () => treatmentsStore.getById(route.params.id as string),
  (row) => {
    if (row && treatment.value) treatment.value = row
    // The server says it is gone (deleted elsewhere); not our own delete, which navigates away
    else if (!row && treatment.value && !deleting.value) {
      treatment.value = null
      error.value = t('common.error')
    }
  }
)

async function load() {
  loading.value = true
  error.value = ''
  try {
    treatment.value = await treatmentsStore.fetchOne(route.params.id as string)
    if (treatment.value?.batch_id && !authStore.isAdmin) {
      batchRows.value = await treatmentsStore.rowsOfBatch(treatment.value.batch_id)
    }
  } catch (err) {
    error.value = err instanceof NotOnPhoneError ? t('common.notOnPhoneYet') : t('common.error')
  } finally {
    loading.value = false
  }
}

onMounted(load)

function confirmDelete() {
  showDeleteDialog.value = true
}

async function handleDeleteBatch() {
  deleting.value = true
  try {
    await treatmentsStore.removeBatch(treatment.value.batch_id)
    router.back()
  } catch (err) {
    error.value = resolveError(extractApiError(err), t)
    showBatchDialog.value = false
  } finally {
    deleting.value = false
  }
}

async function handleDelete() {
  deleting.value = true
  try {
    await treatmentsStore.remove(route.params.id as string)
    router.back()
  } catch {
    error.value = t('common.error')
    showDeleteDialog.value = false
  } finally {
    deleting.value = false
  }
}
</script>

<style scoped>
.batch-text {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  font-weight: 600;
}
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

/* Date + cow card */
.detail-date {
  font-size: 1rem;
  font-weight: 700;
  color: var(--text);
  margin-bottom: 12px;
}

.animal-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 0;
  border-top: 1px solid var(--border);
  text-decoration: none;
  color: var(--text);
}

.animal-emoji {
  display: flex;
  align-items: center;
  color: var(--text-secondary);
}

.animal-info {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1;
}

.animal-tag {
  font-size: 0.8rem;
  color: var(--primary);
  font-weight: 600;
}

.animal-name {
  font-size: 0.9rem;
  font-weight: 500;
}

.animal-chevron {
  color: var(--primary);
  font-size: 1.1rem;
  font-weight: 600;
}

/* Medications */
.section-label {
  display: block;
  margin-bottom: 10px;
}

.med-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--border);
}

.med-row:last-child {
  border-bottom: none;
}

.med-name {
  font-weight: 600;
  font-size: 0.9rem;
  flex: 1;
}

.med-dosage {
  font-size: 0.78rem;
  color: var(--text-secondary, #555);
}

/* Withdrawal */
.withdrawal-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 0;
  font-size: 0.875rem;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--border);
}

.withdrawal-row:last-child {
  border-bottom: none;
}

.withdrawal-row.active {
  color: var(--danger);
}

.active-tag {
  background: var(--danger-light);
  border: 1px solid rgba(220, 38, 38, 0.3);
  color: var(--danger);
  border-radius: 4px;
  padding: 1px 6px;
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
}

/* Details grid */
.detail-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  margin-bottom: 4px;
}

.detail-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.detail-label {
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-muted);
}

.detail-value {
  font-size: 0.9rem;
  font-weight: 500;
}

.detail-notes {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.notes-text {
  font-size: 0.875rem;
  color: var(--text-secondary);
  line-height: 1.6;
  margin: 0;
}

/* Actions */
.action-row {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.notice-card {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  background: var(--warning-light);
  border: 1px solid var(--warning);
}

.notice-link {
  font-weight: 600;
}

.action-row > * {
  width: 100%;
}

.btn-icon-label {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
</style>
