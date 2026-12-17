import { defineStore } from 'pinia'
import { computed } from 'vue'
import {
  connection,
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
  tableFor,
  requestFullPull,
} from '../services/syncManager'
import db from '../db/indexedDB'

export const useSyncStore = defineStore('sync', () => {
  // ── Computed status ────────────────────────────────────────────

  const syncStatus = computed(() => {
    if (isSyncing.value) return 'syncing'
    // Connected, but requests get no answer: the phone's data is shown, saves wait here
    if (connection.value === 'weak') return pendingCount.value > 0 ? 'weak-pending' : 'weak'
    if (!isOnline.value && pendingCount.value > 0) return 'offline-pending'
    if (!isOnline.value) return 'offline'
    if (pendingCount.value > 0) return 'pending'
    return 'synced'
  })

  const hasFailedItems = computed(() => failedItems.value.length > 0)

  // Entries still waiting to be sent. Failed ones are listed apart (the header
  // badge keeps counting them, so a stuck entry is noticed from every screen).
  const activePendingCount = computed(() =>
    Math.max(0, pendingCount.value - failedItems.value.length)
  )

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

  /**
   * Discard the changes the server refused, and what they left on this phone: a
   * create never reached the server, so its local row goes too (same transaction,
   * works offline). A dropped update/delete left the local row different from the
   * server's, so the next pull is a full one, which puts the server copy back.
   */
  async function clearFailed() {
    const failed = await db.syncQueue.where('attempts').aboveOrEqual(MAX_ATTEMPTS).toArray()
    const localTables = new Set(db.tables.map((t) => t.name))
    const creates = failed.filter(
      (e: any) => e.action === 'create' && localTables.has(tableFor(e.entityType))
    )
    const tables = [...new Set(creates.map((e: any) => tableFor(e.entityType)))]
    await db.transaction(
      'rw',
      [db.syncQueue, ...tables.map((name) => db.table(name))],
      async () => {
        await db.syncQueue.bulkDelete(failed.map((e: any) => e.autoId))
        for (const entry of creates) await db.table(tableFor(entry.entityType)).delete(entry.id)
      }
    )
    if (failed.some((e: any) => e.action !== 'create')) await requestFullPull()
    await sync()
  }

  async function getPendingByType(): Promise<Record<string, number>> {
    const pending = (await getPending()).filter((e: any) => (e.attempts ?? 0) < MAX_ATTEMPTS)
    const grouped: Record<string, number> = {}
    for (const entry of pending) {
      grouped[entry.entityType] = (grouped[entry.entityType] || 0) + 1
    }
    return grouped
  }

  return {
    // Reactive state (pass-through from syncManager)
    connection,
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
    activePendingCount,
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
