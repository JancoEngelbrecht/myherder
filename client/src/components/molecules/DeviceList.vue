<template>
  <p v-if="devices.length === 0" class="device-none">{{ t('devices.none') }}</p>
  <ul v-else class="device-list">
    <li
      v-for="d in devices"
      :key="`${d.farm_id ?? ''}|${d.user_id}|${d.device_id}`"
      class="device-row"
    >
      <div class="device-top">
        <span class="device-name">{{ label(d) }}</span>
        <span
          v-if="STATUS[d.status]"
          class="badge"
          :class="STATUS[d.status].cls"
          :data-status="d.status"
        >
          {{ t(STATUS[d.status].key) }}
        </span>
      </div>
      <div v-if="showUser" class="device-who">{{ d.farm_name }} · @{{ d.username }}</div>
      <div class="device-meta">
        <span>{{ d.installed ? t('devices.installed') : t('devices.browser') }}</span>
        <span v-if="d.app_version" class="mono">{{ d.app_version }}</span>
        <span>{{ t('devices.lastSeen') }} {{ formatDateTime(d.last_seen_at) }}</span>
      </div>
    </li>
  </ul>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { formatDateTime } from '../../utils/format'

/** One row of GET /api/users/devices or /api/system/devices. */
export interface DeviceRow {
  user_id: string
  device_id: string
  platform: string | null
  browser: string | null
  installed: boolean
  app_version: string | null
  status: 'current' | 'behind' | 'old' | 'unknown'
  first_seen_at: string
  last_seen_at: string
  farm_id?: string
  farm_name?: string
  username?: string
}

withDefaults(defineProps<{ devices: DeviceRow[]; showUser?: boolean }>(), { showUser: false })

const { t } = useI18n()

// "unknown" (the server has no newest version, e.g. dev): no badge
const STATUS: Record<string, { key: string; cls: string }> = {
  current: { key: 'devices.upToDate', cls: 'badge-active' },
  behind: { key: 'devices.behind', cls: 'badge-dry' },
  old: { key: 'devices.old', cls: 'badge-sick' },
}

function label(d: DeviceRow): string {
  const parts = [d.platform, d.browser].filter(Boolean)
  return parts.length ? parts.join(' · ') : t('devices.unknownDevice')
}
</script>

<style scoped>
.device-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.device-row {
  padding: 8px 0;
  border-top: 1px solid var(--border);
}

.device-row:first-child {
  border-top: none;
}

.device-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.device-name {
  font-weight: 600;
}

.device-who,
.device-meta {
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.device-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin-top: 2px;
}

.device-meta .mono {
  word-break: break-all;
}

.device-none {
  margin: 0;
  font-size: 0.875rem;
  color: var(--text-muted);
}
</style>
