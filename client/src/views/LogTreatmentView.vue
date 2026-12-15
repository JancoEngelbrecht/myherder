<template>
  <div class="page">
    <AppHeader :title="$t('treatments.logTitle')" show-back :back-to="backRoute" />

    <div class="content">
      <form @submit.prevent="submit">
        <!-- One animal / many animals -->
        <div class="form-group mode-toggle">
          <div
            class="filter-chips filter-chips-wrap"
            role="group"
            :aria-label="$t('treatments.modeLabel')"
          >
            <button
              type="button"
              class="chip"
              :class="{ active: !bulk }"
              :aria-pressed="!bulk"
              data-test="mode-one"
              @click="bulk = false"
            >
              {{ $t('treatments.modeOne') }}
            </button>
            <button
              type="button"
              class="chip"
              :class="{ active: bulk }"
              :aria-pressed="bulk"
              data-test="mode-many"
              @click="bulk = true"
            >
              {{ $t('treatments.modeMany') }}
            </button>
          </div>
        </div>

        <!-- Cow selector -->
        <div v-if="!bulk" class="form-group">
          <label>{{ animalLabel }} *</label>
          <AnimalSearchDropdown
            v-model="form.animal_id"
            :placeholder="$t('treatments.cowPlaceholder', { animal: animalLabel })"
            :error="errors.animal_id"
          />
        </div>

        <!-- Group picker (bulk mode) -->
        <div v-else class="form-group">
          <label>{{ $t('treatments.chooseAnimals') }} *</label>
          <AnimalGroupPicker v-model="selectedIds" />
          <span v-if="errors.animals" class="field-error">{{ errors.animals }}</span>
        </div>

        <!-- Medications list (one row per medication) -->
        <div class="form-group">
          <label>{{ $t('treatments.medications') }} *</label>

          <div v-for="(item, index) in form.medications" :key="index" class="med-row">
            <div class="med-row-inputs">
              <select
                v-model="item.medication_id"
                class="form-input med-select"
                @focus="item._prevMedId = item.medication_id"
                @change="onMedChange(index, item._prevMedId, $event)"
              >
                <option value="">{{ $t('treatments.selectMedication') }}</option>
                <option v-for="med in medications" :key="med.id" :value="med.id">
                  {{ med.name }}{{ med.active_ingredient ? ` (${med.active_ingredient})` : '' }}
                </option>
                <option v-if="canAddMedication" :value="ADD_NEW_MED">
                  + {{ $t('treatments.addNewMedication') }}
                </option>
              </select>
              <div class="dosage-with-unit">
                <input
                  v-model="item.dosage"
                  type="number"
                  min="0"
                  step="any"
                  class="form-input dosage-input"
                  :placeholder="$t('treatments.dosagePlaceholder')"
                />
                <span v-if="item.unit" class="dosage-unit">{{ item.unit }}</span>
              </div>
            </div>
            <button
              v-if="form.medications.length > 1"
              type="button"
              class="btn-remove-med"
              :aria-label="$t('treatments.removeMedication')"
              @click="removeMed(index)"
            >
              ×
            </button>
          </div>

          <button type="button" class="btn-add-med" @click="addMed">
            + {{ $t('treatments.addMedication') }}
          </button>

          <span v-if="errors.medications" class="field-error">{{ errors.medications }}</span>
        </div>

        <!-- Treatment date -->
        <div class="form-group">
          <label for="treatment-date">{{ $t('treatments.treatmentDate') }} *</label>
          <DateTimeInput id="treatment-date" v-model="form.treatment_date" required />
        </div>

        <!-- Withdrawal preview — reactive, reflects worst-case across all selected medications -->
        <div
          v-if="anyMedSelected"
          class="withdrawal-preview"
          :class="{ 'has-withdrawal': hasWithdrawal }"
        >
          <div class="preview-icon">
            <AppIcon v-if="hasWithdrawal" name="alert-triangle" :size="22" />
            <AppIcon v-else name="check-circle" :size="22" />
          </div>
          <div class="preview-text">
            <template v-if="hasWithdrawal">
              <strong>{{ $t('treatments.withdrawalWarning') }}</strong>
              <div v-if="previewMilkEnd" class="preview-date">
                <AppIcon name="droplets" :size="14" />
                {{ $t('treatments.milkClear') }}:
                <span class="mono">{{ formatDateTime(previewMilkEnd) }}</span>
              </div>
              <div v-if="previewMeatEnd" class="preview-date">
                <AppIcon name="utensils" :size="14" />
                {{ $t('treatments.meatClear') }}:
                <span class="mono">{{ formatDateTime(previewMeatEnd) }}</span>
              </div>
            </template>
            <template v-else>
              {{ $t('treatments.noWithdrawal') }}
            </template>
          </div>
        </div>

        <!-- Cost (per visit, not per medication) -->
        <div class="form-group">
          <label for="cost">{{
            bulk
              ? form.cost === '' || form.cost === null
                ? $t('treatments.bulkCostNoTotal', { n: selectedIds.length })
                : $t('treatments.bulkCost', { n: selectedIds.length, each: eachCost })
              : $t('treatments.cost')
          }}</label>
          <input
            id="cost"
            v-model.number="form.cost"
            type="number"
            min="0"
            step="0.01"
            class="form-input"
            placeholder="0.00"
          />
        </div>

        <!-- Vet visit -->
        <div class="form-group">
          <label class="checkbox-label">
            <input v-model="form.is_vet_visit" type="checkbox" />
            {{ $t('treatments.isVetVisit') }}
          </label>
        </div>

        <div v-if="form.is_vet_visit" class="form-group">
          <label for="vet-name">{{ $t('treatments.vetName') }}</label>
          <input
            id="vet-name"
            v-model="form.vet_name"
            class="form-input"
            :placeholder="$t('treatments.vetNamePlaceholder')"
          />
        </div>

        <!-- Link to health issue (optional, shown when cow is selected) -->
        <div v-if="!bulk && form.animal_id && openIssues.length" class="form-group">
          <label for="health-issue">{{ $t('healthIssues.linkIssue') }}</label>
          <select id="health-issue" v-model="form.health_issue_id" class="form-input">
            <option value="">{{ $t('healthIssues.noLinkIssue') }}</option>
            <option v-for="issue in openIssues" :key="issue.id" :value="issue.id">
              {{
                (issue.issue_types || [])
                  .map((c) => issueTypesStore.getByCode(c)?.emoji || '')
                  .join(' ')
              }}
              {{
                (issue.issue_types || [])
                  .map((c) => issueTypesStore.getByCode(c)?.name || c)
                  .join(' + ')
              }}
              — {{ formatDate(issue.observed_at) }}
            </option>
          </select>
        </div>

        <!-- Notes -->
        <div class="form-group">
          <label for="notes">{{ $t('common.notes') }}</label>
          <textarea
            id="notes"
            v-model="form.notes"
            class="form-input"
            rows="2"
            :placeholder="$t('treatments.notesPlaceholder')"
          />
        </div>

        <p v-if="submitError" class="form-error">{{ submitError }}</p>

        <button type="submit" class="btn-primary btn-full" :disabled="submitting">
          {{ submitting ? $t('common.saving') : $t('treatments.logTreatment') }}
        </button>
      </form>
    </div>

    <!-- Outside the form: its own <form> must not nest in the treatment form -->
    <MedicationQuickAddDialog
      :show="quickAddRow !== null"
      @saved="onMedicationAdded"
      @cancel="closeQuickAdd"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, nextTick } from 'vue'
