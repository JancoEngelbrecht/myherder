import { ref, reactive, computed } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough, writeThroughBatch } from '../services/offlineWrite'
import { cacheServerRows, connection, isOfflineError } from '../services/syncManager'
import { READ_TIMEOUT_MS, readLocalFirst, sameFarmDb, watchQueued } from '../services/offlineRead'
import { extractApiError } from '../utils/apiError'
import { byDateDesc, filterBreedingEvents, withJoinedNames } from '../utils/breedingEventListFilter'
import { createChangeLog } from '../utils/changeLog'
import { NotOnPhoneError, mayRead, phoneFinishedPull } from '../utils/phoneRead'
import { useAnimalsStore } from './animals'
import { useSpeciesStore } from './species'
import {
  STATUS_TRANSITIONS,
  HEIFER_EVENTS,
  PREGNANCY_END_EVENTS,
  dismissedAlerts,
} from '../config/breedingEventTypes'
import { useBreedingAlertsStore } from './breedingAlerts'
import { deriveUpcoming, type AlertWindows } from '../utils/breedingUpcoming'
import { BIRTH_EVENT_TYPES, latestBirthDay } from '../utils/calfMilk'

const FINAL_STATUSES = ['sold', 'dead']

export const useBreedingEventsStore = defineStore('breedingEvents', () => {
  const events = ref<any[]>([])
  const total = ref(0)
  const upcoming = reactive({
    heats: [] as any[],
    calvings: [] as any[],
    pregChecks: [] as any[],
    dryOffs: [] as any[],
    needsAttention: [] as any[],
    heifersReady: [] as any[],
  })
  const loading = ref(false)
  const error = ref<string | null>(null)

  // ── Reads: the phone first, the server's answer after ─────────────────────────
  //
  // Permission: without can_log_breeding the server refuses every read, so nothing is asked
  // and none of the phone's rows are shown (a shared phone may hold another worker's).
  // "Nothing here" is only said once the phone finished a pull; before that the screen
  // waits for the server, and without an answer says the data is not on this phone yet.

  // True when the last read had no usable data on the phone and no answer from the server
  const notOnPhone = ref(false)
  const upcomingLoading = ref(false)
  const upcomingNotOnPhone = ref(false)

  // What this phone saved, created or removed while a read was out: the answer is older
  const log = createChangeLog()
  // Only the latest list read applies; per-animal reads (plain) count on their own
  let listSeq = 0
  let plainSeq = 0
  let upcomingSeq = 0
  // The server's clock and the phone's may differ: an event saved this much after a
  // request began is not "deleted elsewhere" just because its answer lacks it
  const SNAPSHOT_MARGIN_MS = 5 * 60_000

  /**
   * Events by the same filters the server takes (`GET /api/breeding-events`). A per-animal
   * request without page/limit gives a plain array and leaves the list state alone. The
   * promise resolves with whatever is on screen first (the phone's rows, or the server's
   * when the phone has none); `onUpdate` gets the server's rows after that.
   */
  function fetchAll(
    filters: Record<string, any> = {},
    onUpdate?: (rows: any[]) => void
  ): Promise<any[]> {
    return new Promise((resolve) => {
      loadEvents(filters, resolve, onUpdate)
        .catch((e) => console.warn('[breedingEvents] load failed', e))
        .finally(() => resolve([]))
    })
  }

  const isPlainRead = (filters: Record<string, any>) =>
    !!(filters.animal_id || filters.cow_id) && !filters.page && !filters.limit

  async function loadEvents(
    filters: Record<string, any>,
    shown: (rows: any[]) => void,
    onUpdate?: (rows: any[]) => void
  ) {
    const plain = isPlainRead(filters)
    const seq = plain ? ++plainSeq : ++listSeq
    const isLatest = () => seq === (plain ? plainSeq : listSeq)
    const sameDb = sameFarmDb()
    const animalId = filters.animal_id || filters.cow_id
    // A per-animal request with no other filter lists all her events: a complete answer
    const complete = plain && Object.keys(filters).every((k) => k === 'animal_id' || k === 'cow_id')
    const asked = log.mark()
    let queuedNow: Awaited<ReturnType<typeof watchQueued>> | null = null
    let startedAt = 0
    // The phone's rows were on screen before the server answered
    let firstShown = false
    if (!plain) loading.value = true
    error.value = null
    notOnPhone.value = false

    const show = (rows: any[], count: number) => {
      if (!plain) {
        events.value = rows
        total.value = count
      }
    }

    if (!mayRead('can_log_breeding')) {
      show([], 0)
      if (!plain) loading.value = false
      shown([])
      return
    }

    /** The server's answer meets what this phone changed meanwhile; the screen gets the result. */
    async function applyServer(rows: any[], count: number) {
      const queued = await queuedNow!()
      if (!isLatest() || !sameDb()) return
      const protectedIds = new Set([...queued.ids, ...asked.touched()])
      const removedIds = new Set([...queued.deleted, ...asked.removed()])
      // Best-effort: a caching failure must not hide the answer. Rows this phone removed
      // meanwhile are not stored again; rows it changed are kept by cacheServerRows.
      await cacheServerRows(
        'breedingEvents',
        rows.filter((r) => !removedIds.has(r.id)),
        { onlyNewer: true }
      ).catch((e) => console.warn('[breedingEvents] offline cache failed', e))
      if (complete) {
        await removeVanishedEvents(
          animalId,
          new Set(rows.map((r) => r.id)),
          protectedIds,
          startedAt
        ).catch((e) => console.warn('[breedingEvents] stale rows not removed', e))
      }
      if (!isLatest() || !sameDb()) return

      const listed = new Set(rows.map((r) => r.id))
      const mineMatter = [...protectedIds].some((id) => !removedIds.has(id))
      let merged = rows.filter((r) => !removedIds.has(r.id))
      let extra: any[] = []
      if (mineMatter) {
        const [all, animals] = await Promise.all([
          db.breedingEvents.toArray(),
          db.animals.toArray(),
        ])
        if (!isLatest() || !sameDb()) return
        const animalById = new Map(animals.map((a: any) => [a.id, a]))
        const phone = new Map(all.map((e: any) => [e.id, e]))
        merged = merged.map((r) =>
          protectedIds.has(r.id) && phone.has(r.id)
            ? withJoinedNames(phone.get(r.id), animalById)
            : r
        )
        // Created on this phone and not on the server's list: stays listed where the phone's
        // own page puts it (a changed row of another page is not pulled in)
        extra = filterBreedingEvents(all, animals, filters).rows.filter(
          (e) => protectedIds.has(e.id) && !listed.has(e.id) && !removedIds.has(e.id)
        )
      }
      const rowsOut = [...extra, ...merged].sort((a, b) => byDateDesc(a, b, !plain))
      show(rowsOut, count - (rows.length - merged.length) + extra.length)
      if (!plain) loading.value = false
      // The first thing on screen settles the promise; a later answer goes through onUpdate
      if (firstShown) onUpdate?.(rowsOut)
      else shown(rowsOut)
    }

    try {
      const outcome = await readLocalFirst<{ rows: any[]; total: number }>({
        isLatest,
        tryServerWithoutLocal: true,
        local: async () => {
          if (!(await phoneFinishedPull())) return null
          const [rows, animals] = await Promise.all([
            plain
              ? db.breedingEvents.where('animal_id').equals(animalId).toArray()
              : db.breedingEvents.toArray(),
            db.animals.toArray(),
          ])
          const found = filterBreedingEvents(rows, animals, filters)
          return { rows: found.rows, total: found.total }
        },
        remote: async (config) => {
          queuedNow = await watchQueued('breedingEvents')
          startedAt = Date.now() - SNAPSHOT_MARGIN_MS
          const payload = (await api.get('/breeding-events', { params: filters, ...config })).data
          return plain
            ? { rows: payload, total: payload.length }
            : { rows: payload.data, total: payload.total }
        },
        apply: async (answer, { fromCache }) => {
          if (!fromCache) return applyServer(answer.rows, answer.total)
          show(answer.rows, answer.total)
          if (!plain) loading.value = false
          firstShown = true
          shown(answer.rows)
        },
      })
      if (outcome.stale || !isLatest() || outcome.source === 'server') return
      if (outcome.error && !outcome.noAnswer) {
        error.value = extractApiError(outcome.error)
      } else if (outcome.source === 'none') {
        notOnPhone.value = true
      }
      // No usable rows and no answer: an empty list, said honestly by the message above
      if (outcome.source === 'none') {
        show([], 0)
        shown([])
      }
    } finally {
      if (!plain && isLatest()) loading.value = false
    }
  }

  /**
   * Remove this animal's cached events the server no longer lists (deleted elsewhere),
   * except ones with unsent changes, ones this phone touched since the request began, and
   * ones saved after it began. Only for a complete per-animal answer.
   */
  async function removeVanishedEvents(
    animalId: string,
    serverIds: Set<string>,
    skip: Set<string>,
    startedAt: number
  ) {
    await db.transaction('rw', db.breedingEvents, db.syncQueue, async () => {
      const rows = await db.breedingEvents.where('animal_id').equals(animalId).toArray()
      const gone = rows.filter(
        (r: any) =>
          !serverIds.has(r.id) && !skip.has(r.id) && !(Date.parse(r.updated_at) >= startedAt)
      )
      if (!gone.length) return
      const queued = new Set(
        (
          await db.syncQueue
            .where('id')
            .anyOf(gone.map((r: any) => r.id))
            .toArray()
        ).map((e: any) => e.id)
      )
      await db.breedingEvents.bulkDelete(
        gone.filter((r: any) => !queued.has(r.id)).map((r: any) => r.id)
      )
    })
  }

  function fetchForCow(cowId: string, onUpdate?: (rows: any[]) => void) {
    return fetchAll({ animal_id: cowId }, onUpdate)
  }

  /** The animal's cached events (sync keeps them complete), no request. */
  async function cachedForCow(animalId: string): Promise<any[]> {
    try {
      return await db.breedingEvents.where('animal_id').equals(animalId).toArray()
    } catch {
      return []
    }
  }

  /** Each animal's latest calving date from the cached events (for "ready to breed"). */
  async function lastCalvingDates(): Promise<Map<string, string>> {
    const dates = new Map<string, string>()
    if (!mayRead('can_log_breeding')) return dates
    try {
      const calvings = await db.breedingEvents.where('event_type').equals('calving').toArray()
      for (const e of calvings) {
        const had = dates.get(e.animal_id)
        if (!had || Date.parse(e.event_date) > Date.parse(had)) dates.set(e.animal_id, e.event_date)
      }
    } catch (e) {
      console.warn('[breedingEvents] calvings not read', e)
    }
    return dates
  }

  /**
   * One event for the edit form: the server's copy when it answers within 8 s (the clash
   * base of the edit), else the phone's; not online, the phone's copy at once. An event
   * changed on this phone and not yet sent wins over the server's older copy.
   * Returns null when this user may not read events.
   */
  async function fetchOne(id: string): Promise<any | null> {
    if (!mayRead('can_log_breeding')) return null
    const sameDb = sameFarmDb()
    const asked = log.mark()
    const phoneRow = async () => {
      const row = await db.breedingEvents.get(id)
      if (!row) return null
      const animals = await db.animals.bulkGet([row.animal_id, row.sire_id].filter(Boolean))
      return withJoinedNames(row, new Map(animals.filter(Boolean).map((a: any) => [a.id, a])))
    }
    if (connection.value !== 'online') {
      const local = await phoneRow()
      if (local) return local
    }
    try {
      const queuedNow = await watchQueued('breedingEvents')
      const { data } = await api.get(`/breeding-events/${id}`, { timeout: READ_TIMEOUT_MS })
      if (!sameDb()) return data
      if ((await queuedNow()).ids.has(id) || asked.touched().has(id)) {
        return (await phoneRow()) ?? data
      }
      // The offspring count is the detail answer's own: not part of the stored row
      const { registered_offspring: _count, ...row } = data
      await cacheServerRows('breedingEvents', [row], { onlyNewer: true }).catch((e) =>
        console.warn('[breedingEvents] offline cache failed', e)
      )
      return data
    } catch (err) {
      const local = await phoneRow()
      if (local) return local
      if (isOfflineError(err)) throw new NotOnPhoneError()
      throw err
    }
  }

  // ── Upcoming alerts ──────────────────────────────────────────────────────────

  // syncMeta: the farm's alert windows (days ahead per alert type), kept for the phone's own list
  const WINDOWS_KEY = 'breedingAlertWindows'
  // syncMeta: whether the farm has late heifers switched on (Phase 34); not known = off
  const HEIFERS_ON_KEY = 'breedingHeifersOn'

  async function readHeifersOn(): Promise<boolean> {
    try {
      return (await db.syncMeta.get(HEIFERS_ON_KEY))?.value === true
    } catch {
      return false
    }
  }

  async function readWindows(): Promise<AlertWindows> {
    try {
      const saved = (await db.syncMeta.get(WINDOWS_KEY))?.value
      return saved && typeof saved === 'object' ? saved : {}
    } catch {
      return {}
    }
  }

  /** Remember the farm's alert windows; the phone's own list needs them offline. Best-effort. */
  async function refreshWindows() {
    if (connection.value !== 'online') return
    try {
      const { data } = await api.get('/breeding-alerts/settings', { timeout: READ_TIMEOUT_MS })
      const windows: Record<string, number> = {}
      for (const [type, rule] of Object.entries<any>(data?.types ?? {})) {
        if (Number.isInteger(rule?.days_ahead)) windows[type] = rule.days_ahead
      }
      await db.syncMeta.put({ key: WINDOWS_KEY, value: windows })
      await db.syncMeta.put({
        key: HEIFERS_ON_KEY,
        value: data?.types?.heifer_ready?.enabled === true,
      })
    } catch (e) {
      console.warn('[breedingEvents] alert windows not refreshed', e)
    }
  }

  function setUpcoming(data: Record<string, any[]>) {
    upcoming.heats = data.heats ?? []
    upcoming.calvings = data.calvings ?? []
    upcoming.pregChecks = data.pregChecks ?? []
    upcoming.dryOffs = data.dryOffs ?? []
    upcoming.needsAttention = data.needsAttention ?? []
    upcoming.heifersReady = data.heifersReady ?? []
  }

  /** The same rules as the server over the phone's events and animals, with the farm's windows. */
  async function deriveFromPhone() {
    const [events, animals, breedTypes, mutes, windows, heifersOn] = await Promise.all([
      db.breedingEvents.toArray(),
      db.animals.toArray(),
      db.breedTypes.toArray(),
      db.breedingAlertMutes.toArray(),
      readWindows(),
      readHeifersOn(),
    ])
    return deriveUpcoming(events, animals, Date.now(), {
      breedTypes,
      mutes,
      windows,
      heifersOn,
      speciesCodeFor: (a) => useSpeciesStore().speciesCodeFor(a),
    })
  }

  /** Show the phone's own list again (after a dismiss saved on this phone), no request. */
  async function refreshUpcomingFromPhone() {
    if (!mayRead('can_log_breeding') || !(await phoneFinishedPull())) return
    setUpcoming(await deriveFromPhone())
  }

  /**
   * The alerts list: the phone's own calculation at once, the server's list after. The
   * promise resolves as soon as something is on screen; `upcomingLoading` shows the end.
   */
  function fetchUpcoming(): Promise<void> {
    return new Promise((resolve) => {
      loadUpcoming(resolve)
        .catch((e) => console.warn('[breedingEvents] alerts load failed', e))
        .finally(resolve)
    })
  }

  async function loadUpcoming(shown: () => void) {
    const seq = ++upcomingSeq
    const isLatest = () => seq === upcomingSeq
    upcomingNotOnPhone.value = false
    if (!mayRead('can_log_breeding')) {
      setUpcoming({})
      upcomingLoading.value = false
      return
    }
    upcomingLoading.value = true
    refreshWindows()
    let watches: Array<Awaited<ReturnType<typeof watchQueued>>> = []
    try {
      const outcome = await readLocalFirst<any>({
        isLatest,
        tryServerWithoutLocal: true,
        local: async () => ((await phoneFinishedPull()) ? deriveFromPhone() : null),
        remote: async (config) => {
          watches = await Promise.all(
            ['breedingEvents', 'animals', 'breedingAlertMutes'].map((t) => watchQueued(t))
          )
          return (await api.get('/breeding-events/upcoming', config)).data
        },
        apply: async (data, { fromCache }) => {
          if (fromCache) {
            setUpcoming(data)
            upcomingLoading.value = false
            shown()
            return
          }
          // Changes still unsent here: the server's list does not know them yet (a dismissed
          // alert would come back), so the phone's own calculation stays
          const unsent = (await Promise.all(watches.map((w) => w()))).some((q) => q.ids.size)
          if (unsent && (await phoneFinishedPull())) {
            setUpcoming(await deriveFromPhone())
          } else {
            setUpcoming(data)
          }
        },
      })
      if (outcome.stale || !isLatest()) return
      if (outcome.error && !outcome.noAnswer) {
        error.value = extractApiError(outcome.error)
      } else if (outcome.source === 'none') {
        upcomingNotOnPhone.value = true
      }
      if (outcome.source === 'none') setUpcoming({})
    } finally {
      if (isLatest()) upcomingLoading.value = false
    }
  }

  // ── Create ───────────────────────────────────────────────────────────────────

  async function createEvent(payload: any) {
    const now = new Date().toISOString()
    const body = { ...JSON.parse(JSON.stringify(payload)), id: uuidv4() }
    const { result, queued } = await writeThrough({
      entityType: 'breedingEvents',
      action: 'create',
      id: body.id,
      data: body,
      request: async (config) => (await api.post('/breeding-events', body, config)).data,
    })
    const event = queued ? { ...body, created_at: now, updated_at: now } : result
    await db.breedingEvents.put(event)
    log.touch(event.id)
    events.value.unshift(event)
    await applyEventLocally(event)
    if (isBirth(event.event_type)) {
      await refreshLastCalvingLocally(event.animal_id, latestBirthDay([event]))
    }
    if (!queued) fetchUpcoming().catch(() => {})
    return event
  }

  /** Is there a cached status-changing event for the animal dated after this one? */
  async function hasLaterStatusEvent(animalId: string, eventId: string, eventDate: string) {
    const at = Date.parse(eventDate)
    const events = await db.breedingEvents.where('animal_id').equals(animalId).toArray()
    return events.some(
      (e: any) =>
        e.id !== eventId && !!STATUS_TRANSITIONS[e.event_type] && Date.parse(e.event_date) > at
    )
  }

  /**
   * Mirror the server's side effects on the cached animal, so the milk list and
   * Melk badge are right before the next sync. Same rules as applyStatusTransition
   * in server/services/writes/breedingEvents.ts — keep the two in step:
   * - the status transition (STATUS_TRANSITIONS), only when no later
   *   status-changing event is cached (same date = applies) and never for a sold
   *   or dead animal;
   * - whatever the date or status: a calving makes a cattle female a cow
   *   (Phase 20B), an insemination/bull service/positive preg check makes one on
   *   Auto a heifer.
   * updated_at stays the server's (the clash base). A change the server later
   * rejects stays in the Sync panel's failed list; the next full pull corrects it.
   */
  async function applyEventLocally(event: {
    id: string
    animal_id: string
    event_type: string
    event_date: string
  }) {
    const { id, animal_id: animalId, event_type: eventType, event_date: eventDate } = event
    // A new cycle starts: the animal's alert mutes end (the server does the same)
    if (PREGNANCY_END_EVENTS.includes(eventType)) {
      await useBreedingAlertsStore()
        .clearForAnimal(animalId)
        .catch(() => {})
    }
    const status = STATUS_TRANSITIONS[eventType]
    const heiferEvent = HEIFER_EVENTS.includes(eventType)
    if (!status && !heiferEvent) return
    try {
      const animal = await db.animals.get(animalId)
      if (!animal || animal.sex !== 'female') return
      const changes: Record<string, string> = {}
      if (
        status &&
        status !== animal.status &&
        !FINAL_STATUSES.includes(animal.status) &&
        !(await hasLaterStatusEvent(animalId, id, eventDate))
      ) {
        changes.status = status
      }
      // Like the server: cattle, or no species recorded. Unknown species: leave it.
      const code = animal.species_id ? useSpeciesStore().speciesCodeFor(animal) : 'cattle'
      if (eventType === 'calving' && code === 'cattle') {
        if (animal.life_phase_override !== 'cow') changes.life_phase_override = 'cow'
      } else if (heiferEvent && code === 'cattle' && !animal.life_phase_override) {
        changes.life_phase_override = 'heifer'
      }
      if (!Object.keys(changes).length) return
      const updated = { ...animal, ...changes }
      await db.animals.put(updated)
      const animalsStore = useAnimalsStore()
      const idx = animalsStore.animals.findIndex((a: any) => a.id === animalId)
      if (idx !== -1) animalsStore.animals[idx] = updated
    } catch {
      // Cache only: the next sync pull brings the server's row
    }
  }

  /**
   * The cached animal's last calving date (Phase 29) after a birth event was added,
   * moved, retyped or deleted on this device: the newest calving/lambing of the cached
   * events. `added`: a new birth only ever moves it forward (the cache may lack
   * events, e.g. a worker without the breeding permission keeps none). Like the server
   * it is written only when it changed; updated_at stays the server's (the clash base).
   * The next pull brings the server's value.
   */
  async function refreshLastCalvingLocally(animalId: string, added: string | null = null) {
    try {
      const animal = await db.animals.get(animalId)
      if (!animal) return
      const stored = animal.last_calving_date ? String(animal.last_calving_date).slice(0, 10) : null
      const cached = await db.breedingEvents.where('animal_id').equals(animalId).toArray()
      let day = latestBirthDay(cached)
      if (added) day = [day, added, stored].filter(Boolean).sort().pop() ?? null
      if (day === stored) return
      const updated = { ...animal, last_calving_date: day }
      await db.animals.put(updated)
      const animalsStore = useAnimalsStore()
      const idx = animalsStore.animals.findIndex((a: any) => a.id === animalId)
      if (idx !== -1) animalsStore.animals[idx] = updated
    } catch {
      // Cache only: the next sync pull brings the server's row
    }
  }

  const isBirth = (type: unknown) => BIRTH_EVENT_TYPES.includes(type as string)

  // ── Update ───────────────────────────────────────────────────────────────────

  /** Apply a server/queued result to IndexedDB + the reactive list. */
  async function storeEvent(event: any) {
    await db.breedingEvents.put(event)
    log.touch(event.id)
    const idx = events.value.findIndex((e) => e.id === event.id)
    if (idx !== -1) events.value[idx] = event
  }

  async function updateEvent(id: string, payload: any) {
    const existing = await db.breedingEvents.get(id)
    const patch = JSON.parse(JSON.stringify(payload))
    const { result, queued } = await writeThrough({
      entityType: 'breedingEvents',
      action: 'update',
      id,
      data: patch,
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) => (await api.patch(`/breeding-events/${id}`, patch, config)).data,
    })
    const event = queued ? { ...existing, ...patch, id } : result
    await storeEvent(event)
    if (patch.event_type && patch.event_type !== existing?.event_type) {
      await applyEventLocally({ ...event, event_type: patch.event_type })
    }
    // A birth event moved or became / stopped being one: the last calving follows
    const moved = 'event_type' in patch || 'event_date' in patch
    if (moved && (isBirth(existing?.event_type) || isBirth(event.event_type))) {
      await refreshLastCalvingLocally(event.animal_id)
    }
    if (!queued) fetchUpcoming().catch(() => {})
    return event
  }

  // ── Dismiss ─────────────────────────────────────────────────────────────────
  //
  // One alert of an event (Phase 25): its type is added to `dismissed_alerts`, the
  // event's other alerts stay. The patch carries the whole list (stored + new), so a
  // queued patch merged with a later one still holds both; the server unions it with
  // its own list and never refuses it as stale.

  async function dismissEvent(id: string, alertType: string, reason = '') {
    const existing = await db.breedingEvents.get(id)
    const patch = {
      dismissed_alerts: [...new Set([...dismissedAlerts(existing), alertType])],
      dismiss_reason: reason,
    }
    const { result, queued } = await writeThrough({
      entityType: 'breedingEvents',
      action: 'update',
      id,
      data: patch,
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) =>
        (
          await api.patch(
            `/breeding-events/${id}/dismiss`,
            { reason, alert_type: alertType },
            config
          )
        ).data,
    })
    const event = queued ? { ...existing, ...patch, id } : result
    await storeEvent(event)
    if (!queued) fetchUpcoming().catch(() => {})
    // Kept on this device (no signal): the device's own list leaves it out
    else await refreshUpcomingFromPhone().catch((e) => console.warn('[breedingEvents] alerts', e))
    return event
  }

  // The server takes at most this many items per batch
  const DISMISS_BATCH_MAX = 100

  /** One alert of each event (`items`: event id + its alert type), e.g. Dismiss all. */
  async function dismissBatch(items: Array<{ id: string; alert_type: string }>, reason = '') {
    for (let i = 0; i < items.length; i += DISMISS_BATCH_MAX) {
      await dismissChunk(items.slice(i, i + DISMISS_BATCH_MAX), reason)
    }
  }

  async function dismissChunk(items: Array<{ id: string; alert_type: string }>, reason: string) {
    const ids = [...new Set(items.map((i) => i.id))]
    const existing = new Map(
      (await db.breedingEvents.bulkGet(ids)).filter(Boolean).map((e: any) => [e.id, e])
    )
    const patches = new Map(
      ids.map((id) => [
        id,
        {
          dismissed_alerts: [
            ...new Set([
              ...dismissedAlerts(existing.get(id)),
              ...items.filter((i) => i.id === id).map((i) => i.alert_type),
            ]),
          ],
          dismiss_reason: reason,
        },
      ])
    )
    const { queued } = await writeThroughBatch({
      entityType: 'breedingEvents',
      changes: ids.map((id) => ({
        id,
        data: patches.get(id),
        baseUpdatedAt: existing.get(id)?.updated_at ?? null,
      })),
      request: (config) => api.patch('/breeding-events/dismiss-batch', { items, reason }, config),
    })
    const updated = [...existing.values()].map((e: any) => ({ ...e, ...patches.get(e.id) }))
    for (const e of updated) await storeEvent(e)
    if (!queued) fetchUpcoming().catch(() => {})
    else await refreshUpcomingFromPhone().catch((e) => console.warn('[breedingEvents] alerts', e))
  }

  // ── Delete ───────────────────────────────────────────────────────────────────

  async function deleteEvent(id: string) {
    const backup = events.value.find((e) => e.id === id)
    const cached = backup ?? (await db.breedingEvents.get(id).catch(() => null))
    events.value = events.value.filter((e) => e.id !== id)
    try {
      await writeThrough({
        entityType: 'breedingEvents',
        action: 'delete',
        id,
        data: { id },
        request: (config) => api.delete(`/breeding-events/${id}`, config),
      })
      await db.breedingEvents.delete(id)
      // Marked once it is done: a read that started meanwhile has an older answer
      log.remove(id)
      if (cached && isBirth(cached.event_type)) await refreshLastCalvingLocally(cached.animal_id)
    } catch (err) {
      if (backup) events.value.unshift(backup)
      throw err
    }
  }

  // ── Computed ─────────────────────────────────────────────────────────────────

  const upcomingCount = computed(
    () =>
      upcoming.heats.length +
      upcoming.calvings.length +
      upcoming.pregChecks.length +
      upcoming.dryOffs.length +
      upcoming.needsAttention.length +
      upcoming.heifersReady.length
  )

  // Latest event per animal — used in AnimalDetailView repro summary
  function latestForCow(cowId: string, eventsArr?: any[]): any {
    const arr = (eventsArr || events.value).filter((e) => e.animal_id === cowId)
    if (arr.length === 0) return null
    return arr.reduce(
      (latest: any, e: any) => (!latest || e.event_date > latest.event_date ? e : latest),
      null
    )
  }

  // Gestation progress for a pregnant cow: 0–100
  function gestationPercent(expectedCalving: string, gestationDays = 283): number | null {
    if (!expectedCalving) return null
    const today = new Date()
    const calving = new Date(expectedCalving)
    const conception = new Date(calving)
    conception.setDate(conception.getDate() - gestationDays)
    const elapsed = Math.round((today.getTime() - conception.getTime()) / 86400000)
    return Math.min(100, Math.max(0, Math.round((elapsed / gestationDays) * 100)))
  }

  return {
    events,
    total,
    upcoming,
    loading,
    error,
    upcomingCount,
    notOnPhone,
    upcomingLoading,
    upcomingNotOnPhone,
    fetchAll,
    fetchForCow,
    fetchOne,
    cachedForCow,
    lastCalvingDates,
    fetchUpcoming,
    refreshUpcomingFromPhone,
    createEvent,
    updateEvent,
    dismissEvent,
    dismissBatch,
    deleteEvent,
    latestForCow,
    gestationPercent,
  }
})
