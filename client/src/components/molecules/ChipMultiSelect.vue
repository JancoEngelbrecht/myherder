<template>
  <div class="filter-chips filter-chips-wrap" role="group" :aria-label="ariaLabel">
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      class="chip"
      :class="{ active: modelValue.includes(option.value) }"
      :aria-pressed="modelValue.includes(option.value)"
      @click="toggle(option.value)"
    >
      {{ option.label }}
      <span v-if="option.count !== undefined" class="chip-count">{{ option.count }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
// One row of toggle chips; v-model is the array of ticked option values.
interface ChipOption {
  value: string
  label: string
  count?: number
}

const props = defineProps<{
  modelValue: string[]
  options: ChipOption[]
  ariaLabel?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

function toggle(value: string) {
  emit(
    'update:modelValue',
    props.modelValue.includes(value)
      ? props.modelValue.filter((v) => v !== value)
      : [...props.modelValue, value]
  )
}
</script>
