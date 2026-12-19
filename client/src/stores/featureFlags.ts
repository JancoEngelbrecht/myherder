import { ref } from 'vue'
import { defineStore } from 'pinia'
import api from '../services/api'
import db from '../db/indexedDB'
import { readLocalFirst } from '../services/offlineRead'

interface FeatureFlags {
  breeding: boolean
  milkRecording: boolean
  healthIssues: boolean
  treatments: boolean
  analytics: boolean
  [key: string]: boolean
}

const DEFAULTS: FeatureFlags = {
  breeding: true,
  milkRecording: true,
  healthIssues: true,
  treatments: true,
  analytics: true,
}

export const useFeatureFlagsStore = defineStore('featureFlags', () => {
  const flags = ref<FeatureFlags>({ ...DEFAULTS })
  const loading = ref(false)

  // ── Helpers ──────────────────────────────────────────────────

  async function persistToIndexedDB(flagsObj: FeatureFlags) {
    const entries = Object.entries(flagsObj).map(([key, enabled]) => ({ key, enabled }))
    await db.featureFlags.bulkPut(entries)
  }

  async function loadFromIndexedDB(): Promise<FeatureFlags | null> {
    const rows = await db.featureFlags.toArray()
    if (rows.length === 0) return null
    const result: FeatureFlags = { ...DEFAULTS }
    for (const row of rows) {
      if (row.key in result) result[row.key] = !!row.enabled
    }
    return result
  }

  // ── Actions ──────────────────────────────────────────────────

  // Which flag an admin switched, and when (tick): an answer that was asked for before
  // that must not undo it
  let tick = 0
  let fetchSeq = 0
  const switchedAt = new Map<string, number>()

  /**
   * The phone's stored flags go on screen at once (before any request, so a module the
   * farm switched off stays hidden on a weak signal); the server's answer follows.
   */
  async function fetchFlags() {
    const seq = ++fetchSeq
    const startTick = tick
    const untouched = (obj: FeatureFlags) =>
      Object.fromEntries(
        Object.entries(obj).filter(([key]) => (switchedAt.get(key) ?? 0) <= startTick)
      ) as FeatureFlags
    loading.value = true
    try {
      await readLocalFirst<FeatureFlags>({
        isLatest: () => seq === fetchSeq,
        tryServerWithoutLocal: true,
        local: loadFromIndexedDB,
        remote: async (config) => ({
          ...DEFAULTS,
          ...(await api.get('/feature-flags', config)).data,
        }),
        apply: async (value, { fromCache }) => {
          flags.value = { ...flags.value, ...untouched(value) }
          if (!fromCache) await persistToIndexedDB(untouched(value))
        },
      })
    } catch (e) {
      // The stored copy (or the defaults) stays
      console.warn('[featureFlags] load failed', e)
    } finally {
      if (seq === fetchSeq) loading.value = false
    }
  }

  async function updateFlag(key: string, enabled: boolean) {
    const prev = flags.value[key]
    switchedAt.set(key, ++tick)
    flags.value = { ...flags.value, [key]: enabled }
    try {
      const { data } = await api.patch('/feature-flags', { [key]: enabled })
      switchedAt.set(key, ++tick)
      flags.value = { ...DEFAULTS, ...data }
      await persistToIndexedDB(flags.value)
    } catch {
      // Revert on failure
      switchedAt.delete(key)
      flags.value = { ...flags.value, [key]: prev }
      throw new Error('Failed to update flag')
    }
  }

  return {
    flags,
    loading,
    fetchFlags,
    updateFlag,
  }
})
