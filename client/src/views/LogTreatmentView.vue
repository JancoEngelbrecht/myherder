<template>
  <div class="page">
    <AppHeader :title="title" show-back :back-to="backRoute" />

    <div class="content">
      <div v-if="loadingRecord" class="center-spinner"><div class="spinner" /></div>
      <p v-else-if="loadError" class="form-error">{{ loadError }}</p>
      <form v-else @submit.prevent="submit">
        <!-- Editing: the animal (or the group's animals) can't change -->
        <div v-if="editMode" class="form-group">
          <label>{{ groupEdit ? $t('treatments.chooseAnimals') : animalLabel }}</label>
          <div class="cow-readonly">
            <span class="mono">{{ editAnimalText }}</span>
          </div>
        </div>

        <!-- One animal / many animals -->
        <div v-if="!editMode" class="form-group mode-toggle">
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
        <div v-if="!editMode && !bulk" class="form-group">
          <label>{{ animalLabel }} *</label>
          <AnimalSearchDropdown
            v-model="form.animal_id"
            :placeholder="$t('treatments.cowPlaceholder', { animal: animalLabel })"
            :error="errors.animal_id"
          />
        </div>

        <!-- Group picker (bulk mode) -->
        <div v-else-if="!editMode" class="form-group">
          <label>{{ $t('treatments.chooseAnimals') }} *</label>
          <AnimalGroupPicker v-model="selectedIds" />
          <span v-if="errors.animals" class="field-error">{{ errors.animals }}</span>
        </div>

        <TreatmentFormFields
          ref="fieldsRef"
          v-model="form"
          :medications="medications"
          :can-add-medication="canAddMedication"
          :cost-label="costLabel"
          :meds-error="errors.medications"
          @add-medication="openQuickAdd"
        >
          <template #before-notes>
            <!-- Link to health issue (optional, shown when cow is selected) -->
            <div
              v-if="!bulk && !groupEdit && form.animal_id && openIssues.length"
              class="form-group"
            >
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
          </template>
        </TreatmentFormFields>

        <p v-if="submitError" class="form-error">{{ submitError }}</p>

        <button type="submit" class="btn-primary btn-full" :disabled="submitting">
          {{
            submitting
              ? $t('common.saving')
              : editMode
                ? $t('common.save')
                : $t('treatments.logTreatment')
          }}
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
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useMedicationsStore } from '../stores/medications'
import { useTreatmentsStore } from '../stores/treatments'
import { useHealthIssuesStore } from '../stores/healthIssues'
import { useIssueTypesStore } from '../stores/issueTypes'
import { formatDate } from '../utils/format'
import AppHeader from '../components/organisms/AppHeader.vue'
import AnimalSearchDropdown from '../components/molecules/AnimalSearchDropdown.vue'
import AnimalGroupPicker from '../components/organisms/AnimalGroupPicker.vue'
import TreatmentFormFields from '../components/molecules/TreatmentFormFields.vue'
import type { MedRow } from '../components/molecules/TreatmentFormFields.vue'
import MedicationQuickAddDialog from '../components/molecules/MedicationQuickAddDialog.vue'
import { useAuthStore } from '../stores/auth'
import { extractApiError, resolveError } from '../utils/apiError'
import { useSpeciesTerms } from '../composables/useSpeciesTerms'
import { useToast } from '../composables/useToast'
import { splitCost } from '../utils/splitCost'
import { changedTreatmentFields, formFromTreatment } from '../utils/treatmentEdit'
import type { EditForm } from '../utils/treatmentEdit'
import { NotOnPhoneError } from '../utils/phoneRead'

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
const canAddMedication = computed(() => authStore.hasPermission('can_manage_medications'))
const quickAddRow = ref<number | null>(null)
let quickAddSelect: HTMLSelectElement | null = null
const fieldsRef = ref<InstanceType<typeof TreatmentFormFields> | null>(null)

function openQuickAdd(index: number, select: HTMLSelectElement | null) {
  quickAddSelect = select
  quickAddRow.value = index
}

function closeQuickAdd() {
  quickAddRow.value = null
  // Back to the select that opened it (keyboard users land where they were)
  const select = quickAddSelect
  quickAddSelect = null
  nextTick(() => select?.focus())
}

// Edit one treatment (/treatments/:id/edit) or its whole group (?group=1) — Phase 28
const editId = route.params.id ? String(route.params.id) : ''
const editMode = !!editId
const groupEdit = editMode && route.query.group === '1'
const title = computed(() =>
  groupEdit
    ? t('treatments.editGroupTitle')
    : editMode
      ? t('treatments.editTitle')
      : t('treatments.logTitle')
)

const prefillAnimalId = (route.query.animal_id || route.query.cow_id || '') as string
const prefillHealthIssueId = route.query.health_issue_id || ''
const backRoute = editMode
  ? `/treatments/${editId}`
  : prefillAnimalId
    ? `/animals/${prefillAnimalId}`
    : '/'

const form = ref({
  animal_id: prefillAnimalId,
  health_issue_id: prefillHealthIssueId,
  medications: [{ medication_id: '', dosage: '', unit: '' }] as MedRow[],
  treatment_date: localNow(),
  cost: '' as number | string | null,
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
    // Editing: the animal was filled in from the record and can't change
    if (!editMode) form.value.health_issue_id = ''
    if (animalId) healthIssuesStore.fetchByAnimal(animalId)
  }
)

