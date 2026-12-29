<template>
  <section class="alert-settings">
    <p class="section-desc">{{ t('settings.alerts.desc') }}</p>

    <p v-if="loadFailed" class="alert-error">{{ t('settings.alerts.loadFailed') }}</p>

    <template v-else-if="form">
      <div class="settings-list">
        <div class="settings-item">
          <div class="settings-info">
            <span class="settings-name">{{ t('settings.alerts.master') }}</span>
            <span class="settings-desc">{{ t('settings.alerts.masterDesc') }}</span>
          </div>
          <label class="toggle-switch">
            <input v-model="form.enabled" type="checkbox" />
            <span class="toggle-slider" />
          </label>
        </div>

        <div v-for="type in ALERT_TYPES" :key="type" class="settings-item type-row">
          <div class="settings-info">
            <span class="settings-name">{{ t(`settings.alerts.types.${type}`) }}</span>
            <span class="settings-desc type-desc">{{ t(`settings.alerts.typeDesc.${type}`) }}</span>
            <!-- Late heifers have no window (days_ahead is still sent: the server needs it) -->
            <label
              v-if="type !== 'heifer_ready'"
              class="settings-desc days-label"
              :for="`alert-days-${type}`"
            >
              {{
                type === 'overdue' ? t('settings.alerts.daysBack') : t('settings.alerts.daysAhead')
              }}
              <input
                :id="`alert-days-${type}`"
                v-model.number="form.types[type].days_ahead"
                type="number"
                min="0"
                max="30"
                class="form-input days-input"
                :disabled="!form.types[type].enabled"
              />
            </label>
          </div>
          <label class="toggle-switch">
            <input v-model="form.types[type].enabled" type="checkbox" />
            <span class="toggle-slider" />
          </label>
        </div>

        <div class="settings-item column">
          <span class="settings-name">{{ t('settings.alerts.times') }}</span>
          <span class="settings-desc">{{ t('settings.alerts.timesDesc') }}</span>
          <div v-for="(_, i) in form.send_times" :key="i" class="time-row">
            <select
              v-model="form.send_times[i]"
              class="form-input time-input"
              :aria-label="t('settings.alerts.times')"
            >
              <option v-for="time in timeOptions(form.send_times[i])" :key="time" :value="time">
                {{ time }}
              </option>
            </select>
            <button
              v-if="form.send_times.length > 1"
              type="button"
              class="btn-secondary btn-sm-pill"
              @click="form.send_times.splice(i, 1)"
            >
              {{ t('settings.alerts.removeTime') }}
            </button>
          </div>
          <button
            v-if="form.send_times.length < MAX_TIMES"
            type="button"
            class="btn-secondary btn-sm-pill"
            @click="form.send_times.push('12:00')"
          >
            {{ t('settings.alerts.addTime') }}
          </button>
        </div>

        <div class="settings-item column">
          <span class="settings-name">{{ t('settings.alerts.days') }}</span>
          <div class="filter-chips-wrap">
            <button
              v-for="day in DAYS"
              :key="day"
              type="button"
              class="chip"
              :class="{ active: form.send_days.includes(day) }"
              @click="toggleDay(day)"
            >
              {{ t(`settings.alerts.day${day}`) }}
            </button>
          </div>
        </div>
      </div>

      <p v-if="problem" class="alert-error">{{ problem }}</p>
      <button class="btn-primary save-btn" :disabled="saving || !!problem" @click="save">
        {{ t('common.save') }}
      </button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import api from '../../services/api'
import { useToast } from '../../composables/useToast'
import { extractApiError, resolveError } from '../../utils/apiError'

const ALERT_TYPES = ['heat', 'preg_check', 'dry_off', 'calving', 'overdue', 'heifer_ready'] as const
const DAYS = [1, 2, 3, 4, 5, 6, 7]
const MAX_TIMES = 4

// Send times are in 15-minute steps: the cron runs every 15 minutes. A time saved
// before this rule (any minute) stays selectable so the form can show it.
const QUARTER_HOURS = Array.from({ length: 96 }, (_, i) => {
  const h = String(Math.floor(i / 4)).padStart(2, '0')
  const m = String((i % 4) * 15).padStart(2, '0')
  return `${h}:${m}`
})
const timeOptions = (current: string) =>
  QUARTER_HOURS.includes(current) ? QUARTER_HOURS : [current, ...QUARTER_HOURS]

interface AlertSettings {
  enabled: boolean
  types: Record<string, { enabled: boolean; days_ahead: number }>
  send_times: string[]
  send_days: number[]
}

const { t } = useI18n()
const toast = useToast()
const form = ref<AlertSettings | null>(null)
const loadFailed = ref(false)
const saving = ref(false)

onMounted(async () => {
  try {
    form.value = (await api.get('/breeding-alerts/settings')).data
  } catch {
    loadFailed.value = true
  }
})

function toggleDay(day: number) {
  if (!form.value) return
  const days = form.value.send_days
  form.value.send_days = days.includes(day) ? days.filter((d) => d !== day) : [...days, day]
}

// Same rules as the server: show the problem instead of a rejected save
const problem = computed(() => {
  const f = form.value
  if (!f) return ''
  if (f.send_times.some((time) => !/^([01]\d|2[0-3]):(00|15|30|45)$/.test(time))) {
    return t('settings.alerts.errTime')
  }
  if (new Set(f.send_times).size !== f.send_times.length) return t('settings.alerts.errDuplicate')
  if (!f.send_days.length) return t('settings.alerts.errDays')
  const days = Object.values(f.types).map((type) => type.days_ahead)
  if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 30))
    return t('settings.alerts.errAhead')
  return ''
})

async function save() {
  if (!form.value) return
  saving.value = true
  try {
    form.value = (await api.put('/breeding-alerts/settings', form.value)).data
    toast.show(t('settings.alerts.saved'), 'success')
  } catch (err) {
    toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.alert-settings {
  margin-bottom: 24px;
}

.section-desc {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  margin-bottom: 12px;
}

.settings-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  background: var(--border);
  border-radius: var(--radius-lg);
  overflow: hidden;
}

.settings-item {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 16px;
  background: var(--surface);
}

.settings-item.column {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.settings-info {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.settings-name {
  font-size: 0.9375rem;
  font-weight: 600;
}

.settings-desc {
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.days-label {
  display: flex;
  align-items: center;
  gap: 8px;
}

.days-input {
  width: 72px;
  padding: 6px 8px;
}

.time-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.time-input {
  width: 140px;
}

.save-btn {
  margin-top: 16px;
}

.alert-error {
  font-size: 0.8125rem;
  color: var(--danger);
  margin-top: 8px;
}
</style>
