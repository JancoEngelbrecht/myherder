import { ref, reactive, watch } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough } from '../services/offlineWrite'
import { cacheServerRows, connection, offlineWindowFrom } from '../services/syncManager'
import { READ_TIMEOUT_MS, readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { planSessionMerge } from '../utils/localFirstMerge'
import { saveBeforeLeavingFarm } from '../services/beforeLeaveFarm'
import { extractApiError } from '../utils/apiError'
import { isDiscardingUse, type CalfChoice, type MilkUse } from '../utils/calfMilk'

const DEBOUNCE_MS = 1500
const SAMPLE_MAX = 20

/** What the user typed or pressed on one cow's card: a box, the Calf/Use choice, or more. */
export interface SaveFields {
  litres?: number
  sampleNumber?: string | null
  /** Calf or Use pressed (Phase 29): any milker may change it, also on others' milkings. */
  milkUse?: CalfChoice
}

/** The session the card belongs to, plus withdrawal state for the litres. */
export interface SaveContext {
  session: string
  date: string
  discarded?: boolean
  discardReason?: string | null
  sessionTime?: string | null
  /**
   * The milk use a litres save carries (Phase 29): 'withdrawal' on withdrawal, the
   * card's Calf/Use inside the calf days, else the record's own choice or null.
   */
  milkUse?: MilkUse
}

/** One cow's debounced save: the latest values and which of them still need sending. */
interface PendingSave {
  recordId: string
  /** The farm database open when it was typed: never sent under another farm's login. */
  farmDb: string
  session: string
  date: string
  sessionTime: string | null
  litres: number
  discarded: boolean
  discardReason: string | null
  sampleNumber: string | null
  milkUse: MilkUse
  litresDirty: boolean
  sampleDirty: boolean
  /** Only the Calf/Use choice changed: sent alone (an open patch, any milker). */
  useDirty: boolean
}

/** A date as YYYY-MM-DD: SQLite answers a created record with a full timestamp, MariaDB without. */
const day = (value: unknown) => String(value ?? '').slice(0, 10)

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
      ? {
          litres: p.litres,
          milk_discarded: p.discarded,
          discard_reason: p.discardReason,
          milk_use: p.milkUse,
        }
      : {}),
    ...(p.useDirty ? { milk_use: p.milkUse, milk_discarded: isDiscardingUse(p.milkUse) } : {}),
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
  // Records found deleted on the server (404 on an edit) → the new id the typed value
  // continues under: saving again makes a new milking (the server never re-creates an id)
  const renewedIds = new Map<string, string>()
  // Records with litres typed here that are not saved yet (waiting, running or refused)
  const typedLitres = new Set<string>()
  // Renewed records nobody typed litres for (only a sample number): not a milking until then
  const needsLitres = new Set<string>()

  // What the phone did per cow and session (key: cow|session|date), so a server read that
  // was out meanwhile can tell what is newer than its answer
  let tick = 0
  // When a cow's milking was last typed, saved or removed (value of tick)
  const touched: Record<string, number> = {}
  // Saves and deletes running or waiting in a cow's chain
  const writing: Record<string, number> = {}
  // What the screen shows for a cow whose write is not stored yet (null: she is being
  // removed). A write continues after the user left the session; coming back (A → B → A)
  // must show it again, under the same record id, or it would be typed in twice.
  const inFlight = new Map<
    string,
    { token: number; animalId: string; session: string; date: string; record: any | null }
  >()
  let nextToken = 0
  // Record ids this phone deleted (value of tick): an older server answer may still list them
  const removedAt = new Map<string, number>()
  // Cows (key: cow|session|date) whose typed value the server refused and that can still be
  // saved: it exists only on screen, so a load must not replace or remove it
  const unsaved = new Set<string>()
  // 409 messages per cow: one stays after a load (which shows the other worker's record),
  // until that cow is saved or cleared
  const clashes = new Map<string, string>()
  const clashMessage = () => [...clashes.values()].pop() ?? null
  function clearClash(cowId: string) {
    const message = clashes.get(cowId)
    if (message === undefined) return
    clashes.delete(cowId)
    if (error.value === message) error.value = clashMessage()
  }
  // The session whose server rows the phone could not store: they are on screen only, so a
  // refresh must not read their absence from the phone as "deleted elsewhere"
  let cacheFailedFor: string | null = null
  const keyOf = (animalId: string, session: string, date: string) =>
    `${animalId}|${session}|${day(date)}`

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
  // The session whose records are on screen (set once something is shown)
  let shownKey: string | null = null

  // ── Fetch ───────────────────────────────────────────────────────────────────

  // Incremented per fetchSession call: only the latest call may touch the screen state
  let fetchSeq = 0

  /** Whether this phone ever finished a pull: only then is an empty session really empty. */
  async function pulledOnce(): Promise<boolean> {
    try {
      return !!(await db.syncMeta.get('lastPullTimestamp'))?.value
    } catch {
      return false
    }
  }

  /** The session's records kept on this phone, with saves not stored yet laid over them. */
  async function readLocalSession(date: string, session: string): Promise<any[]> {
    const unstored = () =>
      [...inFlight.values()].filter((e) => e.session === session && day(e.date) === day(date))
    // A save that ends while the read runs is in the first list, one that starts in the second
    const before = unstored()
    const rows = await db.milkRecords
      .where('session')
      .equals(session)
      .and((r: any) => day(r.recording_date) === day(date))
      .toArray()
    const byCow = new Map<string, any>(rows.map((r: any) => [r.animal_id, r]))
    for (const e of [...before, ...unstored()]) {
      if (e.record) byCow.set(e.animalId, { ...e.record })
      else byCow.delete(e.animalId)
    }
    return [...byCow.values()]
  }

  function showRows(rows: any[]) {
    const unstored = new Set([...inFlight.values()].map((e) => e.record?.id))
    for (const row of rows) {
      records[row.animal_id] = row
      if (unstored.has(row.id)) syncStatus[row.animal_id] = 'saving'
      else savedIds.add(row.id)
    }
  }

  /** Typed sample number, no saved record: it only becomes a record together with litres. */
  function isDraft(animalId: string, session: string, date: string): boolean {
    const r = records[animalId]
    return (
      !!r &&
      r.litres == null &&
      !savedIds.has(r.id) &&
      !pendingData[animalId] &&
      !writing[keyOf(animalId, session, date)]
    )
  }

  /** The phone holds something newer for this cow than a read that started at `startTick`. */
  function isNewerHere(
    animalId: string,
    recordIds: string[],
    startTick: number,
    queued: Set<string>,
    session: string,
    date: string
  ): boolean {
    const key = keyOf(animalId, session, date)
    return (
      !!pendingData[animalId] ||
      !!debounceTimers[animalId] ||
      !!writing[key] ||
      unsaved.has(key) ||
      (touched[key] ?? 0) > startTick ||
      recordIds.some((id) => queued.has(id))
    )
  }

  /** Remove rows from the phone's copy, except ones that gained unsent changes by now. */
  async function dropLocalRows(ids: string[]) {
    try {
      await db.transaction('rw', db.milkRecords, db.syncQueue, async () => {
        for (const id of ids) {
          if (!(await db.syncQueue.where('id').equals(id).count())) await db.milkRecords.delete(id)
        }
      })
    } catch (e) {
      console.warn('[milk] could not drop local rows', e)
    }
  }

  interface MergeOptions {
    session: string
    date: string
    /** `tick` when the rows were read: anything the phone did after it is newer than them. */
    startTick: number
    queued: { ids: Set<string>; deleted: Set<string> }
    /** The server's list of the session: rows it lacks are gone elsewhere, and rows are cached. */
    fromServer: boolean
    /** The session's rows are older than the history kept on this phone (never cached). */
    tooOld?: boolean
  }

  /**
   * Rows (the server's answer, or the phone's own rows re-read after a sync) meet what the
   * screen shows: typed, saved, removed or queued values stay; everything else becomes the
   * rows'. Rows the phone only holds are never removed by a re-read of the phone.
   */
  async function mergeRows(rows: any[], opts: MergeOptions) {
    const { session, date, startTick, queued, fromServer } = opts
    const shown: Record<string, any> = {}
    for (const [animalId, row] of Object.entries(records)) shown[animalId] = { ...row }
    const plan = planSessionMerge({
      shown,
      server: rows,
      isDraft: (animalId) => isDraft(animalId, session, date),
      isDeleted: (id) => queued.deleted.has(id) || (removedAt.get(id) ?? 0) > startTick,
      isProtected: (animalId, ids) =>
        isNewerHere(animalId, ids, startTick, queued.ids, session, date),
    })
    const toCache = [...plan.take]
    for (const row of plan.take) {
      records[row.animal_id] = row
      savedIds.add(row.id)
      typedLitres.delete(row.id)
      // Newer than a read (of the phone or the server) that is still out
      touched[keyOf(row.animal_id, session, date)] = ++tick
      // A refused edit is replaced by the saved record: its error mark goes with it
      if (syncStatus[row.animal_id] === 'error' && !clashes.has(row.animal_id)) {
        delete syncStatus[row.animal_id]
      }
    }
    for (const { animalId, row, sample, use } of plan.attach) {
      // The cow already has a record on the server: the typed sample becomes an update of it
      savedIds.add(row.id)
      records[animalId] = row
      toCache.push(row)
      if (sample && sample !== (row.sample_number ?? null)) {
        autoSave(animalId, { sampleNumber: sample }, { session, date })
      }
      // So does a Calf/Use choice (not over the server's withdrawal)
      if (
        (use === 'calf' || use === 'used') &&
        use !== row.milk_use &&
        row.milk_use !== 'withdrawal'
      ) {
        autoSave(animalId, { milkUse: use }, { session, date })
      }
    }
    if (!fromServer) {
      if (cacheFailedFor === keyOf('', session, date)) return
      // A record that came from the phone or server and is gone from the phone (deleted on
      // another phone, pulled here) leaves the screen too, unless this phone holds something newer
      for (const animalId of plan.remove) {
        const id = records[animalId]?.id
        if (!id || !savedIds.has(id)) continue
        savedIds.delete(id)
        delete records[animalId]
        delete syncStatus[animalId]
      }
      return
    }
    const gone: string[] = []
    for (const animalId of plan.remove) {
      gone.push(records[animalId].id)
      savedIds.delete(records[animalId].id)
      delete records[animalId]
      delete syncStatus[animalId]
    }
    // Awaited so it cannot land after (and overwrite) a later save, and only rows the
    // screen took: a row saved here meanwhile keeps its newer copy. Best-effort, a
    // caching failure must not look like being offline. A session older than the kept
    // history is not cached: the next pull would prune it, and pulls never refresh it.
    if (!opts.tooOld) {
      await cacheServerRows('milkRecords', toCache, { onlyNewer: true }).catch((e) => {
        cacheFailedFor = keyOf('', session, date)
        console.warn('[milk] offline cache failed', e)
      })
    }
    if (gone.length) await dropLocalRows(gone)
  }

  /**
   * After a sync pushed or pulled milk records: show what the phone holds now for the
   * session on screen (the server's decisions: the surviving record of a clash, a discard
   * flag). Same rules as a server answer, so a value being typed, saved or queued stays.
   */
  async function refreshFromPhone() {
    if (!shownKey || !currentDate.value || !currentSession.value) return
    const seq = fetchSeq
    const sameDb = sameFarmDb()
    const date = currentDate.value
    const session = currentSession.value
    const key = shownKey
    try {
      // Older than the history kept here: its rows come from the server and are not on the phone
      const keptFrom = await offlineWindowFrom('milkRecords')
      if (keptFrom && date < keptFrom) return
      const startTick = tick
      const queuedNow = await watchQueued('milkRecords')
      const rows = await readLocalSession(date, session)
      const queued = await queuedNow()
      if (seq !== fetchSeq || !sameDb() || key !== shownKey) return
      await mergeRows(rows, { session, date, startTick, queued, fromServer: false })
    } catch (e) {
      console.warn('[milk] could not refresh from the phone', e)
    }
  }

  /** Another farm's login on this app (no page reload): nothing of the old session may stay. */
  function forgetSession() {
    Object.keys(records).forEach((k) => delete records[k])
    Object.keys(syncStatus).forEach((k) => delete syncStatus[k])
    inFlight.clear()
    removedAt.clear()
    Object.keys(touched).forEach((k) => delete touched[k])
  }

  /**
   * Show the session from the phone at once, then let the server's answer update it.
   * `force`: ask the server even when the connection is weak (the farmer tapped Retry).
   * Reloading the session already on screen keeps its records, drafts and statuses, and
   * merges the phone's rows into them.
   */
  async function fetchSession(date: string, session: string, opts: { force?: boolean } = {}) {
    const seq = ++fetchSeq
    const isLatest = () => seq === fetchSeq
    const sameDb = sameFarmDb()
    const key = `${db.name}|${date}|${session}`
    const same = shownKey === key
    const otherFarm = !!shownKey && !shownKey.startsWith(`${db.name}|`)

    let flushed: Promise<void> = Promise.resolve()
    if (!same) {
      loading.value = true
      error.value = null
      offlineUnavailable.value = false
      offlineLocal.value = false
      // Outstanding debounce timers end here: their saves start now (not awaited: the
      // phone's data shows without waiting on a hanging link), and the server read below
      // waits for them so a record just removed cannot come back
      Object.values(debounceTimers).forEach(clearTimeout)
      Object.keys(debounceTimers).forEach((k) => delete debounceTimers[k])
      flushed = flushPending()
      currentSession.value = session
      currentDate.value = date
      unsaved.clear()
      clashes.clear()
      cacheFailedFor = null
      if (otherFarm) forgetSession()
      else {
        Object.keys(records).forEach((k) => delete records[k])
        Object.keys(syncStatus).forEach((k) => delete syncStatus[k])
      }
      shownKey = null
    }
    const settled = Promise.allSettled([flushed, ...Object.values(persistChains)])

    // Older than the history kept on this phone: other cows' records may exist on the
    // server, so until it answers the session is read-only (entries would duplicate)
    let keptFrom: string | null = null
    try {
      keptFrom = await offlineWindowFrom('milkRecords')
    } catch (e) {
      // Unreadable: treat the session as inside the kept history; the server read still runs
      console.warn('[milk] could not read the kept history window', e)
    }
    if (!isLatest()) return
    const tooOld = !!keptFrom && date < keptFrom
    if (same && tooOld) loading.value = true

    let startTick = 0
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
    let phoneStart = 0
    let phoneQueued: Awaited<ReturnType<typeof watchQueued>> | null = null
    let localShown = false
    let stopNote = () => {}

    try {
      const outcome = await readLocalFirst<any[]>({
        isLatest,
        force: opts.force,
        // A phone that never finished a pull has no trustworthy milk data: it waits for the server
        local: async () => {
          if (tooOld || !(await pulledOnce())) return null
          phoneStart = tick
          phoneQueued = await watchQueued('milkRecords')
          return readLocalSession(date, session)
        },
        remote: async (config) => {
          await settled
          startTick = tick
          queuedNow = await watchQueued('milkRecords')
          const { data } = await api.get('/milk-records', { params: { date, session }, ...config })
          return data
        },
        apply: async (rows, { fromCache }) => {
          if (!fromCache) {
            const queued = await queuedNow!()
            if (!isLatest() || !sameDb()) return
            shownKey = key
            await mergeRows(rows, { session, date, startTick, queued, fromServer: true, tooOld })
            return
          }
          if (same) {
            const queued = await phoneQueued!()
            if (!isLatest() || !sameDb()) return
            await mergeRows(rows, {
              session,
              date,
              startTick: phoneStart,
              queued,
              fromServer: false,
            })
          } else showRows(rows)
          localShown = true
          shownKey = key
          loading.value = false
          // The phone is on screen: say so the moment the connection is not online, without
          // waiting for the server read (which waits for saves that may be hanging)
          stopNote = watch(
            connection,
            (state) => {
              if (state !== 'online' && isLatest() && !tooOld) offlineLocal.value = true
            },
            { immediate: true }
          )
        },
      })
      stopNote()
      if (outcome.stale || !isLatest()) return
      if (outcome.source === 'server') {
        error.value = clashMessage()
        offlineLocal.value = false
        offlineUnavailable.value = false
        return
      }
      // No answer from the server: work from the phone's data
      if (!localShown && !same) {
        const rows = await readLocalSession(date, session)
        if (!isLatest() || !sameDb()) return
        showRows(rows)
      }
      shownKey = key
      const refused = outcome.error != null && !outcome.noAnswer
      offlineUnavailable.value = tooOld
      offlineLocal.value = !tooOld && !refused
      if (tooOld)
        error.value = refused ? extractApiError(outcome.error) : 'errors.milkOfflineTooOld'
      else error.value = refused ? extractApiError(outcome.error) : clashMessage()
    } finally {
      stopNote()
      if (isLatest()) loading.value = false
    }
  }

  async function fetchCowHistory(cowId: string) {
    const sameDb = sameFarmDb()
    const local = () => db.milkRecords.where('animal_id').equals(cowId).toArray()
    // Not online: the phone's rows at once, no request
    if (connection.value !== 'online') return local()
    try {
      const { data } = await api.get('/milk-records', {
        params: { animal_id: cowId },
        timeout: READ_TIMEOUT_MS,
      })
      // Another farm's login by now: this answer belongs to no screen here
      if (!sameDb()) return []
      // Only rows the phone keeps — older ones would be pruned by the next pull
      const keptFrom = await offlineWindowFrom('milkRecords')
      const keep = keptFrom ? data.filter((r: any) => (r.recording_date || '') >= keptFrom) : data
      await cacheServerRows('milkRecords', keep, { onlyNewer: true }).catch((e) =>
        console.warn('[milk] offline cache failed', e)
      )
      return data
    } catch (err) {
      if (!sameDb()) return []
      error.value = extractApiError(err)
      return local()
    }
  }

  // ── Auto-save ────────────────────────────────────────────────────────────────

  function autoSave(cowId: string, fields: SaveFields, ctx: SaveContext) {
    if (offlineUnavailable.value) {
      syncStatus[cowId] = 'error'
      return
    }
    touched[keyOf(cowId, ctx.session, ctx.date)] = ++tick
    unsaved.delete(keyOf(cowId, ctx.session, ctx.date))
    const discarded = ctx.discarded ?? false
    const discardReason = ctx.discardReason ?? null
    const hasLitres = fields.litres !== undefined
    const hasSample = fields.sampleNumber !== undefined
    const hasUse = fields.milkUse !== undefined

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
      // The card's use goes with the litres; without one the record keeps its own
      if (ctx.milkUse !== undefined) next.milk_use = ctx.milkUse
    } else if (prev?.litresDirty) {
      next.litres = prev.litres
      next.milk_discarded = prev.discarded
      next.discard_reason = prev.discardReason
      next.milk_use = prev.milkUse
    }
    // Calf or Use pressed (or still waiting to be sent): never over a withdrawal
    if (hasUse && next.milk_use !== 'withdrawal') next.milk_use = fields.milkUse
    else if (prev?.useDirty && next.milk_use !== 'withdrawal') next.milk_use = prev.milkUse
    if (next.milk_use !== undefined && next.milk_use !== null && next.milk_use !== 'withdrawal') {
      next.milk_discarded = isDiscardingUse(next.milk_use)
      next.discard_reason = null
    }
    if (hasSample) next.sample_number = normaliseSample(fields.sampleNumber)
    else if (prev?.sampleDirty) next.sample_number = prev.sampleNumber
    records[cowId] = next

    // A sample number or a Calf/Use choice alone can't make a record: it needs litres
    // (saving 0 would add a fake milking). Keep it on the screen; the litres save takes it.
    if (!savedIds.has(recordId) && next.litres == null) {
      syncStatus[cowId] = 'idle'
      return
    }
    syncStatus[cowId] = 'saving'

    // Keep pendingData up-to-date with the latest values so flushPending can
    // fire an immediate write if the user navigates away before the debounce fires.
    const pending: PendingSave = {
      recordId,
      farmDb: db.name,
      session: ctx.session,
      date: ctx.date,
      sessionTime: ctx.sessionTime ?? null,
      litres: next.litres,
      discarded: next.milk_discarded ?? discarded,
      discardReason: next.discard_reason ?? null,
      sampleNumber: next.sample_number ?? null,
      milkUse: next.milk_use ?? null,
      litresDirty: hasLitres || !!prev?.litresDirty,
      sampleDirty: hasSample || !!prev?.sampleDirty,
      useDirty: hasUse || !!prev?.useDirty,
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

  // Switching farm or logging out: save what still waits, and let running saves end
  saveBeforeLeavingFarm('milkRecords', async () => {
    // Again while something is left (a value typed while the first saves ran), within reason
    const left = () => Object.keys(pendingData).length || Object.keys(writing).length
    for (let round = 0; round < 5 && left(); round++) {
      await flushPending()
      await Promise.all(Object.values(persistChains))
    }
  })

  function _persist(cowId: string, pending: PendingSave): Promise<void> {
    if (pending.litresDirty) typedLitres.add(pending.recordId)
    // The screen's copy now: once the user leaves the session it is gone, but the write
    // still needs its clash base, and a return to the session must show the save
    const shown = records[cowId]?.id === pending.recordId ? { ...records[cowId] } : null
    const identity = {
      id: pending.recordId,
      animal_id: cowId,
      session: pending.session,
      recording_date: pending.date,
    }
    return _chain(cowId, pending.session, pending.date, () => _write(cowId, pending, shown), {
      record: shown ?? withPending(identity, pending),
    })
  }

  /**
   * Run one cow's writes strictly one after another (a delete waits for her create).
   * `shows`: what the session's screen shows for her until the write is stored.
   */
  function _chain(
    cowId: string,
    session: string,
    date: string,
    step: () => Promise<void>,
    shows: { record: any | null }
  ): Promise<void> {
    const key = keyOf(cowId, session, date)
    const token = ++nextToken
    writing[key] = (writing[key] ?? 0) + 1
    inFlight.set(key, { token, animalId: cowId, session, date: day(date), record: shows.record })
    const farmDb = db.name
    const run = (persistChains[cowId] || Promise.resolve())
      // Never save or delete this farm's milking under another farm's login
      .then(() => (db.name === farmDb ? step() : undefined))
      .finally(() => {
        if (--writing[key] === 0) delete writing[key]
        if (inFlight.get(key)?.token === token) inFlight.delete(key)
        touched[key] = ++tick
      })
    persistChains[cowId] = run.catch(() => {})
    return run
  }

  async function _write(cowId: string, p: PendingSave, shown: Record<string, any> | null) {
    const { session, date } = p
    const recordId = renewedIds.get(p.recordId) ?? p.recordId
    if (replacedIds.has(recordId)) return
    // Leaving a farm saves everything first; whatever still slipped through must not be
    // sent or queued under the other farm
    if (p.farmDb !== db.name) {
      console.warn('[milk] a save typed in another farm was dropped', recordId)
      return
    }
    // Never bring a deleted milking back with its old litres just for a sample number
    if (p.litresDirty) needsLitres.delete(recordId)
    else if (needsLitres.has(recordId)) return
    const isUpdate = savedIds.has(recordId)
    const litresFields = {
      litres: Math.round(Number(p.litres) * 100) / 100,
      milk_discarded: p.discarded,
      discard_reason: p.discardReason || null,
      milk_use: p.milkUse ?? null,
    }
    // An update sends only what changed: a sample-number edit leaves litres alone, and a
    // Calf/Use press sends only milk_use (any milker may, also on someone else's milking)
    const payload: Record<string, any> = {
      ...(p.litresDirty ? litresFields : {}),
      ...(p.useDirty && !p.litresDirty ? { milk_use: p.milkUse } : {}),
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
    const loaded = shown ?? (records[cowId]?.id === recordId ? { ...records[cowId] } : null)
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
      // Another farm was opened while the request ran: the server has it, its row is not for here
      if (db.name !== p.farmDb) return
      savedIds.add(recordId)
      typedLitres.delete(recordId)
      unsaved.delete(keyOf(cowId, session, date))
      // Queued update without a cached copy: only what is known for sure. createData
      // would invent session_time/captured_at (= now) for a milking done earlier.
      const identity = { id: recordId, animal_id: cowId, session, recording_date: date }
      const base = cached || (isUpdate ? identity : createData)
      const saved = queued ? { ...base, ...body } : result
      // Queued: the device's copy follows the use the way the server will
      if (queued && 'milk_use' in body) saved.milk_discarded = isDiscardingUse(saved.milk_use)
      await db.milkRecords.put(saved)
      // The box was cleared while this write was in flight: a delete follows, don't show it again
      if (isCurrent() && records[cowId]?.id === recordId) {
        // Edits typed while this write was in flight are still waiting: keep them on screen
        const waiting = pendingData[cowId]?.recordId === recordId ? pendingData[cowId] : null
        records[cowId] = waiting ? withPending(saved, waiting) : saved
        syncStatus[cowId] = waiting ? 'saving' : 'saved'
      }
      if (isCurrent()) clearClash(cowId)
    } catch (err: any) {
      // The session may have changed since: its cards must not show this cow's failure
      if (isCurrent()) syncStatus[cowId] = 'error'
      // 409 — someone already recorded this cow/session/day
      if (err.response?.status === 409) {
        const recorder = err.response.data?.recorded_by_name
        error.value = recorder
          ? `Record already exists (recorded by ${recorder})`
          : err.response.data?.error || 'Record already exists'
        unsaved.delete(keyOf(cowId, session, date))
        if (isCurrent()) {
          clashes.delete(cowId)
          clashes.set(cowId, error.value!)
        }
        const existingId = err.response.data?.id
        if (!isUpdate && typeof existingId === 'string' && existingId !== recordId) {
          await _adoptExisting(cowId, recordId, existingId, isCurrent)
        }
        return
      }
      // Deleted on another phone: the typed litres are stored nowhere, so they stay and
      // continue as a new milking (retype or correct them to save)
      // (only when the app itself says so: a bare 404 page says nothing about the record)
      if (err.response?.status === 403) typedLitres.delete(recordId)
      else if (p.litresDirty) typedLitres.add(recordId)
      if (isUpdate && err.response?.status === 404 && err.response.data?.error) {
        await _renewDeleted(cowId, recordId)
      }
      // The refused value exists only on screen: later loads keep it until saved, retyped or
      // cleared. Not an edit of someone else's record (403): the next load shows that record.
      const hopeless = isUpdate && err.response?.status === 403
      const shownId = renewedIds.get(recordId) ?? recordId
      if (!hopeless && isCurrent() && records[cowId]?.id === shownId && !needsLitres.has(shownId))
        unsaved.add(keyOf(cowId, session, date))
      error.value = extractApiError(err)
    }
  }

  /**
   * The server no longer has this record: litres typed for it go on under a new id. With only
   * a sample number typed, the old litres go and the number stays as a draft.
   */
  async function _renewDeleted(cowId: string, deletedId: string) {
    const id = uuidv4()
    renewedIds.set(deletedId, id)
    savedIds.delete(deletedId)
    const waiting = pendingData[cowId]?.recordId === deletedId ? pendingData[cowId] : null
    if (waiting) waiting.recordId = id
    const keepLitres = typedLitres.delete(deletedId) || !!waiting?.litresDirty
    if (keepLitres) typedLitres.add(id)
    else needsLitres.add(id)
    const card = records[cowId]
    if (card?.id === deletedId) {
      records[cowId] = keepLitres
        ? { ...card, id }
        : {
            id,
            animal_id: cowId,
            session: card.session,
            recording_date: card.recording_date,
            sample_number: card.sample_number ?? null,
          }
    }
    await dropLocalRows([deletedId])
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
      const { data } = await api.get(`/milk-records/${existingId}`, { timeout: READ_TIMEOUT_MS })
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
    touched[keyOf(cowId, rec.session, rec.recording_date)] = ++tick
    removedAt.set(rec.id, tick)
    unsaved.delete(keyOf(cowId, rec.session, rec.recording_date))
    if (debounceTimers[cowId]) {
      clearTimeout(debounceTimers[cowId])
      delete debounceTimers[cowId]
    }
    delete pendingData[cowId]

    const sample = rec.sample_number ?? null
    // A Calf/Use choice stays too: retyping the litres keeps what the worker chose
    const use = rec.milk_use === 'calf' || rec.milk_use === 'used' ? rec.milk_use : null
    const draft =
      sample || use
        ? {
            id: uuidv4(),
            animal_id: cowId,
            session: rec.session,
            recording_date: rec.recording_date,
            sample_number: sample,
            ...(use ? { milk_use: use } : {}),
          }
        : null
    if (draft) records[cowId] = draft
    else delete records[cowId]
    syncStatus[cowId] = 'saving'

    const { session, recording_date: date } = rec
    const isCurrent = () => session === currentSession.value && day(date) === currentDate.value
    // What the screen shows now: put the record back only if nothing was typed since
    const untouched = () =>
      isCurrent() && records[cowId]?.id === draft?.id && records[cowId]?.litres == null

    const run = _chain(
      cowId,
      session,
      date,
      async () => {
        // Never reached the server or the queue (only a draft, or its create failed).
        // After a 409 the create never existed either: the other worker's record stays.
        // A save of her that ran before this may have moved to a new id (404)
        const id = renewedIds.get(rec.id) ?? rec.id
        if (!savedIds.has(id)) {
          if (untouched()) syncStatus[cowId] = 'removed'
          if (isCurrent()) clearClash(cowId)
          return
        }
        try {
          await _delete(id)
          if (untouched()) syncStatus[cowId] = 'removed'
          if (isCurrent()) clearClash(cowId)
        } catch (err) {
          removedAt.delete(rec.id)
          if (untouched()) {
            records[cowId] = { ...rec, id }
            syncStatus[cowId] = 'error'
          }
          error.value = extractApiError(err)
        }
      },
      { record: draft }
    )
    return run
  }

  /**
   * Delete one saved milk record (Milk History). Runs after any save of the same cow
   * still in flight. Throws on a refusal (e.g. 403) so the screen can say so.
   */
  function deleteById(record: {
    id: string
    animal_id: string
    session?: string
    recording_date?: string
  }): Promise<void> {
    return _chain(
      record.animal_id,
      record.session ?? '',
      record.recording_date ?? '',
      async () => {
        await _delete(record.id)
        if (records[record.animal_id]?.id === record.id) {
          delete records[record.animal_id]
          delete syncStatus[record.animal_id]
        }
      },
      { record: null }
    )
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
    removedAt.set(id, ++tick)
    await db.milkRecords.delete(id)
  }

  // ── Getters ──────────────────────────────────────────────────────────────────

  function getRecord(cowId: string): any {
    return records[cowId] ?? null
  }

  function getStatus(cowId: string): string {
    return syncStatus[cowId] ?? 'idle'
  }

  /**
   * Typed values that exist only on screen and go when it shows another session: refused by
   * the server, or a sample number still without litres. (A waiting save is sent first.)
   */
  function wouldLose(): boolean {
    return (
      unsaved.size > 0 || Object.values(records).some((r) => r.litres == null && !!r.sample_number)
    )
  }

  /**
   * Something in the session on screen is not settled: not stored yet, or it shows an error
   * the worker may not have seen (e.g. another worker's record won, 409).
   */
  function hasUnsaved(): boolean {
    return (
      Object.keys(pendingData).length > 0 ||
      Object.keys(writing).length > 0 ||
      Object.values(syncStatus).includes('error') ||
      wouldLose()
    )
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
    refreshFromPhone,
    fetchCowHistory,
    autoSave,
    removeRecord,
    deleteById,
    getRecord,
    getStatus,
    hasUnsaved,
    wouldLose,
  }
})