import { maxWithdrawalDates } from '../utils/withdrawal'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useMedicationsStore } from '../stores/medications'
import { useTreatmentsStore } from '../stores/treatments'
import { useHealthIssuesStore } from '../stores/healthIssues'
import { useIssueTypesStore } from '../stores/issueTypes'
import { formatDate, formatDateTime } from '../utils/format'
import AppHeader from '../components/organisms/AppHeader.vue'
import AnimalSearchDropdown from '../components/molecules/AnimalSearchDropdown.vue'
import AnimalGroupPicker from '../components/organisms/AnimalGroupPicker.vue'
import AppIcon from '../components/atoms/AppIcon.vue'
import DateTimeInput from '../components/molecules/DateTimeInput.vue'
import MedicationQuickAddDialog from '../components/molecules/MedicationQuickAddDialog.vue'
import { useAuthStore } from '../stores/auth'
import { extractApiError, resolveError } from '../utils/apiError'
import { useSpeciesTerms } from '../composables/useSpeciesTerms'
import { useToast } from '../composables/useToast'
import { splitCost } from '../utils/splitCost'

const { t } = useI18n()
const { singular: animalLabel } = useSpeciesTerms()
const { show: showToast } = useToast()
const route = useRoute()
const router = useRouter()
const medicationsStore = useMedicationsStore()
const treatmentsStore = useTreatmentsStore()
const healthIssuesStore = useHealthIssuesStore()
const issueTypesStore = useIssueTypesStore()
const authStore = useAuthStore()

