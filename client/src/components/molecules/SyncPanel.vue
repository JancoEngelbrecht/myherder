<template>
  <!-- Teleport to body: AppHeader's backdrop-filter + z-index would otherwise trap this
       fixed overlay inside the header box and below BottomNav -->
  <Teleport to="body">
    <Transition name="slide-up">
      <div v-if="show" class="sync-panel-overlay" @click.self="$emit('close')">
        <div class="sync-panel">
          <div class="panel-header">
            <h3 class="panel-title">{{ t('sync.panelTitle') }}</h3>
            <button class="btn-close" @click="$emit('close')">&times;</button>
          </div>

          <div class="panel-body">
            <!-- Status -->
            <div class="status-row">
              <span class="status-dot" :class="dotClass" />
              <span class="status-label">{{ statusText }}</span>
            </div>
            <p v-if="weakSignal" class="weak-hint" role="status">{{ t('sync.weakSignalHint') }}</p>

            <!-- Last sync time -->
            <div v-if="syncStore.lastSyncTime" class="info-row">
              <span class="info-label">{{ t('sync.lastSync') }}</span>
              <span class="info-value mono">{{ formatTime(syncStore.lastSyncTime) }}</span>
            </div>
            <div v-else class="info-row">
              <span class="info-label">{{ t('sync.lastSync') }}</span>
              <span class="info-value">{{ t('sync.neverSynced') }}</span>
            </div>

            <!-- App and farm data both saved here? Not for a super admin without a farm.
                 Not ready: one line per missing part, so a screenshot says what and why -->
            <div v-if="authStore.user?.farm_id" class="info-row" data-test="offline-ready">
              <span class="info-label">{{ t('sync.offlineReadyLabel') }}</span>
              <span v-if="offlineReady" class="info-value ready-value is-ready">{{
                t('sync.offlineReadyYes')
              }}</span>
              <span v-else class="info-value ready-value">
                <span
                  v-if="offlineParts.app !== 'saved'"
                  class="part-line"
                  data-test="offline-part-app"
                  >{{ t(`sync.offlinePartApp.${offlineParts.app}`) }}
                  <span v-if="offlineParts.reason" class="part-reason mono"
                    >({{ offlineParts.reason }})</span
                  ></span
                >
                <span v-if="!offlineParts.farm" class="part-line" data-test="offline-part-farm">{{
                  t('sync.offlinePartFarm')
                }}</span>
              </span>
            </div>
            <!-- The first download can take minutes on a weak signal: say it is still going -->
            <p v-if="downloading" class="download-hint" role="status" data-test="downloading">
              {{ t('sync.downloadingFarm') }}
            </p>

            <!-- Which address and version: Chrome hides www. in its address bar -->
            <div class="info-row" data-test="address">
              <span class="info-label">{{ t('sync.addressLabel') }}</span>
              <span class="info-value mono">{{ host }}</span>
            </div>
            <p class="version-line mono" data-test="app-version">
              {{ t('profile.appVersion', { v: appVersion }) }}
            </p>

            <!-- Pending items -->
            <div v-if="syncStore.activePendingCount > 0" class="section">
              <h4 class="section-title">{{ t('sync.pendingItems') }}</h4>
              <div v-for="(count, type) in pendingByType" :key="type" class="pending-row">
                <span class="pending-type">{{ t(`sync.entity.${type}`, String(type)) }}</span>
                <span class="pending-count mono">{{ count }}</span>
              </div>
            </div>

            <!-- Failed items -->
            <div v-if="syncStore.hasFailedItems" class="section section-danger">
              <h4 class="section-title">{{ t('sync.failedItems') }}</h4>
              <div
                v-for="item in syncStore.failedItems.slice(0, 5)"
                :key="item.autoId"
                class="failed-row"
              >
                <div class="conflict-info">
                  <span class="failed-type"
                    >{{ t(`sync.entity.${item.entityType}`, item.entityType)
                    }}<span v-if="item.label" class="mono failed-label">
                      · {{ item.label }}</span
                    ></span
                  >
                  <span v-if="entrySummary(item)" class="conflict-entry">
                    {{ t('sync.yourEntry') }}: <span class="mono">{{ entrySummary(item) }}</span>
                  </span>
                  <!-- Retrying cannot help (cow gone, tag taken): say what to do instead -->
                  <span v-if="failedHintKey(item)" class="failed-hint">
                    {{ t(failedHintKey(item)!) }}
                  </span>
                </div>
                <span v-if="!failedHintKey(item)" class="failed-error">{{ item.lastError }}</span>
              </div>
              <p v-if="syncStore.failedItems.length > 5" class="more-text">
                +{{ syncStore.failedItems.length - 5 }} {{ t('sync.more') }}
              </p>
            </div>

            <!-- Another worker's unsent changes: sent when they log in on this phone -->
            <div v-if="Object.keys(syncStore.waitingByUser).length" class="section">
              <h4 class="section-title">{{ t('sync.waitingTitle') }}</h4>
              <div v-for="(count, name) in syncStore.waitingByUser" :key="name" class="pending-row">
                <span class="pending-type">{{ t('sync.waitingFor', { name }) }}</span>
                <span class="pending-count mono">{{ count }}</span>
              </div>
            </div>

            <!-- Changes the server did not keep (edited elsewhere first / rejected) -->
            <div
              v-if="syncStore.conflicts.length"
              class="section section-warning"
              role="status"
              aria-live="polite"
            >
              <h4 class="section-title">{{ t('sync.conflictsTitle') }}</h4>
              <p class="section-hint">{{ t('sync.conflictsHint') }}</p>
              <div v-for="item in syncStore.conflicts" :key="item.autoId" class="conflict-row">
                <div class="conflict-info">
                  <span class="failed-type">{{
                    t(`sync.entity.${item.entityType}`, item.entityType)
                  }}</span>
                  <span class="conflict-reason">{{ conflictReason(item) }}</span>
                  <span v-if="entrySummary(item)" class="conflict-entry">
                    {{ t('sync.yourEntry') }}: <span class="mono">{{ entrySummary(item) }}</span>
                  </span>
                  <span class="conflict-time mono">{{ formatTime(item.at) }}</span>
                </div>
                <button
                  class="btn-sm-text btn-dismiss"
                  :aria-label="`${t('sync.dismiss')}: ${t(`sync.entity.${item.entityType}`, item.entityType)} ${entrySummary(item)}`"
                  @click="syncStore.dismissConflict(item.autoId)"
                >
                  {{ t('sync.dismiss') }}
                </button>
              </div>
            </div>

            <!-- Stale data warning -->
            <div v-if="syncStore.isStaleData" class="warning-banner">
              {{ t('sync.staleWarning') }}
            </div>
          </div>

          <div class="panel-actions">
            <button class="btn-primary" :disabled="syncStore.isSyncing" @click="handleSync">
              <span
                v-if="syncStore.isSyncing"
                class="spinner"
                style="width: 16px; height: 16px; border-width: 2px"
              />
              <span v-else>{{ t('sync.syncNow') }}</span>
            </button>

            <button v-if="syncStore.hasFailedItems" class="btn-secondary" @click="handleRetry">
              {{ t('sync.retryFailed') }}
            </button>

            <button
              v-if="syncStore.hasFailedItems"
              class="btn-danger btn-sm-text"
              @click="showClearConfirm = true"
            >
              {{ t('sync.clearFailed') }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
    <ConfirmDialog
      :show="showClearConfirm"
      :message="t('sync.clearFailedConfirm', { count: syncStore.failedItems.length })"
      :confirm-label="t('sync.clearFailed')"
      :cancel-label="t('common.cancel')"
      :loading="clearing"
      @confirm="handleClearFailed"
      @cancel="showClearConfirm = false"
    />
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '../../stores/auth'
import { useSyncStore } from '../../stores/sync'
import { checkOfflineReady, offlineParts, offlineReady } from '../../composables/useOfflineReady'
import ConfirmDialog from './ConfirmDialog.vue'

const props = defineProps({ show: { type: Boolean, default: false } })
defineEmits(['close'])

const { t } = useI18n()
const syncStore = useSyncStore()
const authStore = useAuthStore()

const host = window.location.host
const appVersion = __APP_VERSION__

const pendingByType = ref<Record<string, number>>({})
const showClearConfirm = ref(false)
const clearing = ref(false)

// Refresh pending breakdown whenever panel opens
watch(
  () => props.show,
  async (visible) => {
    if (visible) {
      checkOfflineReady()
      pendingByType.value = await syncStore.getPendingByType()
    }
  },
  { immediate: true }
)

const DOT_MAP = {
  synced: 'synced',
  syncing: 'syncing',
  pending: 'pending',
  offline: 'offline',
  'offline-pending': 'offline',
  weak: 'weak',
  'weak-pending': 'weak',
}
const dotClass = computed(() => DOT_MAP[syncStore.syncStatus] || 'synced')

const weakSignal = computed(() => syncStore.connection === 'weak')

// A sync is running and this farm has never finished a download on this device: the first
// download (a device that has data but whose app is not saved yet is not downloading)
const downloading = computed(
  () =>
    !!authStore.user?.farm_id &&
    syncStore.isSyncing &&
    !offlineReady.value &&
    !syncStore.lastSyncTime
)

const statusText = computed(() => {
  const s = syncStore.syncStatus
  const waiting = syncStore.activePendingCount
  if (s === 'syncing') return t('sync.syncing')
  if (s === 'weak-pending' && waiting > 0) return t('sync.weakPending', { count: waiting })
  if (s === 'weak' || s === 'weak-pending') return t('sync.weakSignal')
  // Only failed entries left: they are not waiting to be sent (listed below)
  if (s === 'offline-pending') {
    return waiting > 0 ? t('sync.offlinePending', { count: waiting }) : t('sync.offline')
  }
  if (s === 'offline') return t('sync.offline')
  if (s === 'pending') {
    return waiting > 0
      ? t('sync.pendingCount', { count: waiting })
      : t('sync.failedCount', { count: syncStore.failedItems.length })
  }
  return t('sync.synced')
})

// Known server codes get a translated reason; anything else shows the server text
const CONFLICT_REASON_KEYS: Record<string, string> = {
  STALE: 'sync.conflictEditedElsewhere',
  DUPLICATE: 'sync.conflictDuplicate',
  DELETED: 'sync.conflictDeleted',
}

function conflictReason(item) {
  const key = CONFLICT_REASON_KEYS[item.code]
  if (key) return t(key)
  return item.error || t('sync.conflictEditedElsewhere')
}

// The values the farmer entered (ids and timestamps left out), so they can re-enter them
const HIDDEN_FIELD = /(^id$|_id$|_at$|^recorded_by$|^administered_by$|^reported_by$)/
function entrySummary(item) {
  return (
    Object.entries(item.data || {})
      // A bare true/false means nothing without its field name: leave yes/no fields out
      .filter(
        ([key, value]) =>
          !HIDDEN_FIELD.test(key) && value !== null && value !== '' && typeof value !== 'boolean'
      )
      .slice(0, 4)
      .map(([, value]) => (typeof value === 'object' ? JSON.stringify(value) : String(value)))
      .join(' · ')
  )
}

/** The hint for a failure the farmer must solve by hand, null for other failures. */
function failedHintKey(item): string | null {
  // The server's 404 code also covers other missing things (a milk record deleted on
  // another phone, a medication): only "Animal not found" means the cow is gone
  if (item.lastCode === 'NOT_FOUND' && item.lastError === 'Animal not found')
    return 'sync.failedNotFoundHint'
  // A new animal whose tag another animal (maybe dead or sold) already holds
  if (item.lastCode === 'TAG_TAKEN') return 'sync.failedTagTakenHint'
  return null
}

function formatTime(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleString()
}

async function handleSync() {
  await syncStore.triggerSync()
  pendingByType.value = await syncStore.getPendingByType()
}

async function handleRetry() {
  await syncStore.retryFailed()
  pendingByType.value = await syncStore.getPendingByType()
}

async function handleClearFailed() {
  clearing.value = true
  try {
    await syncStore.clearFailed()
    pendingByType.value = await syncStore.getPendingByType()
  } finally {
    clearing.value = false
    showClearConfirm.value = false
  }
}
</script>

<style scoped>
.sync-panel-overlay {
  position: fixed;
  inset: 0;
  background: var(--overlay);
  z-index: 500;
  display: flex;
  align-items: flex-end;
  justify-content: center;
}

.sync-panel {
  background: var(--surface);
  border-radius: var(--radius-xl) var(--radius-xl) 0 0;
  width: 100%;
  max-width: 480px;
  max-height: 80vh;
  overflow-y: auto;
  box-shadow: 0 -8px 32px rgba(0, 0, 0, 0.12);
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--border);
}

