<template>
  <div class="milk-entry-card" :class="cardClass">
    <!-- Withdrawal banner -->
    <div v-if="onWithdrawal" class="withdrawal-banner">
      <span class="withdrawal-icon"><AppIcon name="alert-triangle" :size="16" /></span>
      <span>{{ t('milkRecording.withdrawalBanner', { date: formattedWithdrawalDate }) }}</span>
    </div>

    <!-- Calved recently (Phase 29): the app advises, the worker chooses. Withdrawal wins:
         that milk can never be used, so its banner shows alone. -->
    <div v-else-if="calfDay" class="calf-banner" data-calf-banner>
      <p class="calf-text">
        {{
          t('milkRecording.calfBanner', {
            date: formattedCalvedOn,
            day: calfDay,
            days: CALF_MILK_DAYS,
          })
        }}
      </p>
      <div class="calf-choice" role="group" :aria-label="t('milkRecording.calfChoice')">
        <button
          type="button"
          class="chip calf-chip"
          :class="{ active: milkUse === 'calf' }"
          :aria-pressed="milkUse === 'calf'"
          :disabled="readonly"
          data-use="calf"
          @click="chooseUse('calf')"
        >
          {{ t('milkRecording.useCalf') }}
        </button>
        <button
          type="button"
          class="chip calf-chip"
          :class="{ active: milkUse === 'used' }"
          :aria-pressed="milkUse === 'used'"
          :disabled="readonly"
          data-use="used"
          @click="chooseUse('used')"
        >
          {{ t('milkRecording.useUse') }}
        </button>
      </div>
    </div>

    <div class="card-body">
      <!-- Cow info -->
      <div class="cow-info">
        <span class="mono tag-number">{{ cow.tag_number }}</span>
        <span v-if="cow.name" class="cow-name">{{ cow.name }}</span>
      </div>

      <!-- Litres input + sync badge -->
      <div class="input-row">
        <div class="input-wrapper">
          <input
            ref="inputRef"
            type="number"
            class="form-input litres-input"
            :class="{ 'input-withdrawal': onWithdrawal }"
            min="0"
            max="999.99"
            step="0.5"
            placeholder="0.0"
            :disabled="readonly"
            @input="handleInput"
            @focus="onFocus"
            @blur="onBlur"
          />
          <span class="unit-label">L</span>
        </div>

        <span class="sync-badge" :class="statusClass">{{ statusLabel }}</span>
      </div>
    </div>

    <!-- Lab sample number (optional; saved together with the litres) -->
    <div class="sample-row">
      <label :for="sampleInputId" class="sample-label">{{ t('milkRecording.sampleNumber') }}</label>
      <input
        :id="sampleInputId"
        ref="sampleRef"
        type="text"
        class="form-input sample-input"
        :class="{ 'input-duplicate': duplicateSample }"
        maxlength="20"
        inputmode="text"
        autocapitalize="characters"
        autocomplete="off"
        spellcheck="false"
        :disabled="readonly"
        @input="handleSampleInput"
        @focus="sampleFocused = true"
        @blur="onSampleBlur"
      />
      <span v-if="duplicateSample" class="sample-note sample-warning">
        <AppIcon name="alert-triangle" :size="14" />
        {{ t('milkRecording.sampleDuplicate') }}
      </span>
      <span v-else-if="needsLitres" class="sample-note">{{
        t('milkRecording.sampleNeedsLitres')
      }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '../atoms/AppIcon.vue'
import { formatDate } from '../../utils/format'
import { CALF_MILK_DAYS } from '../../utils/calfMilk'

const { t } = useI18n()

const props = defineProps({
  cow: { type: Object, required: true },
  record: { type: Object, default: null },
  syncStatus: { type: String, default: 'idle' },
  onWithdrawal: { type: Boolean, default: false },
  withdrawalUntil: { type: String, default: null },
  // Shown but not editable (e.g. an old session offline)
  readonly: { type: Boolean, default: false },
  // Another cow in this session has the same sample number
  duplicateSample: { type: Boolean, default: false },
  // Calf milk (Phase 29): day 1..5 after calving of the session's date, else null
  calfDay: { type: Number, default: null },
  calvedOn: { type: String, default: null },
  // What the buttons show: the record's choice once saved, else the draft, else the advice
  milkUse: { type: String as () => 'calf' | 'used' | null, default: null },
})

const emit = defineEmits(['update', 'update-sample', 'update-use'])

function chooseUse(use: 'calf' | 'used') {
  if (props.readonly || use === props.milkUse) return
  emit('update-use', use)
}

const formattedCalvedOn = computed(() => (props.calvedOn ? formatDate(props.calvedOn) : ''))

const inputRef = ref(null)
const focused = ref(false)
const sampleRef = ref<HTMLInputElement | null>(null)
const sampleFocused = ref(false)
const sampleInputId = computed(() => `sample-${props.cow.id}`)

// A sample number without litres is not saved yet (no record exists without litres)
const needsLitres = computed(() => !!props.record?.sample_number && props.record?.litres == null)

// Same rule as the litres box: never overwrite what the user is typing
watch(
  () => props.record?.sample_number,
  (val) => {
    if (sampleFocused.value || !sampleRef.value) return
    sampleRef.value.value = val ?? ''
  }
)

function onSampleBlur() {
  sampleFocused.value = false
  if (sampleRef.value) sampleRef.value.value = props.record?.sample_number ?? ''
}

function handleSampleInput(event) {
  emit('update-sample', event.target.value)
}

// Sync the DOM input value from the record prop, but ONLY when the user
// is not actively editing. This prevents Vue's DOM patching from resetting
// the browser's number-input state and eating keystrokes.
watch(
  () => props.record?.litres,
  (val) => {
    if (focused.value || !inputRef.value) return
    inputRef.value.value = val != null ? val : ''
  },
  { immediate: false }
)

function onFocus() {
  focused.value = true
}

function onBlur() {
  focused.value = false
  // Sync from record on blur in case the API responded with a slightly different value
  if (inputRef.value) {
    const litres = props.record?.litres
    inputRef.value.value = litres != null ? litres : ''
  }
}

// Populate initial value when the component mounts with an existing record
onMounted(() => {
  if (inputRef.value && props.record) {
    inputRef.value.value = props.record.litres ?? ''
  }
  if (sampleRef.value && props.record?.sample_number) {
    sampleRef.value.value = props.record.sample_number
  }
})

const cardClass = computed(() => ({
  'card-withdrawal': props.onWithdrawal,
  'card-calf': !props.onWithdrawal && !!props.calfDay,
}))

const formattedWithdrawalDate = computed(() => {
  if (!props.withdrawalUntil) return ''
  return formatDate(props.withdrawalUntil)
})

const statusLabel = computed(() => {
  switch (props.syncStatus) {
    case 'saving':
      return t('milkRecording.saving')
    case 'saved':
      return t('milkRecording.saved')
    case 'removed':
      return t('milkRecording.recordRemoved')
    case 'error':
      return t('milkRecording.syncError')
    default:
      return ''
  }
})

const statusClass = computed(() => ({
  'status-saving': props.syncStatus === 'saving',
  'status-saved': props.syncStatus === 'saved' || props.syncStatus === 'removed',
  'status-error': props.syncStatus === 'error',
}))

function handleInput(event) {
  const val = event.target.value
  // An empty box means no milking (the record is removed); a typed 0 is a real 0 L.
  // A half-typed number ('-', 'e') also reads as '' but is not empty: ignore it.
  if (val === '') {
    if (!event.target.validity?.badInput) emit('update', null)
    return
  }
  const num = parseFloat(val)
  if (!isNaN(num) && num >= 0) {
    emit('update', num)
  }
}
</script>

<style scoped>
.milk-entry-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  overflow: hidden;
  transition: border-color 0.2s;
  box-shadow: var(--shadow-card);
}

