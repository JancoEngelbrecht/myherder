<template>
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

    <span v-if="medsError" class="field-error">{{ medsError }}</span>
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
        <div v-if="previewDates.milk" class="preview-date">
          <AppIcon name="droplets" :size="14" />
          {{ $t('treatments.milkClear') }}:
          <span class="mono">{{ formatDateTime(previewDates.milk) }}</span>
        </div>
        <div v-if="previewDates.meat" class="preview-date">
          <AppIcon name="utensils" :size="14" />
          {{ $t('treatments.meatClear') }}:
          <span class="mono">{{ formatDateTime(previewDates.meat) }}</span>
        </div>
      </template>
      <template v-else>
        {{ $t('treatments.noWithdrawal') }}
      </template>
    </div>
  </div>

  <!-- Cost (per visit, not per medication) -->
  <div class="form-group">
    <label for="cost">{{ costLabel }}</label>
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

  <slot name="before-notes" />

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
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { maxWithdrawalDates } from '../../utils/withdrawal'
import { formatDateTime } from '../../utils/format'
import AppIcon from '../atoms/AppIcon.vue'
import DateTimeInput from './DateTimeInput.vue'

/** The fields a treatment form shares: log one, log a group, edit one, edit a group. */
export type MedRow = { medication_id: string; dosage: string; unit: string; _prevMedId?: string }
export type TreatmentForm = {
  medications: MedRow[]
  treatment_date: string
  cost: number | string | null
  is_vet_visit: boolean
  vet_name: string
  notes: string
}

const form = defineModel<TreatmentForm>({ required: true })
const props = defineProps<{
  medications: any[]
  canAddMedication?: boolean
  costLabel: string
  medsError?: string
}>()
// "+ New medication" chosen in a row: the page opens its quick-add dialog (outside the form)
const emit = defineEmits<{ 'add-medication': [index: number, select: HTMLSelectElement | null] }>()

const ADD_NEW_MED = '__add_new__'

const anyMedSelected = computed(() => form.value.medications.some((m) => m.medication_id !== ''))

// Latest withdrawal end across all selected medications; same rules as the server
const previewDates = computed(() => {
  if (!form.value.treatment_date) return { milk: null, meat: null }
  const meds = form.value.medications
    .map((item) => props.medications.find((m) => m.id === item.medication_id))
    .filter(Boolean)
  return maxWithdrawalDates(form.value.treatment_date, meds)
})
const hasWithdrawal = computed(
  () => previewDates.value.milk !== null || previewDates.value.meat !== null
)

function addMed() {
  form.value.medications.push({ medication_id: '', dosage: '', unit: '' })
}

function removeMed(index: number) {
  form.value.medications.splice(index, 1)
}

function onMedChange(index: number, prevMedId?: string, event?: Event) {
  const item = form.value.medications[index]
  if (item.medication_id === ADD_NEW_MED) {
    // Keep the row's previous choice until a medication is actually saved.
    // v-model skips re-syncing a select during its own change event, so reset the DOM too.
    item.medication_id = prevMedId || ''
    const select = (event?.target as HTMLSelectElement) ?? null
    if (select) select.value = item.medication_id
    emit('add-medication', index, select)
    return
  }
  item._prevMedId = item.medication_id
  const med = props.medications.find((m) => m.id === item.medication_id)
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
    const prevMed = prevMedId ? props.medications.find((m) => m.id === prevMedId) : null
    const prevDefault = prevMed?.default_dosage ? parseFloat(String(prevMed.default_dosage)) : null
    const currentDosage = item.dosage ? parseFloat(item.dosage) : null
    if (!item.dosage || currentDosage === prevDefault) {
      item.dosage = String(numeric)
    }
  }
}

/** A medication saved in the quick-add dialog goes into the row that asked for it. */
function pickMedication(index: number, medicationId: string) {
  const item = form.value.medications[index]
  if (!item) return
  const prevMedId = item.medication_id
  item.medication_id = medicationId
  onMedChange(index, prevMedId)
}

defineExpose({ pickMedication })
</script>

<style scoped>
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
</style>