.panel-title {
  font-size: 1rem;
  font-weight: 700;
}

.btn-close {
  border: none;
  background: none;
  font-size: 1.5rem;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 0 4px;
  line-height: 1;
}

.panel-body {
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.status-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.status-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
}

.status-dot.synced {
  background: var(--synced);
}
.status-dot.syncing {
  background: var(--warning);
  animation: pulse 1s infinite;
}
.status-dot.pending {
  background: var(--warning);
}
.status-dot.offline {
  background: var(--danger);
}
.status-dot.weak {
  border: 2px solid var(--warning);
}

.weak-hint,
.download-hint {
  margin: -4px 0 0;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}

.status-label {
  font-weight: 600;
  font-size: 0.9375rem;
}

.info-row {
  display: flex;
  justify-content: space-between;
  font-size: 0.875rem;
}

.info-label {
  color: var(--text-secondary);
}

.info-value {
  font-weight: 500;
}

/* Not ready: a sentence, so it wraps beside its label */
.ready-value {
  max-width: 60%;
  text-align: right;
  color: var(--warning);
}

.ready-value.is-ready {
  color: var(--success);
}

.part-line {
  display: block;
}

.part-line + .part-line {
  margin-top: 4px;
}

.part-reason {
  font-size: 0.75rem;
  font-weight: 400;
  color: var(--text-secondary);
}

