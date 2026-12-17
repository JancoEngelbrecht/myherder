import { ref, reactive } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { cacheServerRows, offlineWindowFrom, isOfflineError } from '../services/syncManager'
import { extractApiError } from '../utils/apiError'

const DEBOUNCE_MS = 1500
const SAMPLE_MAX = 20

/** What the user typed on one cow's card: either box, or both. */
export interface SaveFields {
  litres?: number
  sampleNumber?: string | null
}

/** The session the card belongs to, plus withdrawal state for the litres. */
export interface SaveContext {
  session: string
  date: string
  discarded?: boolean
  discardReason?: string | null
  sessionTime?: string | null
}

/** One cow's debounced save: the latest values and which of them still need sending. */
interface PendingSave {
  recordId: string
  session: string
  date: string
  sessionTime: string | null
  litres: number
  discarded: boolean
  discardReason: string | null
  sampleNumber: string | null
  litresDirty: boolean
  sampleDirty: boolean
}

/** Trimmed, in capitals, max 20 chars (same as the server stores it); blank → null. */
function normaliseSample(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim().toUpperCase().slice(0, SAMPLE_MAX)
  return trimmed || null
}

/** A saved record with the not-yet-sent fields of a pending save laid over it. */
function withPending(saved: Record<string, any>, p: PendingSave): Record<string, any> {
  return {
    ...saved,
    ...(p.litresDirty
      ? { litres: p.litres, milk_discarded: p.discarded, discard_reason: p.discardReason }
      : {}),
    ...(p.sampleDirty ? { sample_number: p.sampleNumber } : {}),
  }
}

