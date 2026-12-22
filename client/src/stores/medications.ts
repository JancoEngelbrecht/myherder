import { ref } from 'vue'
import { defineStore } from 'pinia'
import api from '../services/api'
import db from '../db/indexedDB'
import { offlineCrud } from '../services/offlineCrud'
import { cacheServerRows } from '../services/syncManager'
import { readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { extractApiError } from '../utils/apiError'
import { mayRead, phoneFinishedPull } from '../utils/phoneRead'

/** The server clock and the phone's may differ: a medicine saved this much after the request began is kept. */
const SNAPSHOT_MARGIN_MS = 5 * 60_000

/** The server's order: name, then id. */
const byName = (a: any, b: any) =>
  String(a.name ?? '')
    .toLowerCase()
    .localeCompare(String(b.name ?? '').toLowerCase()) || String(a.id).localeCompare(String(b.id))

const newerThan = (mine: any, theirs: any) => {
  const have = Date.parse(mine?.updated_at)
  const sent = Date.parse(theirs?.updated_at)
  return !Number.isNaN(have) && !Number.isNaN(sent) && have > sent
}

export const useMedicationsStore = defineStore('medications', () => {
  const medications = ref<any[]>([])
  const total = ref(0)
  const loading = ref(false)
  const error = ref<string | null>(null)
  // Only the latest read applies: a slow answer must not replace a newer one
  let fetchSeq = 0

  /**
   * The medicines. The whole list shows the phone's copy at once and the server's answer
   * replaces it quietly (a medicine saved or deactivated here meanwhile is never put back).
   * A paged load (admin screen) asks the server first, as it needs the server's total.
   * Resolves once something is on screen.
   */
  function fetchAll(includeInactive = false, pagination: Record<string, any> = {}): Promise<void> {
    return new Promise((resolve) => {
      const seq = ++fetchSeq
      const isLatest = () => seq === fetchSeq
      loading.value = true
      error.value = null
      const shown = () => {
        loading.value = false
        resolve()
      }
      load(includeInactive, pagination, isLatest, shown)
        .catch((e) => console.warn('[medications] load failed', e))
        .finally(() => {
          if (isLatest()) loading.value = false
          resolve()
        })
    })
  }

  async function load(
    includeInactive: boolean,
    pagination: Record<string, any>,
    isLatest: () => boolean,
    shown: () => void
  ) {
    const sameDb = sameFarmDb()
    if (!mayRead('can_log_treatments')) {
      // Not this user's data: no request, none of the phone's rows, no message
      medications.value = []
      total.value = 0
      shown()
      return
    }
    const paged = Object.keys(pagination).length > 0
    const startedAt = Date.now() - SNAPSHOT_MARGIN_MS
    const whole = await phoneFinishedPull()
    const visible = (rows: any[]) => (includeInactive ? rows : rows.filter((m) => m.is_active))
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null

    const outcome = await readLocalFirst<{ rows: any[]; total: number }>({
      isLatest,
      tryServerWithoutLocal: true,
      local: async () => {
        // A paged list needs the server's total, so it only falls back to the phone's rows
        if (paged) return null
        const all = await db.medications.toArray()
        // A phone that never finished downloading can't say "none": wait for the server
        if (!whole && !all.length) return null
        const rows = visible(all).sort(byName)
        return { rows, total: rows.length }
      },
      remote: async (config) => {
        queuedNow = await watchQueued('medications')
        const params = { ...(includeInactive ? { all: 1 } : {}), ...pagination }
        const response = await api.get('/medications', { params, ...config })
        return {
          rows: response.data,
          total: parseInt(response.headers['x-total-count'], 10) || 0,
        }
      },
      apply: async (read, { fromCache }) => {
        if (fromCache) {
          medications.value = read.rows
          total.value = read.total
          shown()
          return
        }
        const queued = await queuedNow!()
        const mine = new Map(medications.value.map((m) => [m.id, m]))
        // The phone's version stays for unsent changes and for anything saved here after
        // the request began (an online save is no longer queued, but is newer than the answer)
        const keepMine = (row: any) => {
          const m = mine.get(row.id)
          return !!m && (queued.ids.has(row.id) || newerThan(m, row))
        }
        const listed = new Set(read.rows.map((r) => r.id))
        const fromServer = read.rows.filter((r) => !queued.deleted.has(r.id))
        const merged = fromServer.map((r) => (keepMine(r) ? mine.get(r.id) : r))
        const madeHere = medications.value.filter(
          (m) =>
            !listed.has(m.id) &&
            !paged &&
            (queued.ids.has(m.id) || Date.parse(m.updated_at) >= startedAt)
        )
        await cacheServerRows(
          'medications',
          read.rows.filter((r) => !queued.deleted.has(r.id)),
          { onlyNewer: true }
        ).catch((e) => console.warn('[medications] offline cache failed', e))
        if (!isLatest() || !sameDb()) return
        medications.value = visible([...madeHere, ...merged])
        total.value = read.total
        shown()
      },
    })
    if (outcome.stale || !isLatest()) return
    if (outcome.error && !outcome.noAnswer) {
      error.value = extractApiError(outcome.error)
      return
    }
    // No answer and nothing shown: what the phone holds (a paged load; or nothing at all,
    // and then another farm's list must not stay on screen)
    if (outcome.source === 'none') {
      const local = await db.medications.toArray()
      if (!isLatest() || !sameDb()) return
      medications.value = visible(local).sort(byName)
      total.value = medications.value.length
    }
  }

  const { create, update, updateWithInfo, remove } = offlineCrud({
    entityType: 'medications',
    endpoint: '/medications',
    list: medications,
    localExtras: (payload) => ({ is_active: payload.is_active ?? true }),
    deleteDeactivates: true,
    // Phase 27: animals whose withdrawal moved, milk discarded (kept off the device copy)
    responseExtras: ['withdrawal_recalc'],
  })

  /** Updates are patches — only the flag needs to travel. */
  function deactivate(id: string) {
    if (!medications.value.some((m) => m.id === id)) return
    return update(id, { is_active: false })
  }

  return {
    medications,
    total,
    loading,
    error,
    fetchAll,
    create,
    update,
    updateWithInfo,
    deactivate,
    remove,
  }
})
