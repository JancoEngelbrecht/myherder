<script setup lang="ts">
// Date + time field: the date always reads dd/mm/yyyy (DateInput), the time is a
// native time input. v-model is the local 'YYYY-MM-DDTHH:mm' string a native
// datetime-local input used ('' until both parts are usable).
import { ref, computed, watch, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import DateInput from './DateInput.vue'

const props = defineProps({
  modelValue: { type: String, default: '' },
  /** Earliest / latest allowed 'YYYY-MM-DDTHH:mm' */
  min: { type: String, default: '' },
  max: { type: String, default: '' },
  required: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  id: { type: String, default: undefined },
})

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const { t } = useI18n()

const LOCAL_DATETIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/

function split(value: string) {
  const match = LOCAL_DATETIME.exec(value || '')
  return match ? { date: match[1], time: match[2] } : { date: '', time: '' }
}

const datePart = ref(split(props.modelValue).date)
const timePart = ref(split(props.modelValue).time)
const timeInput = ref<HTMLInputElement | null>(null)

const minParts = computed(() => split(props.min))
const maxParts = computed(() => split(props.max))

/**
 * Time problems: missing while a date is set (the value would silently become ''),
 * or outside min/max on the boundary day (the date field checks the day itself).
 */
const timeError = computed(() => {
  if (!datePart.value) return ''
  if (!timePart.value) return t('common.required')
  const { date: maxDate, time: maxTime } = maxParts.value
  if (maxDate && datePart.value === maxDate && timePart.value > maxTime) {
    return t('dateInput.timeTooLate', { time: maxTime })
  }
  const { date: minDate, time: minTime } = minParts.value
  if (minDate && datePart.value === minDate && timePart.value < minTime) {
    return t('dateInput.timeTooEarly', { time: minTime })
  }
  return ''
})

// Keep a surrounding <form> from submitting a time outside the range
watchEffect(() => timeInput.value?.setCustomValidity(timeError.value), { flush: 'post' })

const combined = computed(() =>
  datePart.value && timePart.value && !timeError.value ? `${datePart.value}T${timePart.value}` : ''
)

let lastEmitted = props.modelValue

function emitCombined() {
  if (combined.value === lastEmitted) return
  lastEmitted = combined.value
  emit('update:modelValue', combined.value)
}

function onDate(value: string) {
  datePart.value = value
  // A date with no time yet: start the day at 00:00 (visible, easy to change)
  if (value && !timePart.value) timePart.value = '00:00'
  emitCombined()
}

function onTime(event: Event) {
  timePart.value = (event.target as HTMLInputElement).value
  emitCombined()
}

// Parent changed the value (prefill, reset): show it, unless it's what we sent
watch(
  () => props.modelValue,
  (value) => {
    if (value === lastEmitted) return
    lastEmitted = value
    if (!value) {
      // Parent cleared it; a half-typed date stays for the user to finish
      if (combined.value) {
        datePart.value = ''
        timePart.value = ''
      }
      return
    }
    const parts = split(value)
    datePart.value = parts.date
    timePart.value = parts.time
  }
)
</script>

<template>
  <div class="datetime-input">
    <div class="datetime-row">
      <DateInput
        :id="id"
        :model-value="datePart"
        class="datetime-date"
        :min="minParts.date"
        :max="maxParts.date"
        :required="required"
        :disabled="disabled"
        @update:model-value="onDate"
      />
      <input
        :id="id ? `${id}-time` : undefined"
        ref="timeInput"
        :value="timePart"
        type="time"
        class="form-input datetime-time"
        :required="required"
        :disabled="disabled"
        :aria-label="t('dateInput.time')"
        :aria-invalid="timeError ? 'true' : undefined"
        @input="onTime"
      />
    </div>
    <span v-if="timeError" class="datetime-error">{{ timeError }}</span>
  </div>
</template>

<style scoped>
.datetime-input {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.datetime-row {
  display: flex;
  gap: 8px;
  align-items: flex-start;
}

.datetime-date {
  flex: 1 1 auto;
  min-width: 0;
}

.datetime-time {
  flex: 0 0 auto;
  width: 120px;
  font-family: var(--font-mono);
}

.datetime-time[aria-invalid='true'] {
  border-color: var(--danger);
}

.datetime-error {
  font-size: 0.8rem;
  color: var(--danger);
}
</style>