export const useMilkRecordsStore = defineStore('milkRecords', () => {
  // Map: animal_id → record (for the currently viewed session/date)
  const records = reactive<Record<string, any>>({})
  // Map: animal_id → 'idle' | 'saving' | 'saved' | 'removed' | 'error'
  const syncStatus = reactive<Record<string, string>>({})
  // Non-reactive debounce timers: animal_id → timeoutId
  const debounceTimers: Record<string, ReturnType<typeof setTimeout>> = {}
  // Non-reactive pending writes: animal_id → latest values to save (kept in sync with debounceTimers)
  const pendingData: Record<string, PendingSave> = {}
  // Record ids the server has (or that are queued for it) — later saves are updates
  const savedIds = new Set<string>()
  // Per-cow promise chain: saves for one cow run strictly in order, so an edit
  // never overtakes the create of the same record
  const persistChains: Record<string, Promise<void>> = {}
  // Client ids whose create got a 409 (the cow already had a record): saves still
  // carrying one were typed against a record that will never exist, so they are dropped
  const replacedIds = new Set<string>()

  const loading = ref(false)
  const error = ref<string | null>(null)
  // Offline and the session is older than the history kept on this phone:
  // its records are unknown here, so entries are refused (they would duplicate)
  const offlineUnavailable = ref(false)
  // Offline inside the kept history: the session shows the records on this phone and
  // entries are queued as usual. A calm notice, not an error.
  const offlineLocal = ref(false)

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
    offlineLocal.value = false

    // Cancel all outstanding debounce timers before switching context so no
    // stale writes fire after the session clears.
    Object.values(debounceTimers).forEach(clearTimeout)
    Object.keys(debounceTimers).forEach((k) => delete debounceTimers[k])

    // Flush any remaining pending writes BEFORE switching context and querying.
    // currentDate/currentSession still hold the OLD values here, so _persist's
    // second guard will match and correctly update records for the old context
    // (which we're about to clear anyway).
    await flushPending()
    // A delete (or save) still running must land before the server is read, or a
    // record just removed would come back from the server for a moment
    await Promise.all(Object.values(persistChains))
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
      } else if (isOfflineError(err)) {
        offlineLocal.value = true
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

  function autoSave(cowId: string, fields: SaveFields, ctx: SaveContext) {
    if (offlineUnavailable.value) {
      syncStatus[cowId] = 'error'
      return
    }
    const discarded = ctx.discarded ?? false
    const discardReason = ctx.discardReason ?? null
    const hasLitres = fields.litres !== undefined
    const hasSample = fields.sampleNumber !== undefined

    // Capture the record ID NOW while the context is still correct. By the time
    // the debounce fires the user may have switched date/session, making
    // records[cowId] belong to a different context. A new record gets its id
    // here (client-generated, so retries and offline sync converge on it).
    const recordId: string = records[cowId]?.id ?? uuidv4()

    // Optimistically update the local record so the inputs reflect the user's
    // typing immediately instead of waiting for the debounce + API round-trip.
    const next: Record<string, any> = records[cowId]
      ? { ...records[cowId] }
      : { id: recordId, animal_id: cowId, session: ctx.session, recording_date: ctx.date }
    // Fields typed since the last save stay dirty until the debounced write sends them.
    // Their values come from the pending save, not records[cowId]: an earlier write that
    // finished meanwhile may have put the server's older copy there.
    const prev = pendingData[cowId]?.recordId === recordId ? pendingData[cowId] : null
    if (hasLitres) {
      next.litres = fields.litres
      next.milk_discarded = discarded
      next.discard_reason = discardReason
    } else if (prev?.litresDirty) {
      next.litres = prev.litres
      next.milk_discarded = prev.discarded
      next.discard_reason = prev.discardReason
    }
    if (hasSample) next.sample_number = normaliseSample(fields.sampleNumber)
    else if (prev?.sampleDirty) next.sample_number = prev.sampleNumber
    records[cowId] = next

    // A sample number alone can't make a record: it needs litres (saving 0 would add a
    // fake milking). Keep it on the screen; the litres save takes it along.
    if (!savedIds.has(recordId) && next.litres == null) {
      syncStatus[cowId] = 'idle'
      return
    }
    syncStatus[cowId] = 'saving'

    // Keep pendingData up-to-date with the latest values so flushPending can
    // fire an immediate write if the user navigates away before the debounce fires.
    const pending: PendingSave = {
      recordId,
      session: ctx.session,
      date: ctx.date,
      sessionTime: ctx.sessionTime ?? null,
      litres: next.litres,
      discarded: next.milk_discarded ?? discarded,
      discardReason: next.discard_reason ?? null,
      sampleNumber: next.sample_number ?? null,
      litresDirty: hasLitres || !!prev?.litresDirty,
      sampleDirty: hasSample || !!prev?.sampleDirty,
    }
    pendingData[cowId] = pending

    if (debounceTimers[cowId]) {
      clearTimeout(debounceTimers[cowId])
    }

    debounceTimers[cowId] = setTimeout(() => {
      delete debounceTimers[cowId]
      delete pendingData[cowId]
      _persist(cowId, pending)
    }, DEBOUNCE_MS)
  }

  /** @private Flush all pending debounced writes immediately. Internal — not exported. */
  // Immediately fire all pending debounced writes and await their completion.
  // Called at the start of fetchSession so no data is lost when navigating between dates.
  async function flushPending() {
    const entries = Object.entries(pendingData)
    if (entries.length === 0) return

    const promises: Promise<void>[] = []
    for (const [cowId, pending] of entries) {
      if (debounceTimers[cowId]) {
        clearTimeout(debounceTimers[cowId])
        delete debounceTimers[cowId]
      }
      delete pendingData[cowId]
      promises.push(_persist(cowId, pending))
    }
    await Promise.all(promises)
  }

  function _persist(cowId: string, pending: PendingSave): Promise<void> {
    return _chain(cowId, () => _write(cowId, pending))
  }

  /** Run one cow's writes strictly one after another (a delete waits for her create). */
  function _chain(cowId: string, step: () => Promise<void>): Promise<void> {
    const run = (persistChains[cowId] || Promise.resolve()).then(step)
    persistChains[cowId] = run.catch(() => {})
    return run
  }

  async function _write(cowId: string, p: PendingSave) {
    const { recordId, session, date } = p
    if (replacedIds.has(recordId)) return
    const isUpdate = savedIds.has(recordId)
    const litresFields = {
      litres: Math.round(Number(p.litres) * 100) / 100,
      milk_discarded: p.discarded,
      discard_reason: p.discardReason || null,
    }
    // An update sends only what changed: a sample-number edit leaves litres alone
    const payload: Record<string, any> = {
      ...(p.litresDirty ? litresFields : {}),
      ...(p.sampleDirty ? { sample_number: p.sampleNumber } : {}),
    }
    const createData = {
      id: recordId,
      animal_id: cowId,
      session,
      recording_date: date,
      session_time: p.sessionTime || new Date().toTimeString().slice(0, 5),
      // Withdrawal is judged at capture time, even if this syncs days later
      captured_at: new Date().toISOString(),
      ...litresFields,
      sample_number: p.sampleNumber,
    }
    const body = isUpdate ? payload : createData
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
        data: body,
        // Keep the cached server updated_at — it is the base for clash detection
        baseUpdatedAt: cached?.updated_at ?? null,
        request: async (config) =>
          isUpdate
            ? (await api.put(`/milk-records/${recordId}`, payload, config)).data
            : (await api.post('/milk-records', createData, config)).data,
      })
      savedIds.add(recordId)
      // Queued update without a cached copy: only what is known for sure. createData
      // would invent session_time/captured_at (= now) for a milking done earlier.
      const identity = { id: recordId, animal_id: cowId, session, recording_date: date }
      const base = cached || (isUpdate ? identity : createData)
      const saved = queued ? { ...base, ...body } : result
      await db.milkRecords.put(saved)
      // The box was cleared while this write was in flight: a delete follows, don't show it again
      if (isCurrent() && records[cowId]?.id === recordId) {
        // Edits typed while this write was in flight are still waiting: keep them on screen
        const waiting = pendingData[cowId]?.recordId === recordId ? pendingData[cowId] : null
        records[cowId] = waiting ? withPending(saved, waiting) : saved
        syncStatus[cowId] = waiting ? 'saving' : 'saved'
      } else if (!isCurrent()) {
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
        const existingId = err.response.data?.id
        if (!isUpdate && typeof existingId === 'string' && existingId !== recordId) {
          await _adoptExisting(cowId, recordId, existingId, isCurrent)
        }
        return
      }
      error.value = extractApiError(err)
    }
  }

  /**
   * The cow already had a record for this session (409 on create): from now on this
   * screen edits that record instead of re-sending a create that can only fail again.
   * Saves typed before the 409 are dropped (they were meant as a new milking), and the
   * screen shows the server's values.
   */
  async function _adoptExisting(
    cowId: string,
    clientId: string,
    existingId: string,
    isCurrent: () => boolean
  ) {
    replacedIds.add(clientId)
    savedIds.add(existingId)
    if (pendingData[cowId]?.recordId === clientId) {
      clearTimeout(debounceTimers[cowId])
      delete debounceTimers[cowId]
      delete pendingData[cowId]
    }
    // Point the card at the server record right away, so typing during the fetch below
    // already becomes an edit of it
    if (isCurrent() && records[cowId]?.id === clientId) {
      records[cowId] = { ...records[cowId], id: existingId }
    }
    try {
      const { data } = await api.get(`/milk-records/${existingId}`)
      await cacheServerRows('milkRecords', [data]).catch((e) =>
        console.warn('[milk] offline cache failed', e)
      )
      if (isCurrent() && records[cowId]?.id === existingId) {
        const waiting = pendingData[cowId]?.recordId === existingId ? pendingData[cowId] : null
        records[cowId] = waiting ? withPending(data, waiting) : data
      }
    } catch (e) {
      // The id is known, so later edits still go to the right record
      console.warn('[milk] could not load the existing record', e)
    }
  }

  // ── Remove ───────────────────────────────────────────────────────────────────

  /**
   * The litres box was cleared: the cow has no milking for this session. A save still
   * waiting is dropped; a record the server has (or that is queued) is deleted, after any
   * write of it still in flight. A sample number typed for her stays on screen as a
   * draft (it needs litres to be saved), under a new id: the server never re-creates
   * a deleted id.
   */
  function removeRecord(cowId: string): Promise<void> {
    const rec = records[cowId]
    if (!rec) return Promise.resolve()
    if (debounceTimers[cowId]) {
      clearTimeout(debounceTimers[cowId])
      delete debounceTimers[cowId]
    }
    delete pendingData[cowId]

    const sample = rec.sample_number ?? null
    const draft = sample
      ? {
          id: uuidv4(),
          animal_id: cowId,
          session: rec.session,
          recording_date: rec.recording_date,
          sample_number: sample,
        }
      : null
    if (draft) records[cowId] = draft
    else delete records[cowId]
    syncStatus[cowId] = 'saving'

    const { session, recording_date: date } = rec
    const isCurrent = () => session === currentSession.value && date === currentDate.value
    // What the screen shows now: put the record back only if nothing was typed since
    const untouched = () =>
      isCurrent() && records[cowId]?.id === draft?.id && records[cowId]?.litres == null

    const run = _chain(cowId, async () => {
      // Never reached the server or the queue (only a draft, or its create failed).
      // After a 409 the create never existed either: the other worker's record stays.
      if (!savedIds.has(rec.id)) {
        if (untouched()) syncStatus[cowId] = 'removed'
        return
      }
      try {
        await _delete(rec.id)
        if (untouched()) syncStatus[cowId] = 'removed'
      } catch (err) {
        if (untouched()) {
          records[cowId] = rec
          syncStatus[cowId] = 'error'
        }
        error.value = extractApiError(err)
      }
    })
    return run
  }

  /**
   * Delete one saved milk record (Milk History). Runs after any save of the same cow
   * still in flight. Throws on a refusal (e.g. 403) so the screen can say so.
   */
  function deleteById(record: { id: string; animal_id: string }): Promise<void> {
    return _chain(record.animal_id, async () => {
      await _delete(record.id)
      if (records[record.animal_id]?.id === record.id) {
        delete records[record.animal_id]
        delete syncStatus[record.animal_id]
      }
    })
  }

  /** @private Delete on the server (or queue it offline) and drop the local copy. */
  async function _delete(id: string) {
    try {
      await writeThrough({
        entityType: 'milkRecords',
        action: 'delete',
        id,
        data: { id },
        request: async (config) => (await api.delete(`/milk-records/${id}`, config)).data,
      })
    } catch (err: any) {
      // Already gone on the server (deleted on another phone): same outcome
      if (err?.response?.status !== 404) throw err
    }
    savedIds.delete(id)
    await db.milkRecords.delete(id)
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
    offlineLocal,
    currentSession,
    currentDate,
    fetchSession,
    fetchCowHistory,
    autoSave,
    removeRecord,
    deleteById,
    getRecord,
    getStatus,
  }
})