const openIssues = computed(() => {
  if (!form.value.animal_id) return []
  return healthIssuesStore.getAnimalIssues(form.value.animal_id).filter(
    (i) =>
      i.status === 'open' ||
      i.status === 'treating' ||
      // The issue an edited treatment is linked to stays choosable, resolved or not
      (editMode && i.id === loaded?.health_issue_id)
  )
})

// "Many animals" mode: treat a group in one save
const MAX_BATCH = 500
const bulk = ref(false)
const selectedIds = ref<string[]>([])
// Animals in the group: picked (log) or the batch's (group edit)
const groupSize = computed(() => (groupEdit ? batchSize.value : selectedIds.value.length))
// Cost per animal for the label (the first animal may carry one extra cent)
const eachCost = computed(() => {
  const total = form.value.cost === '' ? 0 : Number(form.value.cost)
  const n = groupSize.value
  if (!n || Number.isNaN(total)) return '0.00'
  return Number(splitCost(total, n).at(-1) ?? 0).toFixed(2)
})

const costLabel = computed(() =>
  bulk.value || groupEdit
    ? form.value.cost === '' || form.value.cost === null
      ? t('treatments.bulkCostNoTotal', { n: groupSize.value })
      : t('treatments.bulkCost', { n: groupSize.value, each: eachCost.value })
    : t('treatments.cost')
)

// ── Edit mode ──
const loadingRecord = ref(editMode)
const loadError = ref('')
const editAnimalText = ref('')
const batchId = ref('')
const batchSize = ref(0)
// The form as loaded: an edit sends only the fields that differ from it
let loaded: EditForm | null = null

async function loadRecord() {
  try {
    const row = await treatmentsStore.fetchOne(editId)
    if (!row) throw new Error('no treatment')
    const start = formFromTreatment(row, medications.value)
    if (groupEdit) {
      if (!row.batch_id) throw new Error('not a group')
      batchId.value = row.batch_id
      const rows = await treatmentsStore.rowsOfBatch(row.batch_id)
      batchSize.value = Math.max(rows.length, Number(row.batch_size) || 0)
      editAnimalText.value = t('treatments.groupAnimals', { n: batchSize.value }, batchSize.value)
      // The total is only known when the device has every row of the group
      const costs = rows.map((r) => (r.cost == null || r.cost === '' ? null : Number(r.cost)))
      start.cost =
        rows.length === batchSize.value && costs.some((c) => c !== null)
          ? Math.round(costs.reduce((sum, c) => sum + (c ?? 0), 0) * 100) / 100
          : ''
      start.health_issue_id = ''
    } else {
      editAnimalText.value = row.tag_number
        ? `${row.tag_number}${row.animal_name ? ` · ${row.animal_name}` : ''}`
        : row.animal_id
    }
    loaded = JSON.parse(JSON.stringify(start))
    form.value = { ...form.value, animal_id: row.animal_id, ...start }
    if (!groupEdit) healthIssuesStore.fetchByAnimal(row.animal_id)
  } catch (err) {
    loadError.value =
      err instanceof NotOnPhoneError ? t('common.notOnPhoneYet') : t('common.errorLoading')
  } finally {
    loadingRecord.value = false
  }
}

async function submitEdit() {
  const changes = changedTreatmentFields(loaded!, form.value as EditForm, { group: groupEdit })
  try {
    let discarded = 0
    if (Object.keys(changes).length) {
      const saved = groupEdit
        ? await treatmentsStore.updateBatch(batchId.value, changes)
        : await treatmentsStore.update(editId, changes)
      discarded = saved.discardedMilk.length
    }
    // The detail says how much recorded milk the longer withdrawal marked discarded
    router.replace(
      discarded ? { path: backRoute, query: { discarded: String(discarded) } } : backRoute
    )
  } catch (err) {
    submitError.value =
      (err as any)?.response?.data?.code === 'ANIMAL_LOCKED'
        ? t('errors.animalLocked')
        : resolveError(extractApiError(err), t)
  } finally {
    submitting.value = false
  }
}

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

onMounted(async () => {
  medicationsStore.fetchAll()
  if (!issueTypesStore.hasData) issueTypesStore.fetchAll()
  if (editMode) await loadRecord()
})

function localNow() {
  const d = new Date()
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset())
  return d.toISOString().slice(0, 16)
}

function onMedicationAdded(medication) {
  const index = quickAddRow.value
  closeQuickAdd()
  if (index === null) return
  fieldsRef.value?.pickMedication(index, medication.id)
}

async function submit() {
  errors.value = {}
  submitError.value = ''

  // Validate animal(s) are selected
  const cowId = form.value.animal_id?.toString().trim() || ''
  if (editMode) {
    // The animal(s) come from the record
  } else if (bulk.value) {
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
  if (editMode) {
    await submitEdit()
    return
  }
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

.center-spinner {
  display: flex;
  justify-content: center;
  padding: 40px 0;
}

.cow-readonly {
  padding: 0.65rem 0.85rem;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.95rem;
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