const medications = computed(() => medicationsStore.medications)

// "+ New medication" option in each row: opens the quick-add dialog for that row
const ADD_NEW_MED = '__add_new__'
const canAddMedication = computed(() => authStore.hasPermission('can_manage_medications'))
const quickAddRow = ref<number | null>(null)
let quickAddSelect: HTMLSelectElement | null = null

function closeQuickAdd() {
  quickAddRow.value = null
  // Back to the select that opened it (keyboard users land where they were)
  const select = quickAddSelect
  quickAddSelect = null
  nextTick(() => select?.focus())
}

const prefillAnimalId = (route.query.animal_id || route.query.cow_id || '') as string
const prefillHealthIssueId = route.query.health_issue_id || ''
const backRoute = prefillAnimalId ? `/animals/${prefillAnimalId}` : '/'

type MedRow = { medication_id: string; dosage: string; unit: string; _prevMedId?: string }

const form = ref({
  animal_id: prefillAnimalId,
  health_issue_id: prefillHealthIssueId,
  medications: [{ medication_id: '', dosage: '', unit: '' }] as MedRow[],
  treatment_date: localNow(),
  cost: '',
  is_vet_visit: false,
  vet_name: '',
  notes: '',
})

// Fetch open/treating issues for the prefilled animal immediately (before the watch runs)
if (prefillAnimalId) healthIssuesStore.fetchByAnimal(prefillAnimalId)

// Reset health_issue_id only when the user manually changes the animal
watch(
  () => form.value.animal_id,
  (animalId) => {
    form.value.health_issue_id = ''
    if (animalId) healthIssuesStore.fetchByAnimal(animalId)
  }
)

const openIssues = computed(() => {
  if (!form.value.animal_id) return []
  return healthIssuesStore
    .getAnimalIssues(form.value.animal_id)
    .filter((i) => i.status === 'open' || i.status === 'treating')
})

// "Many animals" mode: treat a group in one save
const MAX_BATCH = 500
const bulk = ref(false)
const selectedIds = ref<string[]>([])
// Cost per animal for the label (the first animal may carry one extra cent)
const eachCost = computed(() => {
  const total = form.value.cost === '' ? 0 : Number(form.value.cost)
  const n = selectedIds.value.length
  if (!n || Number.isNaN(total)) return '0.00'
  return Number(splitCost(total, n).at(-1) ?? 0).toFixed(2)
})

const errors = ref<Record<string, string>>({})
const submitting = ref(false)
const submitError = ref('')

// Clear server error when the user edits the form
watch(
  form,
  () => {
    submitError.value = ''
  },
  { deep: true }
)

const anyMedSelected = computed(() => form.value.medications.some((m) => m.medication_id !== ''))

