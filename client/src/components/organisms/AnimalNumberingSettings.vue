<template>
  <section class="numbering" data-animal-numbering>
    <h2 class="section-label">{{ t('settings.numbering.title') }}</h2>
    <p class="hint">{{ t('settings.numbering.desc') }}</p>
    <p class="hint mono">{{ t('settings.numbering.help') }}</p>

    <div class="groups">
      <div v-for="sex in SEXES" :key="sex" class="card group">
        <span class="group-title">{{ t(`settings.numbering.${sex}`) }}</span>
        <div v-for="kind in KINDS" :key="kind" class="field">
          <label :for="`pattern-${kind}-${sex}`" class="form-label">
            {{ t(`settings.numbering.${kind}Pattern`) }}
          </label>
          <input
            :id="`pattern-${kind}-${sex}`"
            v-model="form[`${kind}_pattern_${sex}`]"
            class="form-input"
            :class="{ error: errorFor(kind, sex) }"
            maxlength="50"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            :placeholder="PLACEHOLDERS[`${kind}_pattern_${sex}`]"
            :data-pattern="`${kind}_pattern_${sex}`"
            @blur="save"
          />
          <span v-if="errorFor(kind, sex)" class="form-error">
            {{ t(`settings.numbering.errors.${errorFor(kind, sex)}`) }}
          </span>
        </div>
        <span
          v-if="examples[sex]"
          class="example"
          :data-example="sex"
          :data-example-tag="examples[sex].tag"
          :data-example-name="examples[sex].name"
        >
          {{ examples[sex].text }}
        </span>
      </div>
    </div>
    <p v-if="saved" class="saved-feedback">{{ t('settings.appSettingsSaved') }}</p>
  </section>
</template>

<script setup lang="ts">
import { reactive, ref, computed, watch, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import api from '../../services/api'
import { useToast } from '../../composables/useToast'
import { useFarmSettingsStore } from '../../stores/farmSettings'
import {
  PATTERN_KEYS,
  validatePattern,
  suggest,
  type PatternKey,
} from '../../utils/animalNumbering'
import { resolveError, extractApiError } from '../../utils/apiError'

const SEXES = ['female', 'male'] as const
const KINDS = ['tag', 'name'] as const
const PLACEHOLDERS: Record<PatternKey, string> = {
  tag_pattern_female: '{YY}{SEQ:2}',
  name_pattern_female: '{YY}{SEQ:3}',
  tag_pattern_male: 'BUL-{YY}{SEQ:2}',
  name_pattern_male: 'BUL-{YY}{SEQ:3}',
}

const { t } = useI18n()
const toast = useToast()
const farmSettings = useFarmSettingsStore()

const form = reactive<Record<PatternKey, string>>(
  Object.fromEntries(PATTERN_KEYS.map((k) => [k, ''])) as Record<PatternKey, string>
)
const saved = ref(false)
let savedTimer: ReturnType<typeof setTimeout> | undefined
let lastSaved = ''

// Fill the boxes from the farm's settings (the store is loaded by the parent view).
// A box the admin changed since it was filled is left alone: a slow save or read
// coming back must not wipe what is being typed.
const filled: Record<string, string> = {}
watch(
  () => farmSettings.patterns,
  (p) => {
    for (const k of PATTERN_KEYS) {
      if (filled[k] === undefined || form[k] === filled[k]) form[k] = p[k] ?? ''
      filled[k] = p[k] ?? ''
    }
    lastSaved = JSON.stringify(Object.fromEntries(PATTERN_KEYS.map((k) => [k, filled[k]])))
  },
  { immediate: true }
)

function errorFor(kind: 'tag' | 'name', sex: string) {
  return validatePattern(form[`${kind}_pattern_${sex}` as PatternKey].trim(), kind)
}

const thisYear = new Date().getFullYear()
const examples = computed(() =>
  Object.fromEntries(
    SEXES.map((sex) => {
      const s = suggest({ patterns: trimmed(), sex, dob: `${thisYear}-01-01`, tags: [] })
      if (!s.tag) return [sex, null]
      const key = s.name ? 'settings.numbering.example' : 'settings.numbering.exampleTagOnly'
      return [sex, { ...s, text: t(key, { year: thisYear, tag: s.tag, name: s.name }) }]
    })
  )
)

function trimmed(): Record<PatternKey, string> {
  return Object.fromEntries(PATTERN_KEYS.map((k) => [k, form[k].trim()])) as Record<
    PatternKey,
    string
  >
}

async function save() {
  const payload = trimmed()
  const invalid = SEXES.some((sex) => KINDS.some((kind) => errorFor(kind, sex)))
  if (invalid || JSON.stringify(payload) === lastSaved) return
  try {
    await api.patch('/settings', payload)
    lastSaved = JSON.stringify(payload)
    await farmSettings.load()
    saved.value = true
    clearTimeout(savedTimer)
    savedTimer = setTimeout(() => (saved.value = false), 2000)
  } catch (err) {
    toast.show(resolveError(extractApiError(err), t), 'error')
  }
}

onUnmounted(() => clearTimeout(savedTimer))
</script>

<style scoped>
.numbering {
  margin-bottom: 24px;
}

.section-label {
  display: block;
  margin-bottom: 12px;
}

.hint {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  margin-bottom: 8px;
}

.groups {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.group {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
}

.group-title {
  font-size: 0.9375rem;
  font-weight: 600;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.example {
  font-size: 0.8125rem;
  color: var(--primary);
  font-weight: 500;
}

.saved-feedback {
  font-size: 0.8rem;
  color: var(--primary);
  margin-top: 8px;
  font-weight: 500;
}
</style>
