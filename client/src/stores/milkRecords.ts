import { ref, reactive } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { cacheServerRows, offlineWindowFrom, isOfflineError } from '../services/syncManager'
import { extractApiError } from '../utils/apiError'

const DEBOUNCE_MS = 1500

export const useMilkRecordsStore = defineStore('milkRecords', () => {
  // Map: animal_id → record (for the currently viewed session/date)
  const records = reactive<Record<string, any>>({})
  // Map: animal_id → 'idle' | 'saving' | 'saved' | 'error'
  const syncStatus = reactive<Record<string, string>>({})
  // Non-reactive debounce timers: animal_id → timeoutId
  const debounceTimers: Record<string, ReturnType<typeof setTimeout>> = {}
  // Non-reactive pending write args: animal_id → latest autoSave args (kept in sync with debounceTimers)
  const pendingData: Record<string, any> = {}
  // Record ids the server has (or that are queued for it) — later saves are updates
  const savedIds = new Set<string>()
  // Per-cow promise chain: saves for one cow run strictly in order, so an edit
  // never overtakes the create of the same record
  const persistChains: Record<string, Promise<void>> = {}

  const loading = ref(false)
  const error = ref<string | null>(null)
  // Offline and the session is older than the history kept on this phone:
  // its records are unknown here, so entries are refused (they would duplicate)
  const offlineUnavailable = ref(false)

  // Track the active session/date so _persist can guard against stale UI updates
  const currentSession = ref<string | null>(null)
  const currentDate = ref<string | null>(null)

  // ── Fetch ───────────────────────────────────────────────────────────────────

  // Incremented per fetchSession call: only the latest call may touch the screen state
  let fetchSeq = 0

  async function fetchSession(date: string, session: string) {
    const seq = ++fetchSeq
    const isLatest = () => seq === fetchSeq
    // Show loading immediately so the animal list is hidden during flush + fetch
    loading.value = true
    error.value = null
    offlineUnavailable.value = false

    // Cancel all outstanding debounce timers before switching context so no
    // stale writes fire after the session clears.
    Object.values(debounceTimers).forEach(clearTimeout)
    Object.keys(debounceTimers).forEach((k) => delete debounceTimers[k])

    // Flush any remaining pending writes BEFORE switching context and querying.
    // currentDate/currentSession still hold the OLD values here, so _persist's
    // second guard will match and correctly update records for the old context
    // (which we're about to clear anyway).
    await flushPending()
    // A newer call started while this one was flushing saves — it owns the screen now
    if (!isLatest()) return

    currentSession.value = session
    currentDate.value = date

    // Clear stale records/status from previous session
    Object.keys(records).forEach((k) => delete records[k])
    Object.keys(syncStatus).forEach((k) => delete syncStatus[k])

    try {
      const { data } = await api.get('/milk-records', { params: { date, session } })
      // A late answer for a session the user already left must not fill this one
      if (!isLatest()) return
      for (const row of data) {
        records[row.animal_id] = row
        savedIds.add(row.id)
      }
      // Awaited so it cannot land after (and overwrite) a later save; best-effort,
      // a caching failure must not look like being offline. A session older than the
      // kept history is not cached: the next pull would prune it, and pulls never refresh it.
      const keptFrom = await offlineWindowFrom('milkRecords')
      if (!keptFrom || date >= keptFrom) {
        await cacheServerRows('milkRecords', data).catch((e) =>
          console.warn('[milk] offline cache failed', e)
        )
      }
    } catch (err) {
      // Offline fallback — use compound filter on indexed fields
      const local = await db.milkRecords
        .where('session')
        .equals(session)
        .and((r: any) => r.recording_date === date)
        .toArray()
      // Older than the history kept on this phone: other cows' records may exist on
      // the server, so without the server the session is read-only (entries would duplicate)
      const keptFrom = await offlineWindowFrom('milkRecords')
      // The user may have switched session meanwhile — only touch the current one
      if (!isLatest()) return
      for (const row of local) {
        records[row.animal_id] = row
        savedIds.add(row.id)
      }
      if (keptFrom && date < keptFrom) {
        offlineUnavailable.value = true
        // Offline: explain the missing history; otherwise show the real error (still read-only)
        error.value = isOfflineError(err) ? 'errors.milkOfflineTooOld' : extractApiError(err)
      } else {
        error.value = extractApiError(err)
      }
    } finally {
      if (isLatest()) loading.value = false
    }
  }

  async function fetchCowHistory(cowId: string) {
    try {
      const { data } = await api.get('/milk-records', { params: { animal_id: cowId } })
      // Only rows the phone keeps — older ones would be pruned by the next pull
      const keptFrom = await offlineWindowFrom('milkRecords')
      const keep = keptFrom ? data.filter((r: any) => (r.recording_date || '') >= keptFrom) : data
      await cacheServerRows('milkRecords', keep).catch((e) =>
        console.warn('[milk] offline cache failed', e)
      )
      return data
    } catch (err) {
      error.value = extractApiError(err)
      return db.milkRecords.where('animal_id').equals(cowId).toArray()
    }
  }

  // ── Auto-save ────────────────────────────────────────────────────────────────

  function autoSave(
    cowId: string,
    litres: number,
    session: string,
    date: string,
    discarded = false,
    discardReason: string | null = null,
    sessionTime: string | null = null
  ) {
    if (offlineUnavailable.value) {
      syncStatus[cowId] = 'error'
      return
    }
    syncStatus[cowId] = 'saving'

    // Capture the record ID NOW while the context is still correct. By the time
    // the debounce fires the user may have switched date/session, making
    // records[cowId] belong to a different context. A new record gets its id
    // here (client-generated, so retries and offline sync converge on it).
    const recordId: string = records[cowId]?.id ?? uuidv4()

    // Optimistically update the local record so the input reflects the user's
    // typing immediately instead of waiting for the debounce + API round-trip.
    if (records[cowId]) {
      records[cowId] = {
        ...records[cowId],
        litres,
        milk_discarded: discarded,
        discard_reason: discardReason,
      }
    } else {
      records[cowId] = {
        id: recordId,
        animal_id: cowId,
        litres,
        session,
        recording_date: date,
        milk_discarded: discarded,
        discard_reason: discardReason,
      }
    }

    // Keep pendingData up-to-date with the latest values so flushPending can
    // fire an immediate write if the user navigates away before the debounce fires.
    pendingData[cowId] = {
      litres,
      session,
      date,
      discarded,
      discardReason,
      sessionTime,
      recordId,
    }

    if (debounceTimers[cowId]) {
      clearTimeout(debounceTimers[cowId])
    }

    debounceTimers[cowId] = setTimeout(() => {
      delete debounceTimers[cowId]
      delete pendingData[cowId]
      _persist(cowId, litres, session, date, discarded, discardReason, sessionTime, recordId)
    }, DEBOUNCE_MS)
  }

  /** @private Flush all pending debounced writes immediately. Internal — not exported. */
  // Immediately fire all pending debounced writes and await their completion.
  // Called at the start of fetchSession so no data is lost when navigating between dates.
  async function flushPending() {
    const entries = Object.entries(pendingData)
    if (entries.length === 0) return

    const promises: Promise<void>[] = []
    for (const [cowId, d] of entries) {
      if (debounceTimers[cowId]) {
        clearTimeout(debounceTimers[cowId])
        delete debounceTimers[cowId]
      }
      delete pendingData[cowId]
      promises.push(
        _persist(
          cowId,
          d.litres,
          d.session,
          d.date,
          d.discarded,
          d.discardReason,
          d.sessionTime,
          d.recordId
        )
      )
    }
    await Promise.all(promises)
  }

  function _persist(
    cowId: string,
    litres: number,
    session: string,
    date: string,
    discarded: boolean,
    discardReason: string | null,
    sessionTime: string | null,
    recordId: string
  ): Promise<void> {
    const run = (persistChains[cowId] || Promise.resolve()).then(() =>
      _write(cowId, litres, session, date, discarded, discardReason, sessionTime, recordId)
    )
    persistChains[cowId] = run.catch(() => {})
    return run
  }

  async function _write(
    cowId: string,
    litres: number,
    session: string,
    date: string,
    discarded: boolean,
    discardReason: string | null,
    sessionTime: string | null,
    recordId: string
  ) {
    const isUpdate = savedIds.has(recordId)
    const payload = {
      litres: Math.round(Number(litres) * 100) / 100,
      milk_discarded: discarded,
      discard_reason: discardReason || null,
    }
    const createData = {
      id: recordId,
      animal_id: cowId,
      session,
      recording_date: date,
      session_time: sessionTime || new Date().toTimeString().slice(0, 5),
      // Withdrawal is judged at capture time, even if this syncs days later
      captured_at: new Date().toISOString(),
      ...payload,
    }
    // The cached copy may have been pruned (older than the sync window) — fall back
    // to the record this screen loaded from the server, so clash detection keeps its base
    const loaded = records[cowId]?.id === recordId ? { ...records[cowId] } : null
    const cached = isUpdate ? ((await db.milkRecords.get(recordId)) ?? loaded) : null
    const isCurrent = () => session === currentSession.value && date === currentDate.value

    try {
      const { result, queued } = await writeThrough({
        entityType: 'milkRecords',
        action: isUpdate ? 'update' : 'create',
        id: recordId,
        data: isUpdate ? payload : createData,
        // Keep the cached server updated_at — it is the base for clash detection
        baseUpdatedAt: cached?.updated_at ?? null,
        request: async () =>
          isUpdate
            ? (await api.put(`/milk-records/${recordId}`, payload)).data
            : (await api.post('/milk-records', createData)).data,
      })
      savedIds.add(recordId)
      const saved = queued ? { ...(cached || createData), ...payload } : result
      await db.milkRecords.put(saved)
      if (isCurrent()) {
        records[cowId] = saved
        syncStatus[cowId] = 'saved'
      } else {
        syncStatus[cowId] = 'idle'
      }
    } catch (err: any) {
      syncStatus[cowId] = 'error'
      // 409 — someone already recorded this cow/session/day
      if (err.response?.status === 409) {
        const recorder = err.response.data?.recorded_by_name
        error.value = recorder
          ? `Record already exists (recorded by ${recorder})`
          : err.response.data?.error || 'Record already exists'
        return
      }
      error.value = extractApiError(err)
    }
  }

  // ── Getters ──────────────────────────────────────────────────────────────────

  function getRecord(cowId: string): any {
    return records[cowId] ?? null
  }

  function getStatus(cowId: string): string {
    return syncStatus[cowId] ?? 'idle'
  }

  return {
    records,
    syncStatus,
    loading,
    error,
    offlineUnavailable,
    currentSession,
    currentDate,
    fetchSession,
    fetchCowHistory,
    autoSave,
    getRecord,
    getStatus,
  }
})