// Shared helper: latest withdrawal end-date across all selected medications for a given field
// Same rules as the server (hours + days for both milk and meat)
const previewDates = computed(() => {
  if (!form.value.treatment_date) return { milk: null, meat: null }
  const meds = form.value.medications
    .map((item) => medications.value.find((m) => m.id === item.medication_id))
    .filter(Boolean)
  return maxWithdrawalDates(form.value.treatment_date, meds)
})
const previewMilkEnd = computed(() => previewDates.value.milk)
const previewMeatEnd = computed(() => previewDates.value.meat)
const hasWithdrawal = computed(() => previewMilkEnd.value !== null || previewMeatEnd.value !== null)

onMounted(() => {
  medicationsStore.fetchAll()
  if (!issueTypesStore.hasData) issueTypesStore.fetchAll()
})

function localNow() {
  const d = new Date()
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset())
  return d.toISOString().slice(0, 16)
}

function addMed() {
  form.value.medications.push({ medication_id: '', dosage: '', unit: '' })
}

function removeMed(index) {
  form.value.medications.splice(index, 1)
}

function onMedChange(index, prevMedId, event?: Event) {
  const item = form.value.medications[index]
  if (item.medication_id === ADD_NEW_MED) {
    // Keep the row's previous choice until a medication is actually saved.
    // v-model skips re-syncing a select during its own change event, so reset the DOM too.
    item.medication_id = prevMedId || ''
    if (event?.target) {
      quickAddSelect = event.target as HTMLSelectElement
      quickAddSelect.value = item.medication_id
    }
    quickAddRow.value = index
    return
  }
  item._prevMedId = item.medication_id
  const med = medications.value.find((m) => m.id === item.medication_id)
  // Always sync unit from selected medication (clear if none selected)
  item.unit = med?.unit || ''
  if (!med) {
    item.dosage = ''
    return
  }
  // Auto-fill default dosage: always fill if empty, or if current value matches
  // the previous medication's default (i.e. it was auto-filled, not hand-edited)
  if (med.default_dosage) {
    const numeric = parseFloat(String(med.default_dosage))
    if (isNaN(numeric)) return
    const prevMed = prevMedId ? medications.value.find((m) => m.id === prevMedId) : null
    const prevDefault = prevMed?.default_dosage ? parseFloat(String(prevMed.default_dosage)) : null
    const currentDosage = item.dosage ? parseFloat(item.dosage) : null
    if (!item.dosage || currentDosage === prevDefault) {
      item.dosage = String(numeric)
    }
  }
}

function onMedicationAdded(medication) {
  const index = quickAddRow.value
  closeQuickAdd()
  if (index === null || !form.value.medications[index]) return
  const item = form.value.medications[index]
  const prevMedId = item.medication_id
  item.medication_id = medication.id
  onMedChange(index, prevMedId)
}

async function submit() {
  errors.value = {}
  submitError.value = ''

  // Validate animal(s) are selected
  const cowId = form.value.animal_id?.toString().trim() || ''
  if (bulk.value) {
    if (!selectedIds.value.length) errors.value.animals = t('common.required')
    else if (selectedIds.value.length > MAX_BATCH)
      errors.value.animals = t('treatments.bulkTooMany', { max: MAX_BATCH })
  } else if (!cowId) {
    errors.value.animal_id = t('common.required')
  }

  // Filter to only medications with a valid medication_id (truthy and not just whitespace)
  const validMeds = form.value.medications.filter((m) => {
    const medId = m.medication_id?.toString().trim()
    return medId && medId !== ''
  })
  if (!validMeds.length) {
    errors.value.medications = t('common.required')
  }

  if (Object.keys(errors.value).length) return

  submitting.value = true
  if (bulk.value) {
    await submitBulk(validMeds)
    return
  }
  const payload = {
    animal_id: cowId,
    health_issue_id: form.value.health_issue_id || null,
    medications: validMeds.map((m) => ({
      medication_id: m.medication_id.toString().trim(),
      dosage: m.dosage?.toString().trim() || null,
    })),
    treatment_date: new Date(form.value.treatment_date).toISOString(),
    cost: form.value.cost !== '' ? form.value.cost : null,
    is_vet_visit: form.value.is_vet_visit,
    vet_name: form.value.vet_name || null,
    notes: form.value.notes || null,
  }
  try {
    await treatmentsStore.create(payload)
    router.replace(backRoute)
  } catch (err) {
    submitError.value = resolveError(extractApiError(err), t)
  } finally {
    submitting.value = false
  }
}