.version-line {
  margin: -4px 0 0;
  font-size: 0.75rem;
  color: var(--text-secondary);
}

.section {
  border-top: 1px solid var(--border);
  padding-top: 12px;
}

.section-title {
  font-size: 0.8125rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-secondary);
  margin-bottom: 8px;
}

.section-danger .section-title {
  color: var(--danger);
}

.section-warning .section-title {
  color: var(--warning);
}

.section-hint {
  font-size: 0.75rem;
  color: var(--text-secondary);
  margin-bottom: 6px;
}

.conflict-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  border-top: 1px solid var(--border);
}

.conflict-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
  font-size: 0.875rem;
}

.conflict-reason {
  font-size: 0.75rem;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.conflict-entry {
  font-size: 0.75rem;
  color: var(--text);
  overflow-wrap: anywhere;
}

.conflict-time {
  font-size: 0.6875rem;
  color: var(--text-secondary);
}

.btn-dismiss {
  flex-shrink: 0;
  color: var(--primary);
  padding: 8px;
}

.pending-row,
.failed-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  font-size: 0.875rem;
}

.pending-count {
  font-weight: 600;
  color: var(--warning);
}

.failed-type {
  font-weight: 500;
}

.failed-hint {
  font-size: 0.75rem;
  color: var(--danger);
  overflow-wrap: anywhere;
}

