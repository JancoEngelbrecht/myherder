import { defineStore } from 'pinia'
import { computed } from 'vue'
import {
  isOnline,
  pendingCount,
  isSyncing,
  lastSyncTime,
  failedItems,
  sync,
  initialSync,
  getPending,
  conflicts,
  waitingItems,
  dismissConflict,
  clearConflicts,
  MAX_ATTEMPTS,
} from '../services/syncManager'
import db from '../db/indexedDB'

export const useSyncStore = defineStore('sync', () => {
  // ── Computed status ────────────────────────────────────────────

  const syncStatus = computed(() => {
    if (isSyncing.value) return 'syncing'
    if (!isOnline.value && pendingCount.value > 0) return 'offline-pending'
    if (!isOnline.value) return 'offline'
    if (pendingCount.value > 0) return 'pending'
    return 'synced'
  })

  const hasFailedItems = computed(() => failedItems.value.length > 0)

  /** Other workers' unsent changes on this phone, grouped by name. */
  const waitingByUser = computed(() => {
    const byUser: Record<string, number> = {}
    for (const entry of waitingItems.value) {
      const name = entry.userName || '?'
      byUser[name] = (byUser[name] || 0) + 1
    }
    return byUser
  })

  const isStaleData = computed(() => {
    if (!lastSyncTime.value) return false // No sync yet — don't warn until first sync completes
    const hours = (Date.now() - new Date(lastSyncTime.value).getTime()) / (1000 * 60 * 60)
    return hours > 24
  })

  const queueOverflow = computed(() => pendingCount.value > 100)

  // ── Actions ────────────────────────────────────────────────────

  async function triggerSync() {
    await sync()
  }

  async function forceFullSync() {
    await initialSync(true)
  }

  async function retryFailed() {
    // Reset attempts on failed items so they get retried
    const failed = await db.syncQueue.where('attempts').aboveOrEqual(MAX_ATTEMPTS).toArray()
    for (const entry of failed) {
      await db.syncQueue.update(entry.autoId, { attempts: 0, lastError: null })
    }
    await sync()
  }

  async function clearFailed() {
    const failed = await db.syncQueue.where('attempts').aboveOrEqual(MAX_ATTEMPTS).toArray()
    await db.syncQueue.bulkDelete(failed.map((e: any) => e.autoId))
    await sync()
  }

  async function getPendingByType(): Promise<Record<string, number>> {
    const pending = await getPending()
    const grouped: Record<string, number> = {}
    for (const entry of pending) {
      grouped[entry.entityType] = (grouped[entry.entityType] || 0) + 1
    }
    return grouped
  }

  return {
    // Reactive state (pass-through from syncManager)
    isOnline,
    pendingCount,
    isSyncing,
    lastSyncTime,
    failedItems,
    conflicts,
    waitingItems,

    // Computed
    syncStatus,
    hasFailedItems,
    waitingByUser,
    isStaleData,
    queueOverflow,

    // Actions
    triggerSync,
    forceFullSync,
    retryFailed,
    clearFailed,
    getPendingByType,
    dismissConflict,
    clearConflicts,
  }
})
