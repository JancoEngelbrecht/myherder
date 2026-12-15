import { ref, reactive, computed } from 'vue'
import { defineStore } from 'pinia'
import { v4 as uuidv4 } from 'uuid'
import api from '../services/api'
import db from '../db/indexedDB'
import { writeThrough, writeThroughBatch } from '../services/offlineWrite'
import { extractApiError } from '../utils/apiError'
import { useAnimalsStore } from './animals'
import { useSpeciesStore } from './species'
import { STATUS_TRANSITIONS, HEIFER_EVENTS } from '../config/breedingEventTypes'

const FINAL_STATUSES = ['sold', 'dead']

/** Keep only the latest event per animal, sorted by the given date field */
function latestPerCow(arr: any[], field: string): any[] {
  const map: Record<string, any> = {}
  for (const e of arr) {
    if (!map[e.animal_id] || e.event_date > map[e.animal_id].event_date) map[e.animal_id] = e
  }
  return Object.values(map).sort((a, b) => (a[field] || '').localeCompare(b[field] || ''))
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
    } catch {
      // Offline: derive from cached events
      const today = new Date().toISOString().slice(0, 10)
      const in7 = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10)
      const in14 = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10)

      const all = await db.breedingEvents.toArray()
      const inRange = (date: string, from: string, to: string) => date && date >= from && date <= to

      upcoming.heats = latestPerCow(
        all.filter((e: any) => inRange(e.expected_next_heat, today, in7)),
        'expected_next_heat'
      )
      upcoming.calvings = latestPerCow(
        all.filter((e: any) => inRange(e.expected_calving, today, in14)),
        'expected_calving'
      )
      upcoming.pregChecks = latestPerCow(
        all.filter((e: any) => inRange(e.expected_preg_check, today, in7)),
        'expected_preg_check'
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
      request: async () => (await api.post('/breeding-events', body)).data,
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
      request: async () => (await api.patch(`/breeding-events/${id}`, patch)).data,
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
      request: async () => (await api.patch(`/breeding-events/${id}/dismiss`, { reason })).data,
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
      request: () => api.patch('/breeding-events/dismiss-batch', { ids, reason }),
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
        request: () => api.delete(`/breeding-events/${id}`),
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
      upcoming.needsAttention.length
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
