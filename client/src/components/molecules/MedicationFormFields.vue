<script lang="ts">
// Shared by the admin medication screen and the quick-add dialog in the
// treatment form, so both build the same payload.
export interface MedicationForm {
  name: string
  active_ingredient: string
  withdrawal_milk_hours: number
  withdrawal_milk_days: number
  withdrawal_meat_hours: number
  withdrawal_meat_days: number
  default_dosage: number | string | null
  unit: string
  notes: string
  is_active: boolean
}

export function emptyMedicationForm(): MedicationForm {
  return {
    name: '',
    active_ingredient: '',
    withdrawal_milk_hours: 0,
    withdrawal_milk_days: 0,
    withdrawal_meat_hours: 0,
    withdrawal_meat_days: 0,
    default_dosage: null,
    unit: '',
    notes: '',
    is_active: true,
  }
}

/** Form → API body: empty optional text becomes null. */
export function toMedicationPayload(form: MedicationForm) {
  return {
    name: form.name,
    active_ingredient: form.active_ingredient || null,
    withdrawal_milk_hours: form.withdrawal_milk_hours,
    withdrawal_milk_days: form.withdrawal_milk_days,
    withdrawal_meat_hours: form.withdrawal_meat_hours,
    withdrawal_meat_days: form.withdrawal_meat_days,
    default_dosage:
      form.default_dosage != null && form.default_dosage !== '' ? form.default_dosage : null,
    unit: form.unit || null,
    notes: form.notes || null,
    is_active: form.is_active ?? true,
  }
}
</script>

<script setup lang="ts">
defineProps({
  /** Prefix for element ids, so two forms can share a page. */
  idPrefix: { type: String, default: '' },
  /** Editing a medicine: say that a withdrawal change reaches animals on it now. */
  showFollowHint: { type: Boolean, default: false },
})

const form = defineModel<MedicationForm>({ required: true })
</script>

<template>
  <div class="form-group">
    <label :for="`${idPrefix}med-name`">{{ $t('medications.name') }} *</label>
    <input
      :id="`${idPrefix}med-name`"
      v-model="form.name"
      class="form-input"
      required
      maxlength="100"
      :placeholder="$t('medications.namePlaceholder')"
    />
  </div>

  <div class="form-group">
    <label :for="`${idPrefix}med-ingredient`">{{ $t('medications.activeIngredient') }}</label>
    <input
      :id="`${idPrefix}med-ingredient`"
      v-model="form.active_ingredient"
      class="form-input"
      maxlength="100"
      :placeholder="$t('medications.activeIngredientPlaceholder')"
    />
  </div>

  <div class="form-group">
    <label>{{ $t('medications.withdrawalMilk') }} *</label>
    <div class="withdrawal-inputs">
      <div class="input-unit">
        <input
          :id="`${idPrefix}milk-hours`"
          v-model.number="form.withdrawal_milk_hours"
          type="number"
          min="0"
          class="form-input"
          required
        />
        <span class="unit-label">{{ $t('medications.hours') }}</span>
      </div>
      <div class="input-unit">
        <input
          :id="`${idPrefix}milk-days`"
          v-model.number="form.withdrawal_milk_days"
          type="number"
          min="0"
          class="form-input"
          required
        />
        <span class="unit-label">{{ $t('medications.days') }}</span>
      </div>
    </div>
  </div>

  <div class="form-group">
    <label>{{ $t('medications.withdrawalMeat') }} *</label>
    <div class="withdrawal-inputs">
      <div class="input-unit">
        <input
          :id="`${idPrefix}meat-hours`"
          v-model.number="form.withdrawal_meat_hours"
          type="number"
          min="0"
          class="form-input"
          required
        />
        <span class="unit-label">{{ $t('medications.hours') }}</span>
      </div>
      <div class="input-unit">
        <input
          :id="`${idPrefix}meat-days`"
          v-model.number="form.withdrawal_meat_days"
          type="number"
          min="0"
          class="form-input"
          required
        />
        <span class="unit-label">{{ $t('medications.days') }}</span>
      </div>
    </div>
  </div>

  <p v-if="showFollowHint" class="withdrawal-follow-hint">
    {{ $t('medications.withdrawalHint') }}
  </p>

  <div class="form-row">
    <div class="form-group">
      <label :for="`${idPrefix}med-dosage`">{{ $t('medications.defaultDosage') }}</label>
      <div class="input-unit">
        <input
          :id="`${idPrefix}med-dosage`"
          v-model.number="form.default_dosage"
          type="number"
          min="0"
          step="any"
          class="form-input"
          placeholder="0"
        />
        <span v-if="form.unit" class="unit-label">{{ form.unit }}</span>
      </div>
    </div>
    <div class="form-group">
      <label :for="`${idPrefix}med-unit`">{{ $t('medications.unit') }}</label>
      <input
        :id="`${idPrefix}med-unit`"
        v-model="form.unit"
        class="form-input"
        maxlength="20"
        placeholder="e.g. ml, mg"
      />
    </div>
  </div>

  <div class="form-group">
    <label :for="`${idPrefix}med-notes`">{{ $t('common.notes') }}</label>
    <textarea :id="`${idPrefix}med-notes`" v-model="form.notes" class="form-input" rows="2" />
  </div>
</template>

<style scoped>
.withdrawal-follow-hint {
  margin: -4px 0 16px;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.form-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.withdrawal-inputs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.input-unit {
  display: flex;
  align-items: center;
  gap: 8px;
}

.input-unit .form-input {
  flex: 1;
}

.unit-label {
  font-size: 0.85rem;
  color: var(--text-muted);
  white-space: nowrap;
}
</style>