.card-withdrawal {
  border-color: var(--danger);
  border-width: 2px;
}

.withdrawal-banner {
  background: var(--danger);
  color: #fff;
  font-size: 0.78rem;
  font-weight: 600;
  padding: 0.4rem 0.75rem;
  display: flex;
  align-items: center;
  gap: 0.4rem;
  animation: pulse-bg 1.5s ease-in-out infinite;
}

.card-calf {
  border-color: var(--info);
}

/* Calf milk: its own colour, not the red withdrawal one (advice, not a block) */
.calf-banner {
  background: var(--info-light);
  color: var(--text);
  padding: 0.5rem 0.75rem;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem 0.75rem;
}

.calf-text {
  margin: 0;
  font-size: 0.8rem;
  font-weight: 600;
}

.calf-choice {
  display: flex;
  gap: 0.5rem;
}

/* At least 44 px: pressed with wet or gloved hands */
.calf-chip {
  min-height: 44px;
  min-width: 5rem;
  justify-content: center;
}

.calf-chip.active {
  background: var(--info);
  border-color: var(--info);
  box-shadow: none;
}

.calf-chip:disabled {
  opacity: 0.55;
  cursor: default;
}

@keyframes pulse-bg {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.8;
  }
}

.withdrawal-icon {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.card-body {
  padding: 0.75rem 1rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

/* Name sits under the tag: beside it, the litres input + status badge left it ~1 char */
.cow-info {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.1rem;
  flex: 1;
  min-width: 0;
}

.tag-number {
  font-size: 1rem;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
}

.cow-name {
  max-width: 100%;
  font-size: 0.85rem;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.input-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-shrink: 0;
}

.input-wrapper {
  position: relative;
  display: flex;
  align-items: center;
}

.litres-input {
  /* Fits "999.99" (max allowed) in mono + the "L" suffix without clipping */
  width: 7.5rem;
  text-align: right;
  padding-left: 0.6rem;
  padding-right: 1.6rem;
  font-family: var(--font-mono);
  font-size: 1.1rem;
  margin: 0;
  -moz-appearance: textfield;
  appearance: textfield;
}

/* Hide number spinners — they steal width and are useless on touch screens */
.litres-input::-webkit-outer-spin-button,
.litres-input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.input-withdrawal {
  border-color: var(--danger);
  background: var(--danger-light);
}

.unit-label {
  position: absolute;
  right: 0.5rem;
  font-size: 0.8rem;
  color: var(--text-muted);
  font-family: var(--font-mono);
  pointer-events: none;
}

.sync-badge {
  font-size: 0.75rem;
  min-width: 70px;
  text-align: right;
  white-space: nowrap;
  color: var(--text-muted);
}

.status-saving {
  color: var(--warning);
}

.status-saved {
  color: var(--primary);
  font-weight: 600;
}

.status-error {
  color: var(--danger);
  font-weight: 600;
}

.sample-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem 0.6rem;
  padding: 0 1rem 0.75rem;
}

.sample-label {
  font-size: 0.8rem;
  color: var(--text-secondary);
  white-space: nowrap;
}

.sample-input {
  width: 8.5rem;
  margin: 0;
  padding: 0.35rem 0.6rem;
  font-family: var(--font-mono);
  font-size: 0.95rem;
  text-transform: uppercase;
}

.input-duplicate {
  border-color: var(--warning);
}

.sample-note {
  flex-basis: 100%;
  display: flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.75rem;
  color: var(--text-muted);
}

.sample-warning {
  color: var(--warning);
  font-weight: 600;
}
</style>
