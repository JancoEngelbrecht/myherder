import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useBreedingEventsStore, deriveUpcoming } from '../stores/breedingEvents'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { useAnimalsStore } from '../stores/animals'
import { useSpeciesStore } from '../stores/species'
import { useAuthStore } from '../stores/auth'

/** Saves get the 8 s write limit (and a cancel signal) from writeThrough. */
const WRITE_CONFIG = expect.objectContaining({ timeout: 8000 })

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

vi.mock('../db/indexedDB', () => ({
  default: {
    breedTypes: { toArray: vi.fn().mockResolvedValue([]) },
    breedingAlertMutes: {
      toArray: vi.fn().mockResolvedValue([]),
      where: vi.fn().mockReturnValue({
        equals: vi.fn().mockReturnValue({ primaryKeys: vi.fn().mockResolvedValue([]) }),
      }),
      bulkDelete: vi.fn().mockResolvedValue(undefined),
    },
    animals: {
      get: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      toArray: vi.fn().mockResolvedValue([]),
    },
    breedingEvents: {
      bulkPut: vi.fn().mockResolvedValue(undefined),
      put: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      orderBy: vi.fn(() => ({
        reverse: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
      })),
      where: vi.fn(() => ({ equals: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })) })),
      toArray: vi.fn().mockResolvedValue([]),
    },
  },
}))

vi.mock('../services/syncManager', () => ({
  connection: { value: 'online' },
  WRITE_TIMEOUT_MS: 8000,
  noteUnreachable: vi.fn(),
  enqueue: vi.fn().mockResolvedValue(undefined),
  hasPending: vi.fn().mockResolvedValue(false),
  isOfflineError: vi.fn().mockReturnValue(false),
}))

// setup.js creates a fresh Pinia before each test

const EVENT_FIXTURE = {
  id: 'ev-1',
  animal_id: 'cow-1',
  event_type: 'ai_insemination',
  event_date: '2026-02-01T10:00',
  tag_number: 'T-001',
  animal_name: 'Daisy',
  expected_calving: '2026-11-11',
  expected_dry_off: '2026-09-12',
}