async function submitBulk(validMeds: MedRow[]) {
  try {
    const { batchId, count, queued } = await treatmentsStore.createBatch({
      animal_ids: [...selectedIds.value],
      medications: validMeds.map((m) => ({
        medication_id: m.medication_id.toString().trim(),
        dosage: m.dosage?.toString().trim() || null,
      })),
      treatment_date: new Date(form.value.treatment_date).toISOString(),
      total_cost: form.value.cost !== '' ? Number(form.value.cost) : null,
      is_vet_visit: form.value.is_vet_visit,
      vet_name: form.value.vet_name || null,
      notes: form.value.notes || null,
    })
    // Undo is for admins only (deleting a treatment is an admin action)
    showToast(
      t(queued ? 'treatments.bulkSavedOffline' : 'treatments.bulkSaved', { n: count }),
      'success',
      authStore.isAdmin ? 12000 : 4000,
      authStore.isAdmin ? { label: t('treatments.undo'), onClick: () => undoBatch(batchId) } : null
    )
    router.replace(backRoute)
  } catch (err) {
    submitError.value = resolveError(extractApiError(err), t)
  } finally {
    submitting.value = false
  }
}

async function undoBatch(batchId: string) {
  try {
    await treatmentsStore.removeBatch(batchId)
    showToast(t('treatments.bulkUndone'), 'success')
  } catch (err) {
    showToast(resolveError(extractApiError(err), t), 'error')
  }
}
</script>

<style scoped>
.content {
  padding: 80px 16px 100px;
  max-width: 540px;
  margin: 0 auto;
}

.field-error {
  color: var(--danger);
  font-size: 0.8rem;
  margin-top: 4px;
  display: block;
}

/* Medication rows */
.med-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.med-row-inputs {
  display: grid;
  grid-template-columns: 1fr 120px;
  gap: 8px;
  flex: 1;
}

.dosage-with-unit {
  display: flex;
  align-items: center;
  gap: 6px;
}

.dosage-with-unit .form-input {
  flex: 1;
  min-width: 0;
}

.dosage-unit {
  font-size: 0.85rem;
  color: var(--text-muted);
  white-space: nowrap;
  flex-shrink: 0;
}

.btn-remove-med {
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  border: none;
  border-radius: 50%;
  background: var(--danger-light);
  color: var(--danger);
  font-size: 1.2rem;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}

.btn-add-med {
  background: none;
  border: 1.5px dashed var(--border);
  border-radius: var(--radius-sm);
  color: var(--primary);
  font-size: 0.9rem;
  font-weight: 600;
  padding: 8px 14px;
  cursor: pointer;
  width: 100%;
  margin-top: 2px;
  transition:
    border-color 0.15s,
    background 0.15s;
}

.btn-add-med:hover {
  border-color: var(--primary);
  background: var(--success-light);
}

/* Withdrawal preview */
.withdrawal-preview {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 14px 16px;
  border-radius: var(--radius);
  margin-bottom: 4px;
  background: var(--success-light);
  border: 1.5px solid #a5d6a7;
}

.withdrawal-preview.has-withdrawal {
  background: var(--danger-light);
  border-color: #ef9a9a;
}

.preview-icon {
  flex-shrink: 0;
  display: flex;
  align-items: center;
}

.preview-text {
  font-size: 0.9rem;
  line-height: 1.5;
}

.preview-text strong {
  display: block;
  margin-bottom: 4px;
  color: var(--danger);
}

.preview-date {
  margin-top: 2px;
  display: flex;
  align-items: center;
  gap: 4px;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.95rem;
  cursor: pointer;
}

.checkbox-label input {
  width: 18px;
  height: 18px;
  accent-color: var(--primary);
}

.btn-full {
  width: 100%;
  padding: 16px;
  font-size: 1rem;
  margin-top: 8px;
}
.mode-toggle {
  margin-bottom: 24px;
}
</style>
