import { ref, reactive, computed } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough, writeThroughBatch } from '../services/offlineWrite'
import { extractApiError } from '../utils/apiError'
import { useAnimalsStore } from './animals'
import { useSpeciesStore } from './species'
import {
  STATUS_TRANSITIONS,
  HEIFER_EVENTS,
  ALERT_CLEARED_BY,
  PREGNANCY_END_EVENTS,
} from '../config/breedingEventTypes'
import { useBreedingAlertsStore } from './breedingAlerts'
import { computeLifePhase } from '../utils/lifePhase'
import { farmDate, addDays } from '../utils/farmTime'

const FINAL_STATUSES = ['sold', 'dead']

const DAY_MS = 86400000
// Same windows as GET /api/breeding-events/upcoming
const UPCOMING_HEAT_DAYS = 7
const UPCOMING_CALVING_DAYS = 14
const OVERDUE_LOOKBACK_DAYS = 30
const HEIFER_READY_DAYS = 30
const BREEDING_AGE_DEFAULT = 15
const AVG_MONTH_MS = 30.44 * DAY_MS

// Alert type raised by each expected-date column (as the server)
const ALERT_COLUMNS = [
  ['heat', 'expected_next_heat'],
  ['preg_check', 'expected_preg_check'],
  ['calving', 'expected_calving'],
  ['dry_off', 'expected_dry_off'],
] as const

/** Keep only the latest row per animal (by the date field), sorted by it — as the server */
function latestPerCow(arr: any[], field: string): any[] {
  const map: Record<string, any> = {}
  for (const e of arr) {
    if (!map[e.animal_id] || e[field] > map[e.animal_id][field]) map[e.animal_id] = e
  }
  return Object.values(map).sort((a, b) => (a[field] || '').localeCompare(b[field] || ''))
}

interface DeriveOptions {
  /** Cached breed types: the breeding age of each breed (heifers ready to breed) */
  breedTypes?: any[]
  /** 'cattle' | 'sheep' | … of an animal; animals without species count as cattle */
  speciesCodeFor?: (animal: any) => string | null
  /** Cached alert mutes: every item gets `muted` (phone alerts off, still listed) */
  mutes?: any[]
}

// Result key of each alert type, as the server's RESULT_KEY
const LIST_FOR_ALERT = {
  heat: 'heats',
  preg_check: 'pregChecks',
  dry_off: 'dryOffs',
  calving: 'calvings',
  overdue: 'needsAttention',
  heifer_ready: 'heifersReady',
} as const

/** Mark every item muted or not, as the server does (an overdue item honours its own type's mute too). */
function flagMuted(result: Record<string, any[]>, mutes: any[]) {
  const muted = new Set(mutes.map((m) => `${m.animal_id}:${m.event_type}`))
  for (const [type, key] of Object.entries(LIST_FOR_ALERT)) {
    for (const item of result[key]) {
      item.muted =
        muted.has(`${item.animal_id}:${type}`) ||
        (type === 'overdue' && muted.has(`${item.animal_id}:${item.alert_type}`))
    }
  }
}

/**
 * Offline mirror of the server's heifersReady: uncalved female cattle that have
 * never been served and reach their breed's breeding age within the window.
 */
function deriveHeifersReady(
  events: any[],
  animals: any[],
  today: string,
  { breedTypes = [], speciesCodeFor }: DeriveOptions
) {
  const served = new Set(
    events
      .filter((e) => e.event_type === 'ai_insemination' || e.event_type === 'bull_service')
      .map((e) => e.animal_id)
  )
  const breedById = new Map(breedTypes.map((b) => [b.id, b]))
  const horizon = Date.parse(`${addDays(today, HEIFER_READY_DAYS)}T00:00:00Z`)
  const items: any[] = []
  for (const a of animals) {
    if (a.deleted_at || a.sex !== 'female' || !a.dob || served.has(a.id)) continue
    if (a.status === 'sold' || a.status === 'dead') continue
    if (a.life_phase_override && a.life_phase_override !== 'heifer') continue
    const code = (a.species_id && speciesCodeFor ? speciesCodeFor(a) : null) ?? 'cattle'
    if (code !== 'cattle') continue
    const breed = breedById.get(a.breed_type_id)
    const breedingAge = breed?.heifer_min_months ?? BREEDING_AGE_DEFAULT
    const readyMs = Date.parse(String(a.dob).slice(0, 10)) + breedingAge * AVG_MONTH_MS
    if (readyMs > horizon) continue
    // Same phase rule as the server and the animal screens: only calves and heifers
    const phase = computeLifePhase(a, breed ?? null)
    if (phase !== 'calf' && phase !== 'heifer') continue
    items.push({
      id: a.id,
      animal_id: a.id,
      tag_number: a.tag_number,
      animal_name: a.name ?? null,
      animal_status: a.status,
      dob: String(a.dob).slice(0, 10),
      ready_date: new Date(readyMs).toISOString().slice(0, 10),
      alert_type: 'heifer_ready',
    })
  }
  return items.sort((a, b) => a.ready_date.localeCompare(b.ready_date))
}

