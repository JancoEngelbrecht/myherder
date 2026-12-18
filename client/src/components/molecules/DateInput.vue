<script setup lang="ts">
// Date field that always reads dd/mm/yyyy, whatever the phone's locale.
// v-model stays ISO 'YYYY-MM-DD' ('' while empty, incomplete or invalid).
import { ref, computed, watch, watchEffect, useAttrs, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '../atoms/AppIcon.vue'
import { toDisplayDate, parseDisplayDate, maskDisplayDate } from '../../utils/format'

// class/style size the whole field; other attributes (aria-label, data-*) go to the text input
defineOptions({ inheritAttrs: false })

const props = defineProps({
  modelValue: { type: String, default: '' },
  min: { type: String, default: '' },
  max: { type: String, default: '' },
  required: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  id: { type: String, default: undefined },
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  change: [value: string]
}>()

const { t } = useI18n()
const attrs = useAttrs()
const inputAttrs = computed(() => {
  const { class: _class, style: _style, ...rest } = attrs
  return rest
})

const text = ref(toDisplayDate(props.modelValue))
/** Shown on blur for incomplete text; immediately for a complete but bad date. */
const touched = ref(false)
const picker = ref<HTMLInputElement | null>(null)
const textInput = ref<HTMLInputElement | null>(null)
const errorId = `date-input-error-${useId()}`
/** The model changed while a date was being retyped, but no change event went out yet. */
let changePending = false
/** Last value this field put in the model. A parent that ignores '' (MilkRecordingView)
 *  keeps its prop, so compare with this, not the prop, or a retyped date is never sent. */
let lastEmitted = props.modelValue

type DateError = '' | 'incomplete' | 'invalid' | 'tooEarly' | 'tooLate' | 'required'

function check(value: string): { iso: string; error: DateError } {
  if (!value) return { iso: '', error: '' }
  const iso = parseDisplayDate(value)
  if (!iso) return { iso: '', error: value.length >= 10 ? 'invalid' : 'incomplete' }
  if (props.min && iso < props.min) return { iso: '', error: 'tooEarly' }
  if (props.max && iso > props.max) return { iso: '', error: 'tooLate' }
  return { iso, error: '' }
}

const state = computed<{ iso: string; error: DateError }>(() => {
  const result = check(text.value)
  // A required field left empty: say so (screens without a <form> get no browser message)
  if (!text.value && props.required && touched.value) return { iso: '', error: 'required' }
  // Incomplete text only counts as an error once the user has left the field
  if (result.error === 'incomplete') return { ...result, error: touched.value ? 'invalid' : '' }
  return result
})

function messageFor(error: DateError) {
  switch (error) {
    case 'incomplete':
    case 'invalid':
      return t('dateInput.invalid')
    case 'tooEarly':
      return t('dateInput.tooEarly', { date: toDisplayDate(props.min) })
    case 'tooLate':
      return t('dateInput.tooLate', { date: toDisplayDate(props.max) })
    case 'required':
      return t('common.required')
    default:
      return ''
  }
}

const errorMessage = computed(() => messageFor(state.value.error))

// Any text that isn't a usable date makes the field invalid for the browser, so a
// surrounding <form> won't submit (the model is '' then, and a save would drop the date)
watchEffect(() => textInput.value?.setCustomValidity(messageFor(check(text.value).error)), {
  flush: 'post',
})

// Parent changed the value (reset, prefill): show it, unless it's what we already hold
watch(
  () => props.modelValue,
  (value) => {
    lastEmitted = value
    if (value === check(text.value).iso) return
    text.value = toDisplayDate(value)
    touched.value = false
  }
)

function commit(iso: string) {
  if (iso === lastEmitted) return
  lastEmitted = iso
  emit('update:modelValue', iso)
  // Like a native date input: change only for a usable date or a cleared field,
  // not while a date is being retyped (filter screens refetch on change)
  if (iso || !text.value) {
    changePending = false
    emit('change', iso)
  } else {
    changePending = true
  }
}

function onInput(event: Event) {
  const el = event.target as HTMLInputElement
  // Deleting mid-date must not re-pad or reshape the rest ("12/05" minus "2" ≠ "01/05")
  const deleting = (event as InputEvent).inputType?.startsWith('delete') ?? false
  const pasted = deleting ? null : parseDisplayDate(el.value)
  const formatted = pasted ? toDisplayDate(pasted) : maskDisplayDate(el.value, { pad: !deleting })
  if (el.value !== formatted) {
    // Keep the caret after the same number of digits (rewriting the value moves it to the end)
    const caret = el.selectionStart ?? el.value.length
    const digitsBefore = el.value.slice(0, caret).replace(/\D/g, '').length
    const atEnd = caret >= el.value.length
    el.value = formatted
    if (!atEnd) {
      let pos = 0
      for (let seen = 0; pos < formatted.length && seen < digitsBefore; pos++) {
        if (/\d/.test(formatted[pos])) seen++
      }
      el.setSelectionRange(pos, pos)
    }
  }
  text.value = formatted
  commit(check(formatted).iso)
}

function onBlur() {
  touched.value = true
  // Left the field mid-retype: tell the screen the date is gone, so a filtered
  // list doesn't keep using a date its filter state no longer holds
  if (changePending) {
    changePending = false
    emit('change', props.modelValue)
  }
}

function onPick(event: Event) {
  const iso = (event.target as HTMLInputElement).value
  text.value = toDisplayDate(iso)
  touched.value = false
  commit(check(text.value).iso)
}

function openPicker() {
  const el = picker.value
  if (el && typeof el.showPicker === 'function') {
    try {
      el.showPicker()
      return
    } catch {
      // Not allowed here (e.g. inside a cross-origin frame): fall back to typing
    }
  }
  textInput.value?.focus()
}
</script>

<template>
  <div
    class="date-input-wrap"
    :class="[attrs.class, { 'has-error': !!state.error, disabled }]"
    :style="attrs.style as any"
  >
    <div class="date-input-field">
      <input
        v-bind="inputAttrs"
        :id="id"
        ref="textInput"
        :value="text"
        type="text"
        inputmode="numeric"
        autocomplete="off"
        class="form-input date-input-text"
        :placeholder="t('dateInput.placeholder')"
        :required="required"
        :disabled="disabled"
        :aria-invalid="state.error ? 'true' : undefined"
        :aria-describedby="errorMessage ? errorId : undefined"
        @input="onInput"
        @blur="onBlur"
        @invalid="touched = true"
      />
      <button
        type="button"
        class="date-input-btn"
        :aria-label="t('dateInput.openCalendar')"
        :disabled="disabled"
        @click="openPicker"
      >
        <AppIcon name="calendar" :size="18" />
      </button>
      <!-- Hidden native picker: only its calendar is used, never its text.
           On touch screens it lies over the button and takes the tap itself (see CSS) -->
      <input
        ref="picker"
        type="date"
        class="date-input-native"
        tabindex="-1"
        aria-hidden="true"
        :disabled="disabled"
        :value="state.iso"
        :min="min || undefined"
        :max="max || undefined"
        @change="onPick"
      />
    </div>
    <span v-if="errorMessage" :id="errorId" class="date-input-error">{{ errorMessage }}</span>
  </div>
</template>

<style scoped>
.date-input-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.date-input-field {
  position: relative;
  display: flex;
  align-items: center;
}

.date-input-text {
  width: 100%;
  padding-right: 40px;
  font-family: var(--font-mono);
}

.has-error .date-input-text {
  border-color: var(--danger);
}

.date-input-btn {
  position: absolute;
  top: 0;
  right: 2px;
  bottom: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  border: none;
  background: none;
  color: var(--text-muted);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.date-input-btn:hover:not(:disabled) {
  color: var(--primary);
}

.date-input-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

/* Sits under the button so the picker opens there; invisible and not clickable */
.date-input-native {
  position: absolute;
  right: 4px;
  bottom: 0;
  width: 36px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
  border: 0;
  padding: 0;
}

/* Phones: showPicker() can do nothing without an error (iOS Safari), so the button's
   script can't be trusted there. A tap on the real date input always opens the calendar. */
@media (pointer: coarse) {
  .date-input-native {
    top: 0;
    right: 0;
    width: 44px;
    min-width: 0;
    height: 100%;
    margin: 0;
    font-size: 16px; /* smaller makes iOS zoom in on focus */
    appearance: none;
    pointer-events: auto;
    cursor: pointer;
  }

  .date-input-native:disabled {
    pointer-events: none;
  }

  /* Chrome/Edge on touch laptops open the calendar only from this icon: fill the field with it */
  .date-input-native::-webkit-calendar-picker-indicator {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    padding: 0;
  }
}

.date-input-error {
  font-size: 0.8rem;
  color: var(--danger);
}
</style>