describe('useBreedingEventsStore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // ─── fetchAll — paginated (no animal_id) ───────────────────────────────

  describe('fetchAll (paginated, no animal_id)', () => {
    it('stores events and total from paginated response', async () => {
      const payload = { data: [EVENT_FIXTURE], total: 42 }
      api.get.mockResolvedValue({ data: payload })

      const store = useBreedingEventsStore()
      const result = await store.fetchAll({ page: 1, limit: 20 })

      expect(api.get).toHaveBeenCalledWith('/breeding-events', { params: { page: 1, limit: 20 } })
      expect(store.events).toEqual([EVENT_FIXTURE])
      expect(store.total).toBe(42)
      expect(result).toEqual([EVENT_FIXTURE])
    })

    it('caches paginated data to IndexedDB', async () => {
      const payload = { data: [EVENT_FIXTURE], total: 1 }
      api.get.mockResolvedValue({ data: payload })

      const { default: db } = await import('../db/indexedDB')
      const store = useBreedingEventsStore()
      await store.fetchAll({ page: 1, limit: 20 })

      expect(db.breedingEvents.bulkPut).toHaveBeenCalledWith([EVENT_FIXTURE])
    })

    it('passes event_type filter to API', async () => {
      const payload = { data: [], total: 0 }
      api.get.mockResolvedValue({ data: payload })

      const store = useBreedingEventsStore()
      await store.fetchAll({ page: 1, limit: 20, event_type: 'calving' })

      expect(api.get).toHaveBeenCalledWith('/breeding-events', {
        params: { page: 1, limit: 20, event_type: 'calving' },
      })
    })

    it('falls back to IndexedDB on error and sets total to local count', async () => {
      const localEvents = [EVENT_FIXTURE, { ...EVENT_FIXTURE, id: 'ev-2' }]
      api.get.mockRejectedValue(new Error('Network'))

      const { default: db } = await import('../db/indexedDB')
      ;(db.breedingEvents.orderBy as any).mockReturnValue({
        reverse: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue(localEvents) })),
      })

      const store = useBreedingEventsStore()
      const result = await store.fetchAll({ page: 1, limit: 20 })

      expect(store.events).toEqual(localEvents)
      expect(store.total).toBe(2)
      expect(result).toEqual(localEvents)
      expect(store.error).not.toBeNull()
    })
  })

  // ─── fetchAll — per-cow (plain array) ────────────────────────────────────

  describe('fetchAll (per-cow, plain array)', () => {
    it('returns plain array and does NOT update events/total', async () => {
      const cowEvents = [EVENT_FIXTURE]
      api.get.mockResolvedValue({ data: cowEvents })

      const store = useBreedingEventsStore()
      const result = await store.fetchAll({ animal_id: 'cow-1' })

      expect(api.get).toHaveBeenCalledWith('/breeding-events', { params: { animal_id: 'cow-1' } })
      expect(result).toEqual(cowEvents)
      // Per-cow fetch should NOT overwrite the global events list
      expect(store.events).toEqual([])
      expect(store.total).toBe(0)
    })

    it('caches per-cow data to IndexedDB', async () => {
      api.get.mockResolvedValue({ data: [EVENT_FIXTURE] })

      const { default: db } = await import('../db/indexedDB')
      const store = useBreedingEventsStore()
      await store.fetchAll({ animal_id: 'cow-1' })

      expect(db.breedingEvents.bulkPut).toHaveBeenCalledWith([EVENT_FIXTURE])
    })

    it('falls back to IndexedDB filtered by animal_id on error', async () => {
      api.get.mockRejectedValue(new Error('Offline'))

      const { default: db } = await import('../db/indexedDB')
      const mockEquals = vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([EVENT_FIXTURE]) }))
      ;(db.breedingEvents.where as any).mockReturnValue({ equals: mockEquals })

      const store = useBreedingEventsStore()
      const result = await store.fetchAll({ animal_id: 'cow-1' })

      expect(db.breedingEvents.where).toHaveBeenCalledWith('animal_id')
      expect(mockEquals).toHaveBeenCalledWith('cow-1')
      expect(result).toEqual([EVENT_FIXTURE])
    })
  })

  // ─── fetchForCow shorthand ───────────────────────────────────────────────

  describe('fetchForCow', () => {
    it('delegates to fetchAll with animal_id', async () => {
      api.get.mockResolvedValue({ data: [] })

      const store = useBreedingEventsStore()
      await store.fetchForCow('cow-1')

      expect(api.get).toHaveBeenCalledWith('/breeding-events', { params: { animal_id: 'cow-1' } })
    })
  })

  // ─── loading state ───────────────────────────────────────────────────────

  describe('loading state', () => {
    it('sets loading true during fetch, false after', async () => {
      let resolveReq
      api.get.mockReturnValue(
        new Promise((r) => {
          resolveReq = () => r({ data: { data: [], total: 0 } })
        })
      )

      const store = useBreedingEventsStore()
      const p = store.fetchAll({})
      expect(store.loading).toBe(true)

      resolveReq()
      await p
      expect(store.loading).toBe(false)
    })
  })

  // ─── fetchUpcoming ──────────────────────────────────────────────────────

  describe('fetchUpcoming', () => {
    it('populates upcoming categories from API response', async () => {
      const upcomingData = {
        heats: [{ id: 'h1' }],
        calvings: [{ id: 'c1' }],
        pregChecks: [{ id: 'p1' }],
        dryOffs: [{ id: 'd1' }],
        needsAttention: [{ id: 'n1', alert_type: 'heat' }],
      }
      api.get.mockResolvedValue({ data: upcomingData })

      const store = useBreedingEventsStore()
      await store.fetchUpcoming()

      expect(api.get).toHaveBeenCalledWith('/breeding-events/upcoming')
      expect(store.upcoming.heats).toEqual([{ id: 'h1' }])
      expect(store.upcoming.calvings).toEqual([{ id: 'c1' }])
      expect(store.upcoming.pregChecks).toEqual([{ id: 'p1' }])
      expect(store.upcoming.dryOffs).toEqual([{ id: 'd1' }])
      expect(store.upcoming.needsAttention).toEqual([{ id: 'n1', alert_type: 'heat' }])
    })

    it('handles missing keys gracefully', async () => {
      api.get.mockResolvedValue({ data: {} })

      const store = useBreedingEventsStore()
      await store.fetchUpcoming()

      expect(store.upcoming.heats).toEqual([])
      expect(store.upcoming.dryOffs).toEqual([])
      expect(store.upcoming.needsAttention).toEqual([])
    })
  })

  // Phase 20E Slice 7 — same cases as server/tests/breedingUpcoming.test.ts
  describe('offline upcoming (deriveUpcoming)', () => {
    const NOW = Date.parse('2026-12-15T10:00:00.000Z')
    const dateIn = (n: number) => new Date(NOW + n * 86400000).toISOString().slice(0, 10)
    const at = (n: number) => new Date(NOW + n * 86400000).toISOString()
    const cow = (id: string, status = 'active') => ({ id, tag_number: `T-${id}`, status })
    const ev = (id: string, animal_id: string, event_type: string, n: number, extra = {}) => ({
      id,
      animal_id,
      event_type,
      event_date: at(n),
      ...extra,
    })
    function alertsFor(result: any, animalId: string) {
      const out: string[] = []
      for (const key of ['heats', 'calvings', 'pregChecks', 'dryOffs']) {
        for (const r of result[key]) if (r.animal_id === animalId) out.push(`${key}:${r.id}`)
      }
      for (const r of result.needsAttention) {
        if (r.animal_id === animalId) out.push(`overdue-${r.alert_type}:${r.id}`)
      }
      return out.sort()
    }

    it('a lone insemination raises its alerts, with the animal’s tag', () => {
      const events = [
        ev('i', 'a', 'ai_insemination', -25, {
          expected_next_heat: dateIn(-4),
          expected_preg_check: dateIn(3),
          expected_calving: dateIn(258),
        }),
      ]
      const result = deriveUpcoming(events, [cow('a')], NOW)
      expect(alertsFor(result, 'a')).toEqual(['overdue-heat:i', 'pregChecks:i'])
      expect(result.needsAttention[0]).toMatchObject({ tag_number: 'T-a', is_overdue: true })
    })

    it('insemination + later positive check: calving (and dry-off) from the check only', () => {
      const events = [
        ev('i', 'a', 'ai_insemination', -25, {
          expected_next_heat: dateIn(-4),
          expected_preg_check: dateIn(3),
          expected_calving: dateIn(5),
          expected_dry_off: dateIn(2),
        }),
        ev('c', 'a', 'preg_check_positive', -1, {
          expected_calving: dateIn(10),
          expected_dry_off: dateIn(-3),
        }),
      ]
      expect(alertsFor(deriveUpcoming(events, [cow('a', 'pregnant')], NOW), 'a')).toEqual([
        'calvings:c',
        'overdue-dry_off:c',
      ])
    })

    it('insemination + later calving: no calving alert', () => {
      const events = [
        ev('i', 'a', 'ai_insemination', -286, { expected_calving: dateIn(-3) }),
        ev('k', 'a', 'calving', -2),
      ]
      expect(alertsFor(deriveUpcoming(events, [cow('a')], NOW), 'a')).toEqual([])
    })

    it('a later heat clears a preg-check alert but not a calving alert', () => {
      const events = [
        ev('i', 'a', 'ai_insemination', -30, {
          expected_preg_check: dateIn(-2),
          expected_calving: dateIn(8),
        }),
        ev('h', 'a', 'heat_observed', -1, { expected_next_heat: dateIn(20) }),
      ]
      expect(alertsFor(deriveUpcoming(events, [cow('a')], NOW), 'a')).toEqual(['calvings:i'])
    })

    it('dismissed events, dry-offs of animals not pregnant and uncached animals are left out', () => {
      const events = [
        ev('d', 'a', 'ai_insemination', -25, {
          expected_next_heat: dateIn(-4),
          dismissed_at: at(-1),
        }),
        ev('p', 'b', 'preg_check_positive', -100, { expected_dry_off: dateIn(3) }),
        ev('x', 'gone', 'ai_insemination', -25, { expected_next_heat: dateIn(-4) }),
      ]
      const result = deriveUpcoming(events, [cow('a'), cow('b', 'dry')], NOW)
      expect(alertsFor(result, 'a')).toEqual([])
      expect(alertsFor(result, 'b')).toEqual([])
      expect(alertsFor(result, 'gone')).toEqual([])
    })

    it('a later positive check without its own date does not wipe the calving alert', () => {
      const events = [
        ev('i', 'a', 'ai_insemination', -270, {
          expected_calving: dateIn(10),
          expected_dry_off: dateIn(-3),
        }),
        ev('c', 'a', 'preg_check_positive', -200),
      ]
      expect(alertsFor(deriveUpcoming(events, [cow('a', 'pregnant')], NOW), 'a')).toEqual([
        'calvings:i',
        'overdue-dry_off:i',
      ])
    })

    it('fetchUpcoming falls back to it when the request fails', async () => {
      api.get.mockRejectedValue(new Error('Network'))
      ;(db.breedingEvents.toArray as any).mockResolvedValueOnce([
        ev('i', 'a', 'ai_insemination', -25, {
          event_date: new Date(Date.now() - 25 * 86400000).toISOString(),
          expected_next_heat: new Date(Date.now() - 4 * 86400000).toISOString().slice(0, 10),
        }),
      ])
      ;(db.animals.toArray as any).mockResolvedValueOnce([cow('a')])
      const store = useBreedingEventsStore()
      await store.fetchUpcoming()
      expect(store.upcoming.needsAttention.map((r: any) => r.alert_type)).toEqual(['heat'])
    })
  })

  describe('offline lists use the farm date (South Africa), not the UTC date', () => {
    // 22:30Z on the 15th is 00:30 on the 16th for the farm
    const NIGHT = Date.parse('2026-12-15T22:30:00.000Z')
    const events = [
      {
        id: 'h16',
        animal_id: 'a',
        event_type: 'ai_insemination',
        event_date: '2026-11-25T08:00:00.000Z',
        expected_next_heat: '2026-12-16',
      },
      {
        id: 'h15',
        animal_id: 'b',
        event_type: 'ai_insemination',
        event_date: '2026-11-25T08:00:00.000Z',
        expected_next_heat: '2026-12-15',
      },
    ]
    const animals = [
      { id: 'a', tag_number: 'A', status: 'active', sex: 'female' },
      { id: 'b', tag_number: 'B', status: 'active', sex: 'female' },
    ]

    it('a heat due on the farm date is today; the day before is overdue', () => {
      const result = deriveUpcoming(events, animals, NIGHT)
      expect(result.heats.map((h) => h.id)).toEqual(['h16'])
      expect(result.needsAttention.map((h) => h.id)).toEqual(['h15'])
    })

    it('heifers ready: the window starts from the farm date', () => {
      // breeding age 15 months from dob 2025-09-16 = ~2026-12-16: ready within 30 days
      const heifer = {
        id: 'f',
        tag_number: 'F',
        status: 'active',
        sex: 'female',
        dob: '2025-09-17',
      }
      const result = deriveUpcoming([], [heifer], NIGHT)
      expect(result.heifersReady.map((h) => h.animal_id)).toEqual(['f'])
      const overrideCow = { ...heifer, id: 'g', life_phase_override: 'cow' }
      expect(deriveUpcoming([], [overrideCow], NIGHT).heifersReady).toEqual([])
    })
  })

  describe('offline muted flags', () => {
    const NOW = Date.parse('2026-12-15T10:00:00.000Z')
    const dateIn = (n: number) => new Date(NOW + n * 86400000).toISOString().slice(0, 10)
    const events = [
      {
        id: 'i',
        animal_id: 'a',
        event_type: 'ai_insemination',
        event_date: new Date(NOW - 25 * 86400000).toISOString(),
        expected_next_heat: dateIn(1),
        expected_calving: dateIn(8),
      },
    ]
    const animals = [{ id: 'a', tag_number: 'T-a', status: 'active', sex: 'female' }]

    it('marks only the muted animal and alert type', () => {
      const result = deriveUpcoming(events, animals, NOW, {
        mutes: [{ animal_id: 'a', event_type: 'heat' }],
      })
      expect(result.heats[0].muted).toBe(true)
      expect(result.calvings[0].muted).toBe(false)
    })

    it('an overdue item is muted by its own type or by "overdue"', () => {
      const overdue = [{ ...events[0], expected_next_heat: dateIn(-3) }]
      const own = deriveUpcoming(overdue, animals, NOW, {
        mutes: [{ animal_id: 'a', event_type: 'heat' }],
      })
      expect(own.needsAttention[0].muted).toBe(true)
      const general = deriveUpcoming(overdue, animals, NOW, {
        mutes: [{ animal_id: 'a', event_type: 'overdue' }],
      })
      expect(general.needsAttention[0].muted).toBe(true)
      expect(deriveUpcoming(overdue, animals, NOW).needsAttention[0].muted).toBe(false)
    })
  })

  describe('offline heifers ready to breed', () => {
    const dobMonthsAgo = (months: number) =>
      new Date(Date.now() - months * 30.44 * 86400000).toISOString().slice(0, 10)
    const heifer = (id: string, dob: string, extra = {}) => ({
      id,
      tag_number: id,
      status: 'active',
      sex: 'female',
      dob,
      ...extra,
    })

    it('lists an unserved heifer at breeding age, not one served, a cow or a young calf', () => {
      const animals = [
        heifer('ready', dobMonthsAgo(16)),
        heifer('served', dobMonthsAgo(16)),
        heifer('cow', dobMonthsAgo(40), { life_phase_override: 'cow' }),
        heifer('calf', dobMonthsAgo(6)),
        heifer('soon', dobMonthsAgo(14.5)),
      ]
      const events = [
        {
          id: 's',
          animal_id: 'served',
          event_type: 'ai_insemination',
          event_date: new Date().toISOString(),
        },
      ]
      const ids = deriveUpcoming(events, animals).heifersReady.map((h: any) => h.animal_id)
      expect(ids.sort()).toEqual(['ready', 'soon'])
    })

    it("uses the breed's own breeding age", () => {
      const animals = [heifer('early', dobMonthsAgo(14), { breed_type_id: 'b13' })]
      const withBreed = deriveUpcoming([], animals, Date.now(), {
        breedTypes: [{ id: 'b13', heifer_min_months: 13 }],
      })
      expect(withBreed.heifersReady).toHaveLength(1)
      const without = deriveUpcoming([], [heifer('early', dobMonthsAgo(10))])
      expect(without.heifersReady).toHaveLength(0)
    })
  })

  // ─── createEvent ────────────────────────────────────────────────────────

  describe('createEvent', () => {
    it('creates event and prepends to events list', async () => {
      const serverEvent = { ...EVENT_FIXTURE, id: 'server-id' }
      api.post.mockResolvedValue({ data: serverEvent })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })

      const store = useBreedingEventsStore()
      const result = await store.createEvent({
        animal_id: 'cow-1',
        event_type: 'ai_insemination',
        event_date: '2026-02-01',
      })

      expect(api.post).toHaveBeenCalledWith('/breeding-events', expect.any(Object), WRITE_CONFIG)
      expect(result).toEqual(serverEvent)
      expect(store.events[0]).toEqual(serverEvent)
    })

    it('stores locally and enqueues on offline error', async () => {
      api.post.mockRejectedValue(new Error('Network'))
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)

      const store = useBreedingEventsStore()
      const result = await store.createEvent({
        animal_id: 'cow-1',
        event_type: 'heat_observed',
        event_date: '2026-02-01',
      })

      expect(result).toBeDefined()
      expect(result.animal_id).toBe('cow-1')
      expect(store.events).toHaveLength(1)
    })

    it('a calving makes the cached heifer an active cow (offline too)', async () => {
      api.post.mockRejectedValue(new Error('Network'))
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)
      const heifer = {
        id: 'cow-1',
        sex: 'female',
        status: 'pregnant',
        life_phase_override: null,
        updated_at: '2026-01-01T00:00:00.000Z',
      }
      ;(db.animals.get as any).mockResolvedValueOnce(heifer)
      const animalsStore = useAnimalsStore()
      animalsStore.animals = [{ ...heifer }]

      await useBreedingEventsStore().createEvent({
        animal_id: 'cow-1',
        event_type: 'calving',
        event_date: '2026-02-01',
      })

      const expected = { ...heifer, status: 'active', life_phase_override: 'cow' }
      expect(db.animals.put).toHaveBeenCalledWith(expected)
      expect(animalsStore.animals[0]).toEqual(expected)
    })

    it('editing an event into a calving updates the cached animal too', async () => {
      const heifer = { id: 'cow-1', sex: 'female', status: 'pregnant', life_phase_override: null }
      ;(db.breedingEvents.get as any).mockResolvedValueOnce({ ...EVENT_FIXTURE })
      api.patch.mockResolvedValue({ data: { ...EVENT_FIXTURE, event_type: 'calving' } })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })
      ;(db.animals.get as any).mockResolvedValueOnce(heifer)
      ;(db.animals.put as any).mockClear()

      await useBreedingEventsStore().updateEvent('ev-1', { event_type: 'calving' })

      expect(db.animals.put).toHaveBeenCalledWith({
        ...heifer,
        status: 'active',
        life_phase_override: 'cow',
      })
    })

    it('a calving never makes a sheep a cow, and leaves a male alone', async () => {
      api.post.mockResolvedValue({ data: { ...EVENT_FIXTURE, event_type: 'calving' } })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })
      useSpeciesStore().all = [{ id: 'sp-sheep', code: 'sheep', config: {} }]
      const ewe = { id: 'cow-1', sex: 'female', species_id: 'sp-sheep', status: 'pregnant' }
      ;(db.animals.get as any)
        .mockResolvedValueOnce(ewe)
        .mockResolvedValueOnce({ id: 'cow-1', sex: 'male' })
      ;(db.animals.put as any).mockClear()

      const store = useBreedingEventsStore()
      await store.createEvent({
        animal_id: 'cow-1',
        event_type: 'calving',
        event_date: '2026-02-01',
      })
      await store.createEvent({
        animal_id: 'cow-1',
        event_type: 'calving',
        event_date: '2026-02-02',
      })

      // Status follows the server's transition; no cow phase for a sheep
      expect(db.animals.put).toHaveBeenCalledTimes(1)
      expect(db.animals.put).toHaveBeenCalledWith({ ...ewe, status: 'active' })
    })

    it('species list not loaded on a sheep farm: still no cow phase', async () => {
      api.post.mockResolvedValue({ data: { ...EVENT_FIXTURE, event_type: 'calving' } })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })
      useAuthStore().user = { id: 'u1', species_code: 'sheep' }
      const ewe = { id: 'cow-1', sex: 'female', species_id: 'sp-unloaded', status: 'pregnant' }
      ;(db.animals.get as any).mockResolvedValueOnce(ewe)
      ;(db.animals.put as any).mockClear()

      await useBreedingEventsStore().createEvent({
        animal_id: 'cow-1',
        event_type: 'calving',
        event_date: '2026-02-01',
      })

      expect(db.animals.put).toHaveBeenCalledWith({ ...ewe, status: 'active' })
    })

    it('an offline dry-off makes the cached cow dry (leaves the milk list)', async () => {
      api.post.mockRejectedValue(new Error('Network'))
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)
      const milking = { id: 'cow-1', sex: 'female', status: 'pregnant', life_phase_override: 'cow' }
      ;(db.animals.get as any).mockResolvedValueOnce(milking)
      ;(db.animals.put as any).mockClear()

      await useBreedingEventsStore().createEvent({
        animal_id: 'cow-1',
        event_type: 'dry_off',
        event_date: '2026-02-01',
      })

      expect(db.animals.put).toHaveBeenCalledWith({ ...milking, status: 'dry' })
    })

    it('events without a status change leave the cached animal alone', async () => {
      api.post.mockResolvedValue({ data: { ...EVENT_FIXTURE, event_type: 'heat_observed' } })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })
      ;(db.animals.get as any).mockClear()
      await useBreedingEventsStore().createEvent({
        animal_id: 'cow-1',
        event_type: 'heat_observed',
        event_date: '2026-02-01',
      })
      expect(db.animals.get).not.toHaveBeenCalled()
    })

    it('an insemination makes a cattle female on Auto a heifer, never a cow back', async () => {
      api.post.mockResolvedValue({ data: { ...EVENT_FIXTURE, event_type: 'ai_insemination' } })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })
      const young = { id: 'cow-1', sex: 'female', status: 'active' }
      const cow = { id: 'cow-1', sex: 'female', status: 'active', life_phase_override: 'cow' }
      ;(db.animals.get as any).mockResolvedValueOnce(young).mockResolvedValueOnce(cow)
      ;(db.animals.put as any).mockClear()

      const store = useBreedingEventsStore()
      const input = { animal_id: 'cow-1', event_type: 'ai_insemination', event_date: '2026-02-01' }
      await store.createEvent(input)
      await store.createEvent(input)

      expect(db.animals.put).toHaveBeenCalledTimes(1)
      expect(db.animals.put).toHaveBeenCalledWith({ ...young, life_phase_override: 'heifer' })
    })
  })

  // Phase 20E Slice 4 — same cases as server/tests/breedingBackfill.test.ts
  describe('status from backfilled events (applyEventLocally)', () => {
    function cachedEvents(events: any[]) {
      ;(db.breedingEvents.where as any).mockReturnValue({
        equals: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue(events) })),
      })
    }

    async function logOffline(animal: any, event_type: string, event_date: string) {
      api.post.mockRejectedValue(new Error('Network'))
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(true)
      ;(db.animals.get as any).mockResolvedValueOnce(animal)
      ;(db.animals.put as any).mockClear()
      await useBreedingEventsStore().createEvent({ animal_id: animal.id, event_type, event_date })
    }

    it('a backdated calving leaves a pregnant cow pregnant, but makes her a cow', async () => {
      const cow = { id: 'cow-1', sex: 'female', status: 'pregnant', life_phase_override: null }
      cachedEvents([
        {
          id: 'later',
          animal_id: 'cow-1',
          event_type: 'preg_check_positive',
          event_date: '2026-10-01T08:00:00.000Z',
        },
      ])
      await logOffline(cow, 'calving', '2026-01-15T08:00:00.000Z')
      expect(db.animals.put).toHaveBeenCalledWith({ ...cow, life_phase_override: 'cow' })
    })

    it('a calving on a dead animal leaves her dead', async () => {
      const dead = { id: 'cow-1', sex: 'female', status: 'dead', life_phase_override: 'cow' }
      cachedEvents([])
      await logOffline(dead, 'calving', '2026-12-01T08:00:00.000Z')
      expect(db.animals.put).not.toHaveBeenCalled()
    })

    it('the newest event still changes the status', async () => {
      const cow = { id: 'cow-1', sex: 'female', status: 'active', life_phase_override: 'cow' }
      cachedEvents([
        {
          id: 'older',
          animal_id: 'cow-1',
          event_type: 'calving',
          event_date: '2026-01-15T08:00:00.000Z',
        },
      ])
      await logOffline(cow, 'preg_check_positive', '2026-06-01T08:00:00.000Z')
      expect(db.animals.put).toHaveBeenCalledWith({ ...cow, status: 'pregnant' })
    })

    it('an event on the same date as the newest one applies', async () => {
      const cow = { id: 'cow-1', sex: 'female', status: 'pregnant', life_phase_override: 'cow' }
      cachedEvents([
        {
          id: 'same',
          animal_id: 'cow-1',
          event_type: 'preg_check_positive',
          event_date: '2026-06-01T08:00:00.000Z',
        },
      ])
      await logOffline(cow, 'abortion', '2026-06-01T08:00:00.000Z')
      expect(db.animals.put).toHaveBeenCalledWith({ ...cow, status: 'active' })
    })

    it('a later insemination (no status change) does not block', async () => {
      const cow = { id: 'cow-1', sex: 'female', status: 'active', life_phase_override: 'cow' }
      cachedEvents([
        {
          id: 'insem',
          animal_id: 'cow-1',
          event_type: 'ai_insemination',
          event_date: '2026-08-01T08:00:00.000Z',
        },
      ])
      await logOffline(cow, 'preg_check_positive', '2026-06-01T08:00:00.000Z')
      expect(db.animals.put).toHaveBeenCalledWith({ ...cow, status: 'pregnant' })
    })
  })

  // ─── updateEvent ────────────────────────────────────────────────────────

  describe('updateEvent', () => {
    it('updates event and replaces in events list', async () => {
      const updated = { ...EVENT_FIXTURE, notes: 'updated' }
      api.patch.mockResolvedValue({ data: updated })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })

      const { default: db } = await import('../db/indexedDB')
      ;(db.breedingEvents.get as any).mockResolvedValue(EVENT_FIXTURE)

      const store = useBreedingEventsStore()
      store.events = [EVENT_FIXTURE]
      const result = await store.updateEvent('ev-1', { notes: 'updated' })

      expect(api.patch).toHaveBeenCalledWith(
        '/breeding-events/ev-1',
        { notes: 'updated' },
        WRITE_CONFIG
      )
      expect(result.notes).toBe('updated')
      expect(store.events[0].notes).toBe('updated')
    })
  })

  // ─── dismissEvent ───────────────────────────────────────────────────────

  describe('dismissEvent', () => {
    it('dismisses event via API', async () => {
      const dismissed = { ...EVENT_FIXTURE, dismissed_at: '2026-02-01T00:00:00Z' }
      api.patch.mockResolvedValue({ data: dismissed })
      api.get.mockResolvedValue({
        data: { heats: [], calvings: [], pregChecks: [], dryOffs: [], needsAttention: [] },
      })

      const { default: db } = await import('../db/indexedDB')
      ;(db.breedingEvents.get as any).mockResolvedValue(EVENT_FIXTURE)

      const store = useBreedingEventsStore()
      store.events = [EVENT_FIXTURE]
      const result = await store.dismissEvent('ev-1', 'Already handled')

      expect(api.patch).toHaveBeenCalledWith(
        '/breeding-events/ev-1/dismiss',
        {
          reason: 'Already handled',
        },
        WRITE_CONFIG
      )
      expect(result.dismissed_at).toBeDefined()
    })
  })

  // ─── deleteEvent ────────────────────────────────────────────────────────

  describe('deleteEvent', () => {
    it('deletes event and removes from list', async () => {
      api.delete.mockResolvedValue({})

      const store = useBreedingEventsStore()
      store.events = [EVENT_FIXTURE, { ...EVENT_FIXTURE, id: 'ev-2' }]
      await store.deleteEvent('ev-1')

      expect(api.delete).toHaveBeenCalledWith('/breeding-events/ev-1', WRITE_CONFIG)
      expect(store.events).toHaveLength(1)
      expect(store.events[0].id).toBe('ev-2')
    })

    it('restores event on non-offline error', async () => {
      const err = new Error('Server error')
      api.delete.mockRejectedValue(err)
      const { isOfflineError } = await import('../services/syncManager')
      ;(isOfflineError as any).mockReturnValue(false)

      const store = useBreedingEventsStore()
      store.events = [EVENT_FIXTURE]

      await expect(store.deleteEvent('ev-1')).rejects.toThrow('Server error')
      expect(store.events).toHaveLength(1)
    })
  })

  // ─── computed helpers ───────────────────────────────────────────────────

  describe('upcomingCount', () => {
    it('sums all upcoming categories', async () => {
      const data = {
        heats: [{ id: '1' }, { id: '2' }],
        calvings: [{ id: '3' }],
        pregChecks: [],
        dryOffs: [{ id: '4' }],
        needsAttention: [{ id: '5' }],
      }
      api.get.mockResolvedValue({ data })

      const store = useBreedingEventsStore()
      await store.fetchUpcoming()

      expect(store.upcomingCount).toBe(5)
    })
  })

  describe('latestForCow', () => {
    it('returns the latest event for a cow', () => {
      const store = useBreedingEventsStore()
      store.events = [
        { ...EVENT_FIXTURE, id: 'ev-old', animal_id: 'cow-1', event_date: '2026-01-01' },
        { ...EVENT_FIXTURE, id: 'ev-new', animal_id: 'cow-1', event_date: '2026-02-15' },
        { ...EVENT_FIXTURE, id: 'ev-other', animal_id: 'cow-2', event_date: '2026-03-01' },
      ]

      const latest = store.latestForCow('cow-1')
      expect(latest.id).toBe('ev-new')
    })

    it('returns null when no events for cow', () => {
      const store = useBreedingEventsStore()
      store.events = []
      expect(store.latestForCow('cow-1')).toBeNull()
    })
  })

  describe('gestationPercent', () => {
    it('returns 0-100 progress', () => {
      const store = useBreedingEventsStore()
      // Far future calving date → low progress
      const pct = store.gestationPercent('2027-01-01', 283)
      expect(pct).toBeGreaterThanOrEqual(0)
      expect(pct).toBeLessThanOrEqual(100)
    })

    it('returns null when no expected calving', () => {
      const store = useBreedingEventsStore()
      expect(store.gestationPercent(null)).toBeNull()
    })
  })
})