/**
 * Offline mirror of GET /api/breeding-events/upcoming over the cached events and
 * animals: same windows, dismissed events left out, dry-offs only for pregnant
 * animals, and an alert clears once the animal has a later event of the alert's
 * ALERT_CLEARED_BY set (Phase 20E).
 */
export function deriveUpcoming(
  events: any[],
  animals: any[],
  now = Date.now(),
  options: DeriveOptions = {}
) {
  // The farm's date (Africa/Johannesburg), as the server's /upcoming and the phone alerts use
  const today = farmDate(now)
  const day = (offset: number) => addDays(today, offset)
  const animalById = new Map(animals.filter((a) => !a.deleted_at).map((a) => [a.id, a]))
  const byAnimal: Record<string, any[]> = {}
  for (const e of events) (byAnimal[e.animal_id] ??= []).push(e)

  const replaced = (e: any, alertType: string) => {
    const at = Date.parse(e.event_date)
    const clearedBy = ALERT_CLEARED_BY[alertType]
    // As the server: a positive check replaces calving/dry-off alerts only with its own dates
    const needsOwnDate = alertType === 'calving' || alertType === 'dry_off'
    return byAnimal[e.animal_id].some(
      (o) =>
        o.id !== e.id &&
        clearedBy.includes(o.event_type) &&
        Date.parse(o.event_date) > at &&
        !(needsOwnDate && o.event_type === 'preg_check_positive' && !o.expected_calving)
    )
  }

  const result = {
    heats: [],
    calvings: [],
    pregChecks: [],
    dryOffs: [],
    needsAttention: [],
    heifersReady: deriveHeifersReady(events, animals, today, options),
  } as {
    heats: any[]
    calvings: any[]
    pregChecks: any[]
    dryOffs: any[]
    needsAttention: any[]
    heifersReady: any[]
  }
  const upcomingKey = {
    heat: 'heats',
    preg_check: 'pregChecks',
    calving: 'calvings',
    dry_off: 'dryOffs',
  }
  const upcomingDays = {
    heat: UPCOMING_HEAT_DAYS,
    preg_check: UPCOMING_HEAT_DAYS,
    calving: UPCOMING_CALVING_DAYS,
    dry_off: UPCOMING_CALVING_DAYS,
  }
  const overdueFrom = day(-OVERDUE_LOOKBACK_DAYS)
  const yesterday = day(-1)

  for (const [alertType, field] of ALERT_COLUMNS) {
    const rows = events
      .filter((e) => {
        const animal = animalById.get(e.animal_id)
        if (!animal || e.dismissed_at || !e[field]) return false
        if (alertType === 'dry_off' && animal.status !== 'pregnant') return false
        return !replaced(e, alertType)
      })
      .map((e) => {
        const animal = animalById.get(e.animal_id)
        return {
          ...e,
          tag_number: e.tag_number ?? animal.tag_number,
          animal_name: e.animal_name ?? animal.name ?? null,
          animal_status: animal.status,
        }
      })
    const date = (e: any) => String(e[field]).slice(0, 10)
    const ahead = day(upcomingDays[alertType])
    result[upcomingKey[alertType]] = latestPerCow(
      rows.filter((e) => date(e) >= today && date(e) <= ahead),
      field
    )
    for (const e of latestPerCow(
      rows.filter((e) => date(e) >= overdueFrom && date(e) <= yesterday),
      field
    )) {
      result.needsAttention.push({
        ...e,
        alert_type: alertType,
        alert_date: e[field],
        is_overdue: true,
      })
    }
  }
  result.needsAttention.sort((a, b) =>
    String(a.alert_date ?? '').localeCompare(String(b.alert_date ?? ''))
  )
  flagMuted(result, options.mutes ?? [])
  return result
}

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

  // ── Fetch all / by cow ───────────────────────────────────────────────────────

  async function fetchAll(filters: Record<string, any> = {}) {
    loading.value = true
    error.value = null
    try {
      const payload = (await api.get('/breeding-events', { params: filters })).data

      if (filters.animal_id && !filters.page && !filters.limit) {
        // animal_id without pagination → plain array; return directly without updating global paginated state
        await db.breedingEvents.bulkPut(payload)
        return payload
      }

      // Paginated response { data: [...], total: N }
      await db.breedingEvents.bulkPut(payload.data)
      events.value = payload.data
      total.value = payload.total
      return payload.data
    } catch (err) {
      error.value = extractApiError(err)
      if (filters.animal_id && !filters.page && !filters.limit) {
        // Non-paginated animal query — return plain array from IndexedDB
        return db.breedingEvents.where('animal_id').equals(filters.animal_id).toArray()
      }
      // Paginated fallback (global or animal-filtered)
      let local = await db.breedingEvents.orderBy('event_date').reverse().toArray()
      if (filters.animal_id) {
        local = local.filter((e: any) => e.animal_id === filters.animal_id)
      }
      events.value = local
      total.value = local.length
      return local
    } finally {
      loading.value = false
    }
  }

  function fetchForCow(cowId: string) {
    return fetchAll({ animal_id: cowId })
  }

  /** The animal's cached events (sync keeps them complete), no request. */
  async function cachedForCow(animalId: string): Promise<any[]> {
    try {
      return await db.breedingEvents.where('animal_id').equals(animalId).toArray()
    } catch {
      return []
    }
  }

  async function fetchUpcoming() {
    try {
      const { data } = await api.get('/breeding-events/upcoming')
      upcoming.heats = data.heats ?? []
      upcoming.calvings = data.calvings ?? []
      upcoming.pregChecks = data.pregChecks ?? []
      upcoming.dryOffs = data.dryOffs ?? []
      upcoming.needsAttention = data.needsAttention ?? []
      upcoming.heifersReady = data.heifersReady ?? []
    } catch {
      // Offline: the same rules over the cached events and animals
      const [events, animals, breedTypes, mutes] = await Promise.all([
        db.breedingEvents.toArray(),
        db.animals.toArray(),
        db.breedTypes.toArray(),
        db.breedingAlertMutes.toArray(),
      ])
      Object.assign(
        upcoming,
        deriveUpcoming(events, animals, Date.now(), {
          breedTypes,
          mutes,
          speciesCodeFor: (a) => useSpeciesStore().speciesCodeFor(a),
        })
      )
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
    events.value.unshift(event)
    await applyEventLocally(event)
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

  // ── Update ───────────────────────────────────────────────────────────────────

  /** Apply a server/queued result to IndexedDB + the reactive list. */
  async function storeEvent(event: any) {
    await db.breedingEvents.put(event)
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
    if (!queued) fetchUpcoming().catch(() => {})
    return event
  }

  // ── Dismiss ─────────────────────────────────────────────────────────────────

  async function dismissEvent(id: string, reason = '') {
    const existing = await db.breedingEvents.get(id)
    const patch = { dismissed_at: new Date().toISOString(), dismiss_reason: reason }
    const { result, queued } = await writeThrough({
      entityType: 'breedingEvents',
      action: 'update',
      id,
      data: patch,
      baseUpdatedAt: existing?.updated_at ?? null,
      request: async (config) =>
        (await api.patch(`/breeding-events/${id}/dismiss`, { reason }, config)).data,
    })
    const event = queued ? { ...existing, ...patch, id } : result
    await storeEvent(event)
    if (!queued) fetchUpcoming().catch(() => {})
    return event
  }

  async function dismissBatch(ids: string[], reason = '') {
    const existing = (await db.breedingEvents.bulkGet(ids)).filter(Boolean)
    const patch = { dismissed_at: new Date().toISOString(), dismiss_reason: reason }
    const { queued } = await writeThroughBatch({
      entityType: 'breedingEvents',
      changes: ids.map((id) => ({
        id,
        data: patch,
        baseUpdatedAt: existing.find((e: any) => e.id === id)?.updated_at ?? null,
      })),
      request: (config) => api.patch('/breeding-events/dismiss-batch', { ids, reason }, config),
    })
    if (existing.length) {
      await db.breedingEvents.bulkPut(existing.map((e: any) => ({ ...e, ...patch })))
    }
    if (!queued) fetchUpcoming().catch(() => {})
  }

  // ── Delete ───────────────────────────────────────────────────────────────────

  async function deleteEvent(id: string) {
    const backup = events.value.find((e) => e.id === id)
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
    fetchAll,
    fetchForCow,
    cachedForCow,
    fetchUpcoming,
    createEvent,
    updateEvent,
    dismissEvent,
    dismissBatch,
    deleteEvent,
    latestForCow,
    gestationPercent,
  }
})