.failed-error {
  font-size: 0.75rem;
  color: var(--danger);
  max-width: 60%;
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.more-text {
  font-size: 0.75rem;
  color: var(--text-secondary);
  text-align: center;
  margin-top: 4px;
}

.warning-banner {
  background: rgba(217, 119, 6, 0.1);
  border: 1px solid rgba(217, 119, 6, 0.3);
  border-radius: var(--radius);
  padding: 10px 14px;
  font-size: 0.8125rem;
  color: var(--warning);
  font-weight: 500;
}

.panel-actions {
  padding: 12px 20px 20px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.btn-sm-text {
  width: auto;
  font-size: 0.8125rem;
  background: none;
  border: none;
  color: var(--danger);
  cursor: pointer;
  padding: 8px;
  font-weight: 500;
  align-self: center;
}

.btn-sm-text:active {
  opacity: 0.7;
}

/* Transition — classes applied to .sync-panel-overlay (direct child of <Transition>) */
.slide-up-enter-active,
.slide-up-leave-active {
  transition: opacity 0.3s ease;
}

.slide-up-enter-active .sync-panel,
.slide-up-leave-active .sync-panel {
  transition: transform 0.3s ease;
}

.slide-up-enter-from,
.slide-up-leave-to {
  opacity: 0;
}

.slide-up-enter-from .sync-panel,
.slide-up-leave-to .sync-panel {
  transform: translateY(100%);
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.4;
  }
}
</style>
