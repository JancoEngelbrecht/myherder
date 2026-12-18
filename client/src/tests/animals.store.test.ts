import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { useAnimalsStore, computeLifePhase, computeIsReadyToBreed } from '../stores/animals'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { useAuthStore } from '../stores/auth'
import { destroyListeners, pendingCount, connection } from '../services/syncManager'

const api = _api as unknown as MockedApi

// Mock only the API layer — let real IndexedDB + syncManager run
vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    head: vi.fn(),
  },
}))

// Mock navigator.onLine
let _onLine = true
Object.defineProperty(navigator, 'onLine', { get: () => _onLine, configurable: true })

// ── Helpers ─────────────────────────────────────────────────────

async function clearAllTables() {
  for (const t of db.tables.map((t) => t.name)) {
    await db.table(t).clear()
  }
}

const ANIMAL_DATA = { tag_number: 'T-001', name: 'Bessie', status: 'active', sex: 'female' }
const SERVER_ANIMAL = {
  id: 'server-uuid',
  ...ANIMAL_DATA,
  updated_at: '2026-01-01T12:00:00Z',
  created_at: '2026-01-01T12:00:00Z',
}

// ── Setup / Teardown ────────────────────────────────────────────

beforeEach(async () => {
  vi.clearAllMocks()
  _onLine = true
  connection.value = 'online'
  pendingCount.value = 0
  if (!db.isOpen()) await db.open()
  await clearAllTables()
})

afterEach(() => {
  destroyListeners()
})

// ═══════════════════════════════════════════════════════════════
// Integration: create
// ═══════════════════════════════════════════════════════════════

describe('animalsStore.create — integration', () => {
  it('online success: animal in IndexedDB matches server version, syncQueue empty', async () => {
    api.post.mockResolvedValue({ data: SERVER_ANIMAL })

    const store = useAnimalsStore()
    const result = await store.create(ANIMAL_DATA)

    // Returns server animal
    expect(result.id).toBe('server-uuid')

    // IndexedDB has the server version (local UUID was replaced)
    const dbAnimal = await db.animals.get('server-uuid')
    expect(dbAnimal).toMatchObject({ name: 'Bessie' })

    // syncQueue is empty
    expect(await db.syncQueue.count()).toBe(0)

    // Store state has the server animal
    expect(store.animals[0].id).toBe('server-uuid')
  })

  it('offline: animal in IndexedDB with local UUID, syncQueue has create entry', async () => {
    _onLine = false
    api.post.mockRejectedValue(new Error('Network Error'))

    const store = useAnimalsStore()
    const result = await store.create(ANIMAL_DATA)

    // Returns a local animal with a UUID
    expect(result.id).toBeTruthy()
    expect(result.name).toBe('Bessie')

    // IndexedDB has the local version
    const dbAnimal = await db.animals.get(result.id)
    expect(dbAnimal).toBeTruthy()
    expect(dbAnimal.name).toBe('Bessie')

    // syncQueue has exactly 1 create entry
    const queue = await db.syncQueue.toArray()
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({
      entityType: 'animals',
      action: 'create',
      id: result.id,
    })

    // Store state has the local animal
    expect(store.animals[0].id).toBe(result.id)
  })

  it('API error (non-network): animal removed from IndexedDB, syncQueue empty, throws', async () => {
    const err = new Error('Validation failed')
    ;(err as any).response = { status: 422, data: { error: 'Invalid data' } }
    api.post.mockRejectedValue(err)

    const store = useAnimalsStore()
    await expect(store.create(ANIMAL_DATA)).rejects.toThrow('Validation failed')

    // IndexedDB should be clean (local animal was removed)
    const allAnimals = await db.animals.toArray()
    expect(allAnimals).toHaveLength(0)

    // syncQueue should be clean
    expect(await db.syncQueue.count()).toBe(0)
  })
})

// ═══════════════════════════════════════════════════════════════
// Integration: update
// ═══════════════════════════════════════════════════════════════

describe('animalsStore.update — integration', () => {
  const EXISTING_ANIMAL = { id: 'animal-1', ...ANIMAL_DATA, updated_at: '2026-01-01T00:00:00Z' }

  beforeEach(async () => {
    await db.animals.put(EXISTING_ANIMAL)
  })

  it('online success: animal in IndexedDB matches server version, syncQueue empty', async () => {
    const updatedServer = {
      ...EXISTING_ANIMAL,
      name: 'Bessie II',
      updated_at: '2026-01-01T12:00:00Z',
    }
    api.put.mockResolvedValue({ data: updatedServer })

    const store = useAnimalsStore()
    store.animals = [EXISTING_ANIMAL]
    const result = await store.update('animal-1', { name: 'Bessie II' })

    expect(result.name).toBe('Bessie II')

    const dbAnimal = await db.animals.get('animal-1')
    expect(dbAnimal.name).toBe('Bessie II')
    expect(dbAnimal.updated_at).toBe('2026-01-01T12:00:00Z')

    expect(await db.syncQueue.count()).toBe(0)
  })

  it('offline: animal in IndexedDB has local changes, syncQueue has update entry', async () => {
    _onLine = false
    api.put.mockRejectedValue(new Error('Network Error'))

    const store = useAnimalsStore()
    store.animals = [EXISTING_ANIMAL]
    const result = await store.update('animal-1', { name: 'Offline Edit' })

    expect(result.name).toBe('Offline Edit')

    const dbAnimal = await db.animals.get('animal-1')
    expect(dbAnimal.name).toBe('Offline Edit')

    const queue = await db.syncQueue.toArray()
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({
      entityType: 'animals',
      action: 'update',
      id: 'animal-1',
    })

    // Store state updated
    expect(store.animals[0].name).toBe('Offline Edit')
  })
})

// ═══════════════════════════════════════════════════════════════
// Integration: remove
// ═══════════════════════════════════════════════════════════════

describe('animalsStore.remove — integration', () => {
  const EXISTING_ANIMAL = { id: 'animal-1', ...ANIMAL_DATA }

  beforeEach(async () => {
    await db.animals.put(EXISTING_ANIMAL)
  })

  it('online success: animal removed from IndexedDB, syncQueue empty', async () => {
    api.delete.mockResolvedValue({})

    const store = useAnimalsStore()
    store.animals = [EXISTING_ANIMAL]
    await store.remove('animal-1')

    expect(await db.animals.get('animal-1')).toBeUndefined()
    expect(await db.syncQueue.count()).toBe(0)
    expect(store.animals).toHaveLength(0)
  })

  it('offline: syncQueue has delete entry, animal removed from store', async () => {
    _onLine = false
    api.delete.mockRejectedValue(new Error('Network Error'))

    const store = useAnimalsStore()
    store.animals = [EXISTING_ANIMAL]
    await store.remove('animal-1')

    const queue = await db.syncQueue.toArray()
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({
      entityType: 'animals',
      action: 'delete',
      id: 'animal-1',
    })

    expect(store.animals).toHaveLength(0)
  })

  it('API error (non-network): animal restored to store, syncQueue clean, throws', async () => {
    const err = new Error('Forbidden')
    ;(err as any).response = { status: 403, data: {} }
    api.delete.mockRejectedValue(err)

    const store = useAnimalsStore()
    store.animals = [EXISTING_ANIMAL]
    await expect(store.remove('animal-1')).rejects.toThrow('Forbidden')

    // Animal restored to store state
    expect(store.animals).toHaveLength(1)
    expect(store.animals[0].id).toBe('animal-1')

    // syncQueue clean
    expect(await db.syncQueue.count()).toBe(0)
  })
})

// ═══════════════════════════════════════════════════════════════
// Integration: fetchAll
// ═══════════════════════════════════════════════════════════════

describe('animalsStore.fetchAll — integration', () => {
  it('online: data mirrored to IndexedDB', async () => {
    const animalList = [
      { id: 'animal-1', name: 'Bessie' },
      { id: 'animal-2', name: 'Daisy' },
    ]
    api.get.mockResolvedValue({ data: animalList })

    const store = useAnimalsStore()
    await store.fetchAll()

    // Store state
    expect(store.animals).toHaveLength(2)
    // IndexedDB
    expect(await db.animals.get('animal-1')).toMatchObject({ name: 'Bessie' })
    expect(await db.animals.get('animal-2')).toMatchObject({ name: 'Daisy' })
  })

  it('offline: falls back to IndexedDB data', async () => {
    await db.animals.bulkPut([
      { id: 'animal-1', name: 'Cached Bessie' },
      { id: 'animal-2', name: 'Cached Daisy' },
    ])

    _onLine = false
    api.get.mockRejectedValue(new Error('Network Error'))

    const store = useAnimalsStore()
    await store.fetchAll()

    expect(store.animals).toHaveLength(2)
    expect(store.animals.find((a) => a.id === 'animal-1').name).toBe('Cached Bessie')
  })

  it('offline: applies status / exclude_status to the cached herd', async () => {
    await db.animals.bulkPut([
      { id: 'a1', status: 'active' },
      { id: 'a2', status: 'dead' },
    ])
    _onLine = false
    api.get.mockRejectedValue(new Error('Network Error'))
    const store = useAnimalsStore()

    await store.fetchAll({ page: 1, limit: 20, exclude_status: 'dead' })
    expect(store.animals.map((a) => a.id)).toEqual(['a1'])
    expect(store.fullHerd).toBe(false)

    await store.fetchAll({ page: 1, limit: 20, status: 'dead' })
    expect(store.animals.map((a) => a.id)).toEqual(['a2'])
  })

  // Phase 24: offline the herd list applies the same filters as the server
  it('offline: search, paging and total work like the server', async () => {
    await db.animals.bulkPut([
      { id: 'a1', tag_number: '1513', status: 'active', sex: 'female' },
      { id: 'a2', tag_number: '1313', status: 'dead', sex: 'female' },
      { id: 'a3', tag_number: '2013', name: 'Bessie', status: 'active', sex: 'female' },
      { id: 'a4', tag_number: '2222', status: 'active', sex: 'female' },
    ])
    _onLine = false
    api.get.mockRejectedValue(new Error('Network Error'))
    const store = useAnimalsStore()

    await store.fetchAll({ search: '13', page: 1, limit: 20, exclude_status: 'dead' })
    expect(store.animals.map((a) => a.id)).toEqual(['a1', 'a3'])
    expect(store.total).toBe(2)
    expect(store.fullHerd).toBe(false)

    await store.fetchAll({ search: '13', page: 2, limit: 1 })
    expect(store.animals.map((a) => a.id)).toEqual(['a1'])
    expect(store.total).toBe(3)
  })

  it('offline: filters it cannot apply are reported, cleared by an online load', async () => {
    await db.animals.put({ id: 'a1', tag_number: '1', status: 'active' })
    _onLine = false
    api.get.mockRejectedValue(new Error('Network Error'))
    const store = useAnimalsStore()

    await store.fetchAll({ page: 1, limit: 20, dim_min: 10 })
    expect(store.offlineSkippedFilters).toEqual(['dim_min'])

    _onLine = true
    api.get.mockResolvedValue({ data: [], headers: { 'x-total-count': '0' } })
    await store.fetchAll({ page: 1, limit: 20, dim_min: 10 })
    expect(store.offlineSkippedFilters).toEqual([])
  })

  it('filtered fetch does not mirror to IndexedDB', async () => {
    api.get.mockResolvedValue({
      data: [{ id: 'animal-1', name: 'Filtered' }],
      headers: { 'x-total-count': '1' },
    })

    const store = useAnimalsStore()
    await store.fetchAll({ status: 'active' })

    expect(store.animals).toHaveLength(1)
    // IndexedDB should be empty — filtered fetches don't cache
    expect(await db.animals.count()).toBe(0)
  })

  it('fullHerd is true after a full fetch, false after a paged one', async () => {
    const store = useAnimalsStore()
    api.get.mockResolvedValue({ data: [{ id: 'a1' }], headers: { 'x-total-count': '50' } })
    await store.fetchAll({ page: 1, limit: 20 })
    expect(store.fullHerd).toBe(false)

    api.get.mockResolvedValue({ data: [{ id: 'a1' }, { id: 'a2' }] })
    await store.fetchAll()
    expect(store.fullHerd).toBe(true)
  })

  // Phase 23: a full herd load is the whole herd, so animals the server no longer
  // has (deleted or merged elsewhere) must leave the phone too
  describe('full fetch replaces the cached herd', () => {
    const OLD = '2026-01-01T00:00:00.000Z'

    it('removes cached animals the server no longer returns', async () => {
      await db.animals.bulkPut([
        { id: 'a1', tag_number: '1', updated_at: OLD },
        { id: 'a2', tag_number: '2', updated_at: OLD },
        { id: 'gone', tag_number: '3', updated_at: OLD },
      ])
      api.get.mockResolvedValue({
        data: [
          { id: 'a1', tag_number: '1', updated_at: OLD },
          { id: 'a2', tag_number: '2', updated_at: OLD },
        ],
      })

      await useAnimalsStore().fetchAll()

      expect((await db.animals.toArray()).map((a) => a.id).sort()).toEqual(['a1', 'a2'])
    })

    it('keeps a missing animal that has unsent changes', async () => {
      await db.animals.put({ id: 'local', tag_number: 'NEW', updated_at: OLD })
      await db.syncQueue.add({
        id: 'local',
        entityType: 'animals',
        action: 'create',
        data: { id: 'local', tag_number: 'NEW' },
        attempts: 0,
        createdAt: OLD,
      })
      api.get.mockResolvedValue({ data: [] })

      await useAnimalsStore().fetchAll()

      expect(await db.animals.get('local')).toBeTruthy()
    })

    it('keeps a missing animal saved after the load started', async () => {
      await db.animals.put({ id: 'fresh', tag_number: 'F', updated_at: new Date().toISOString() })
      api.get.mockResolvedValue({ data: [] })

      await useAnimalsStore().fetchAll()

      expect(await db.animals.get('fresh')).toBeTruthy()
    })

    it('does not overwrite an animal with unsent local edits', async () => {
      await db.animals.put({ id: 'a1', name: 'Local edit', updated_at: OLD })
      await db.syncQueue.add({
        id: 'a1',
        entityType: 'animals',
        action: 'update',
        data: { name: 'Local edit' },
        attempts: 0,
        createdAt: OLD,
      })
      api.get.mockResolvedValue({ data: [{ id: 'a1', name: 'Server', updated_at: OLD }] })

      const store = useAnimalsStore()
      await store.fetchAll()

      expect((await db.animals.get('a1')).name).toBe('Local edit')
      // …and so does the screen: the phone's change is newer than the server's answer
      expect(store.animals[0].name).toBe('Local edit')
    })

    it('a filtered fetch never removes cached animals', async () => {
      await db.animals.put({ id: 'kept', updated_at: OLD })
      api.get.mockResolvedValue({ data: [], headers: { 'x-total-count': '0' } })

      await useAnimalsStore().fetchAll({ status: 'active' })

      expect(await db.animals.get('kept')).toBeTruthy()
    })

    it('a failing cache write still shows the server herd', async () => {
      const spy = vi.spyOn(db.animals, 'bulkPut').mockRejectedValueOnce(new Error('quota'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      api.get.mockResolvedValue({ data: [{ id: 'a1', updated_at: OLD }] })

      const store = useAnimalsStore()
      await store.fetchAll()

      expect(store.animals.map((a) => a.id)).toEqual(['a1'])
      expect(store.error).toBeNull()
      spy.mockRestore()
      warn.mockRestore()
    })
  })

  it('a slow full fetch does not overwrite a newer paged fetch', async () => {
    const store = useAnimalsStore()
    let resolveFull
    api.get.mockImplementationOnce(() => new Promise((r) => (resolveFull = r)))
    const full = store.fetchAll()
    await vi.waitFor(() => expect(resolveFull).toBeDefined())

    api.get.mockResolvedValueOnce({ data: [{ id: 'page-1' }], headers: { 'x-total-count': '50' } })
    await store.fetchAll({ page: 1, limit: 20 })

    resolveFull({ data: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] })
    await full

    expect(store.animals.map((a) => a.id)).toEqual(['page-1'])
    expect(store.fullHerd).toBe(false)
  })

  describe('phone first (default)', () => {
    const cached = [
      { id: 'c1', tag_number: '001', sex: 'female', status: 'active' },
      { id: 'c2', tag_number: '002', sex: 'female', status: 'dead' },
    ]
    // A finished download: the phone's herd is whole
    const markDownloaded = () =>
      db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-17T10:00:00Z' })

    it("shows the phone's herd before a slow server answers, then the server's herd", async () => {
      await db.animals.bulkPut(cached)
      await markDownloaded()
      const store = useAnimalsStore()
      store.animals = [{ id: 'page-1' }] // a leftover herd-list page
      let resolveFull
      api.get.mockImplementationOnce(() => new Promise((r) => (resolveFull = r)))
      const full = store.fetchAll()

      // The promise ends when the phone's herd is on screen, without the server's answer
      await full
      expect(store.fullHerd).toBe(true)
      expect(store.animals.map((a) => a.id)).toEqual(['c1', 'c2'])
      expect(store.loading).toBe(false)

      await vi.waitFor(() => expect(resolveFull).toBeDefined())
      resolveFull({ data: [{ id: 's1', tag_number: '001' }] })
      await vi.waitFor(() => expect(store.animals.map((a) => a.id)).toEqual(['s1']))
      expect(store.fullHerd).toBe(true)
    })

    it('a newer fetch started meanwhile wins over the cached and the server herd', async () => {
      await db.animals.bulkPut(cached)
      await markDownloaded()
      const store = useAnimalsStore()
      let resolveFull
      api.get.mockImplementationOnce(() => new Promise((r) => (resolveFull = r)))
      const full = store.fetchAll()
      await vi.waitFor(() => expect(resolveFull).toBeDefined())

      api.get.mockResolvedValueOnce({
        data: [{ id: 'page-1' }],
        headers: { 'x-total-count': '50' },
      })
      await store.fetchAll({ page: 1, limit: 20 })
      resolveFull({ data: [{ id: 's1' }] })
      await full
      await new Promise((r) => setTimeout(r, 20)) // let a late cache read land, if any

      expect(store.animals.map((a) => a.id)).toEqual(['page-1'])
      expect(store.fullHerd).toBe(false)
    })

    it('a phone whose first download was cut off waits for the server', async () => {
      await db.animals.bulkPut(cached) // part of the herd, no finished download
      const store = useAnimalsStore()
      store.animals = [{ id: 'page-1' }]
      let resolveFull
      api.get.mockImplementationOnce(() => new Promise((r) => (resolveFull = r)))
      const full = store.fetchAll()
      await new Promise((r) => setTimeout(r, 20))
      expect(store.fullHerd).toBe(false)

      resolveFull({ data: [{ id: 's1' }] })
      await full
      expect(store.animals.map((a) => a.id)).toEqual(['s1'])
    })

    it('a saved full herd load counts as a finished download', async () => {
      api.get.mockResolvedValueOnce({ data: cached })
      const store = useAnimalsStore()
      await store.fetchAll()
      expect((await db.syncMeta.get('herdSavedAt'))?.value).toBeTruthy()
      let resolveFull
      api.get.mockImplementationOnce(() => new Promise((r) => (resolveFull = r)))
      const full = store.fetchAll()
      store.animals = []
      await vi.waitFor(() => expect(store.animals.map((a) => a.id)).toEqual(['c1', 'c2']))
      resolveFull({ data: cached })
      await full
    })

    it('offline: the herd is marked partial only when the download never finished', async () => {
      await db.animals.bulkPut(cached)
      const offline = Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })
      api.get.mockRejectedValue(offline)
      const store = useAnimalsStore()
      _onLine = false
      connection.value = 'offline'
      await store.fetchAll()
      expect(store.animals).toHaveLength(2)
      expect(store.partialHerd).toBe(true)

      await markDownloaded()
      await store.fetchAll()
      expect(store.partialHerd).toBe(false)
    })

    it('an empty phone waits for the server', async () => {
      const store = useAnimalsStore()
      store.animals = [{ id: 'page-1' }]
      let resolveFull
      api.get.mockImplementationOnce(() => new Promise((r) => (resolveFull = r)))
      const full = store.fetchAll()
      await new Promise((r) => setTimeout(r, 20))
      expect(store.fullHerd).toBe(false)

      resolveFull({ data: [{ id: 's1' }] })
      await full
      expect(store.animals.map((a) => a.id)).toEqual(['s1'])
    })
  })
})

describe('animalsStore.findTagOwner', () => {
  beforeEach(async () => {
    await db.animals.bulkPut([
      { id: 'd1', tag_number: 'Tag-7', status: 'dead' },
      { id: 'x1', tag_number: 'GONE', status: 'active', deleted_at: '2026-12-01T00:00:00Z' },
    ])
  })

  it('finds a dead animal holding the tag, letter case and spaces ignored', async () => {
    const owner = await useAnimalsStore().findTagOwner('  tag-7 ')
    expect(owner).toMatchObject({ id: 'd1', status: 'dead' })
  })

  it('skips the animal being edited, deleted animals and an empty tag', async () => {
    const store = useAnimalsStore()
    expect(await store.findTagOwner('TAG-7', 'd1')).toBeNull()
    expect(await store.findTagOwner('gone')).toBeNull()
    expect(await store.findTagOwner('  ')).toBeNull()
  })
})

// ═══════════════════════════════════════════════════════════════
// Integration: fetchOne
// ═══════════════════════════════════════════════════════════════

describe('animalsStore.fetchOne — integration', () => {
  it('online: animal cached in IndexedDB', async () => {
    api.get.mockResolvedValue({ data: { id: 'animal-1', name: 'Bessie' } })

    const store = useAnimalsStore()
    const result = await store.fetchOne('animal-1')

    expect(result.name).toBe('Bessie')
    expect(await db.animals.get('animal-1')).toMatchObject({ name: 'Bessie' })
  })

  it('offline: returns from IndexedDB cache', async () => {
    await db.animals.put({ id: 'animal-1', name: 'Cached Bessie' })

    api.get.mockRejectedValue(new Error('Network Error'))

    const store = useAnimalsStore()
    const result = await store.fetchOne('animal-1')

    expect(result.name).toBe('Cached Bessie')
  })

  it('offline with no cache: throws', async () => {
    api.get.mockRejectedValue(new Error('Network Error'))

    const store = useAnimalsStore()
    await expect(store.fetchOne('nonexistent')).rejects.toThrow()
  })
})

// ═══════════════════════════════════════════════════════════════
// Pure unit tests: computeLifePhase + computeIsReadyToBreed
// ═══════════════════════════════════════════════════════════════

describe('computeLifePhase', () => {
  it('returns override if set', () => {
    expect(
      computeLifePhase({ sex: 'female', dob: '2020-01-01', life_phase_override: 'heifer' })
    ).toBe('heifer')
  })

  it('returns heifer/bull when no dob (a female is a cow only once she calved)', () => {
    expect(computeLifePhase({ sex: 'female' })).toBe('heifer')
    expect(computeLifePhase({ sex: 'male' })).toBe('bull')
  })

  it('returns calf for young animal', () => {
    const dob = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString() // 60 days
    expect(computeLifePhase({ sex: 'female', dob })).toBe('calf')
    expect(computeLifePhase({ sex: 'male', dob })).toBe('calf')
  })

  it('keeps a female a calf until the breeding age (default 15 months)', () => {
    const dob = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000).toISOString() // ~10 months
    expect(computeLifePhase({ sex: 'female', dob })).toBe('calf')
    expect(computeLifePhase({ sex: 'female', dob }, { heifer_min_months: 9 })).toBe('heifer')
    // calf_max_months is for bull calves only
    expect(computeLifePhase({ sex: 'female', dob }, { calf_max_months: 4 })).toBe('calf')
  })

  it('returns heifer for a mature female that never calved', () => {
    const dob = new Date(Date.now() - 600 * 24 * 60 * 60 * 1000).toISOString() // ~20 months
    expect(computeLifePhase({ sex: 'female', dob })).toBe('heifer')
  })

  it('returns cow once calving set the override, at any age', () => {
    const dob = new Date(Date.now() - 425 * 24 * 60 * 60 * 1000).toISOString() // ~14 months
    expect(computeLifePhase({ sex: 'female', dob, life_phase_override: 'cow' })).toBe('cow')
  })

  it('uses breed-specific thresholds when provided', () => {
    const dob = new Date(Date.now() - 240 * 24 * 60 * 60 * 1000).toISOString() // ~8 months
    const breedType = { calf_max_months: 10 }
    expect(computeLifePhase({ sex: 'female', dob }, breedType)).toBe('calf')
  })

  // ── Species-aware (3rd parameter) ──

  const SHEEP_PHASES = {
    female: [
      { code: 'lamb', maxMonths: 6 },
      { code: 'ewe', minMonths: 6 },
    ],
    male: [
      { code: 'lamb', maxMonths: 6 },
      { code: 'ram', minMonths: 6 },
    ],
  }

  const CATTLE_PHASES = {
    female: [
      { code: 'calf', maxMonths: 6 },
      { code: 'heifer', minMonths: 6 },
      { code: 'cow', minMonths: 15 },
    ],
    male: [
      { code: 'calf', maxMonths: 6 },
      { code: 'young_bull', minMonths: 6 },
      { code: 'bull', minMonths: 15 },
    ],
  }

  it('returns sheep lamb for young female with species config', () => {
    const dob = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString() // ~2 months
    expect(computeLifePhase({ sex: 'female', dob }, null, SHEEP_PHASES)).toBe('lamb')
  })

  it('returns sheep ewe for mature female with species config', () => {
    const dob = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000).toISOString() // ~10 months
    expect(computeLifePhase({ sex: 'female', dob }, null, SHEEP_PHASES)).toBe('ewe')
  })

  it('returns sheep lamb for young male with species config', () => {
    const dob = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString()
    expect(computeLifePhase({ sex: 'male', dob }, null, SHEEP_PHASES)).toBe('lamb')
  })

  it('returns sheep ram for mature male with species config', () => {
    const dob = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000).toISOString()
    expect(computeLifePhase({ sex: 'male', dob }, null, SHEEP_PHASES)).toBe('ram')
  })

  it('returns last phase (adult) when no dob with species config', () => {
    expect(computeLifePhase({ sex: 'female' }, null, SHEEP_PHASES)).toBe('ewe')
    expect(computeLifePhase({ sex: 'male' }, null, SHEEP_PHASES)).toBe('ram')
  })

  it('respects breed override in species path', () => {
    const dob = new Date(Date.now() - 240 * 24 * 60 * 60 * 1000).toISOString() // ~8 months
    const breedType = { calf_max_months: 10 }
    expect(computeLifePhase({ sex: 'female', dob }, breedType, SHEEP_PHASES)).toBe('lamb')
  })

  it('keeps a 10-month female a calf with species config until the breeding age', () => {
    const dob = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000).toISOString()
    expect(computeLifePhase({ sex: 'female', dob }, null, CATTLE_PHASES)).toBe('calf')
    const breed = { heifer_min_months: 9, calf_max_months: 12 }
    expect(computeLifePhase({ sex: 'female', dob }, breed, CATTLE_PHASES)).toBe('heifer')
    expect(computeLifePhase({ sex: 'male', dob }, breed, CATTLE_PHASES)).toBe('calf')
  })

  it('returns cattle heifer with species config for an uncalved 20-month female', () => {
    const dob = new Date(Date.now() - 600 * 24 * 60 * 60 * 1000).toISOString()
    expect(computeLifePhase({ sex: 'female', dob }, null, CATTLE_PHASES)).toBe('heifer')
    expect(computeLifePhase({ sex: 'female' }, null, CATTLE_PHASES)).toBe('heifer')
  })

  it('uses the breed bull age as the young bull → bull boundary in the species path', () => {
    const dob = new Date(Date.now() - 396 * 24 * 60 * 60 * 1000).toISOString() // ~13 months
    const breedType = { young_bull_min_months: 12 }
    expect(computeLifePhase({ sex: 'male', dob }, breedType, CATTLE_PHASES)).toBe('bull')
    expect(computeLifePhase({ sex: 'male', dob }, null, CATTLE_PHASES)).toBe('young_bull')
  })

  it('override still applies to species-aware path', () => {
    expect(
      computeLifePhase(
        { sex: 'female', dob: '2020-01-01', life_phase_override: 'lamb' },
        null,
        SHEEP_PHASES
      )
    ).toBe('lamb')
  })
})

describe('computeIsReadyToBreed', () => {
  it('sold or dead animals are never ready to breed', () => {
    expect(computeIsReadyToBreed({ sex: 'female', status: 'sold', dob: '2018-01-01' })).toBe(false)
    expect(computeIsReadyToBreed({ sex: 'female', status: 'dead', dob: '2018-01-01' })).toBe(false)
  })

  it('returns false for males', () => {
    expect(computeIsReadyToBreed({ sex: 'male', dob: '2020-01-01' })).toBe(false)
  })

  it('returns false for pregnant animals', () => {
    expect(computeIsReadyToBreed({ sex: 'female', dob: '2020-01-01', status: 'pregnant' })).toBe(
      false
    )
  })

  it('returns false when no dob, no calving and no phase set', () => {
    expect(computeIsReadyToBreed({ sex: 'female', status: 'active' })).toBe(false)
  })

  it('no dob: judged by days since calving when a calving is logged', () => {
    const day = 24 * 60 * 60 * 1000
    const old = new Date(Date.now() - 60 * day).toISOString()
    const recent = new Date(Date.now() - 20 * day).toISOString()
    expect(computeIsReadyToBreed({ sex: 'female', status: 'active' }, null, old)).toBe(true)
    expect(computeIsReadyToBreed({ sex: 'female', status: 'active' }, null, recent)).toBe(false)
  })

  it('no calving: phase set to cow/heifer/ewe counts as breeding age, with or without dob', () => {
    for (const phase of ['cow', 'heifer', 'ewe']) {
      expect(
        computeIsReadyToBreed({ sex: 'female', status: 'active', life_phase_override: phase })
      ).toBe(true)
    }
    const youngDob = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000).toISOString()
    expect(
      computeIsReadyToBreed({
        sex: 'female',
        status: 'active',
        dob: youngDob,
        life_phase_override: 'cow',
      })
    ).toBe(true)
    expect(
      computeIsReadyToBreed({ sex: 'female', status: 'active', life_phase_override: 'calf' })
    ).toBe(false)
  })

  it('a phase set by hand does not skip the waiting period after calving', () => {
    const recent = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString()
    expect(
      computeIsReadyToBreed(
        { sex: 'female', status: 'active', life_phase_override: 'cow' },
        null,
        recent
      )
    ).toBe(false)
  })

  it('returns true for heifer old enough', () => {
    const dob = new Date(Date.now() - 500 * 24 * 60 * 60 * 1000).toISOString() // ~16 months
    expect(computeIsReadyToBreed({ sex: 'female', dob, status: 'active' })).toBe(true)
  })

  it('returns false for heifer too young', () => {
    const dob = new Date(Date.now() - 300 * 24 * 60 * 60 * 1000).toISOString() // ~10 months
    expect(computeIsReadyToBreed({ sex: 'female', dob, status: 'active' })).toBe(false)
  })

  it('returns true when past voluntary waiting period after calving', () => {
    const dob = '2020-01-01'
    const lastCalving = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString() // 60 days ago
    expect(computeIsReadyToBreed({ sex: 'female', dob, status: 'active' }, null, lastCalving)).toBe(
      true
    )
  })

  it('returns false when within voluntary waiting period', () => {
    const dob = '2020-01-01'
    const lastCalving = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString() // 20 days ago
    expect(computeIsReadyToBreed({ sex: 'female', dob, status: 'active' }, null, lastCalving)).toBe(
      false
    )
  })
})

// ═══════════════════════════════════════════════════════════════
// Integration: batchCreate
// ═══════════════════════════════════════════════════════════════

describe('animalsStore.batchCreate', () => {
  it('happy path: calls POST /animals/batch, saves to IndexedDB, merges into store state', async () => {
    const created = [
      { id: 'batch-1', tag_number: 'B-001', sex: 'female', status: 'active' },
      { id: 'batch-2', tag_number: 'B-002', sex: 'female', status: 'active' },
    ]
    api.post.mockResolvedValue({ data: { animals: created, count: 2 } })

    const store = useAnimalsStore()
    store.animals = []
    const result = await store.batchCreate({
      defaults: { sex: 'female', status: 'active' },
      tags: ['B-001', 'B-002'],
    })

    // Returns server response
    expect(result.count).toBe(2)

    // API called with correct endpoint and payload
    expect(api.post).toHaveBeenCalledWith('/animals/batch', {
      defaults: { sex: 'female', status: 'active' },
      tags: ['B-001', 'B-002'],
    })

    // Animals added to store state
    expect(store.animals).toHaveLength(2)
    expect(store.animals.find((a) => a.id === 'batch-1')).toBeTruthy()

    // Animals persisted to IndexedDB (plain objects, no proxy)
    const db1 = await db.animals.get('batch-1')
    const db2 = await db.animals.get('batch-2')
    expect(db1).toMatchObject({ tag_number: 'B-001' })
    expect(db2).toMatchObject({ tag_number: 'B-002' })
  })

  it('API error: throws and leaves store state unchanged', async () => {
    const err = new Error('Conflict')
    ;(err as any).response = {
      status: 409,
      data: {
        error: { code: 'TAGS_EXIST', message: 'Tags already exist', details: ['B-001'] },
      },
    }
    api.post.mockRejectedValue(err)

    const store = useAnimalsStore()
    store.animals = []

    await expect(
      store.batchCreate({ defaults: { sex: 'female', status: 'active' }, tags: ['B-001'] })
    ).rejects.toThrow('Conflict')

    // State unchanged
    expect(store.animals).toHaveLength(0)
    expect(await db.animals.count()).toBe(0)
  })
})

// ═══════════════════════════════════════════════════════════════
// Integration: batchDelete
// ═══════════════════════════════════════════════════════════════

describe('animalsStore.batchDelete', () => {
  const ANIMALS = [
    { id: 'del-1', tag_number: 'D-001', sex: 'female', status: 'active' },
    { id: 'del-2', tag_number: 'D-002', sex: 'female', status: 'active' },
    { id: 'del-3', tag_number: 'D-003', sex: 'female', status: 'active' },
  ]

  beforeEach(async () => {
    await db.animals.bulkPut(ANIMALS)
  })

  it('happy path: removes selected IDs from store state and IndexedDB', async () => {
    api.post.mockResolvedValue({})

    const store = useAnimalsStore()
    store.animals = [...ANIMALS]

    await store.batchDelete(['del-1', 'del-2'])

    // API called with correct endpoint
    expect(api.post).toHaveBeenCalledWith('/animals/batch-delete', { ids: ['del-1', 'del-2'] })

    // Only del-3 remains in store
    expect(store.animals).toHaveLength(1)
    expect(store.animals[0].id).toBe('del-3')

    // Deleted animals gone from IndexedDB
    expect(await db.animals.get('del-1')).toBeUndefined()
    expect(await db.animals.get('del-2')).toBeUndefined()
    expect(await db.animals.get('del-3')).toMatchObject({ tag_number: 'D-003' })
  })

  it('API error: throws and leaves store state unchanged', async () => {
    const err = new Error('Forbidden')
    ;(err as any).response = { status: 403, data: {} }
    api.post.mockRejectedValue(err)

    const store = useAnimalsStore()
    store.animals = [...ANIMALS]

    await expect(store.batchDelete(['del-1'])).rejects.toThrow('Forbidden')

    // State is unchanged — API error thrown before filter runs
    expect(store.animals).toHaveLength(3)
  })
})

// ═══════════════════════════════════════════════════════════════
// Phase 26.2: the phone's herd first, the server's answer never reverts the phone
// ═══════════════════════════════════════════════════════════════

describe('animalsStore — saved data first', () => {
  const OLD = '2026-01-01T00:00:00.000Z'
  const herd = [
    { id: 'c1', tag_number: '001', name: 'One', sex: 'female', status: 'active', updated_at: OLD },
    { id: 'c2', tag_number: '002', name: 'Two', sex: 'female', status: 'active', updated_at: OLD },
  ]
  const markDownloaded = () =>
    db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-17T10:00:00Z' })
  const hang = () => {
    let release!: (v: unknown) => void
    api.get.mockImplementation(() => new Promise((r) => (release = r)))
    return {
      answer: async (v: unknown) => {
        await vi.waitFor(() => expect(release).toBeDefined())
        release(v)
      },
    }
  }

  it("the returned promise ends when the phone's herd is on screen, not when the server answers", async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    const server = hang()
    const store = useAnimalsStore()

    await store.fetchAll()

    expect(store.animals.map((a) => a.id)).toEqual(['c1', 'c2'])
    expect(store.fullHerd).toBe(true)
    expect(store.loading).toBe(false)
    await server.answer({ data: [herd[0]] })
    await vi.waitFor(() => expect(store.animals.map((a) => a.id)).toEqual(['c1']))
  })

  it("a filtered list shows the phone's page at once; the server's page replaces it, with no spinner in between", async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    const server = hang()
    const store = useAnimalsStore()
    const loadingSeen: boolean[] = []

    await store.fetchAll({ page: 1, limit: 20, status: 'active' })
    loadingSeen.push(store.loading)
    expect(store.animals.map((a) => a.id)).toEqual(['c1', 'c2'])
    expect(store.fullHerd).toBe(false)

    await server.answer({ data: [herd[1]], headers: { 'x-total-count': '7' } })
    await vi.waitFor(() => expect(store.total).toBe(7))
    loadingSeen.push(store.loading)
    expect(store.animals.map((a) => a.id)).toEqual(['c2'])
    expect(loadingSeen).toEqual([false, false])
  })

  it('a filter only the server can apply waits for the server while online', async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    const server = hang()
    const store = useAnimalsStore()
    store.animals = [{ id: 'old-page' }]

    const done = store.fetchAll({ page: 1, limit: 20, dim_min: 10 })
    await new Promise((r) => setTimeout(r, 20))
    expect(store.loading).toBe(true)
    expect(store.animals.map((a) => a.id)).toEqual(['old-page'])

    await server.answer({ data: [herd[0]], headers: { 'x-total-count': '1' } })
    await done
    expect(store.animals.map((a) => a.id)).toEqual(['c1'])
  })

  it("not online: the phone's herd, no request", async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    connection.value = 'weak'
    const store = useAnimalsStore()

    await store.fetchAll()

    expect(api.get).not.toHaveBeenCalled()
    expect(store.animals).toHaveLength(2)
    expect(store.partialHerd).toBe(false)
  })

  it('not online with an empty phone: still tries the server', async () => {
    connection.value = 'weak'
    api.get.mockResolvedValue({ data: [herd[0]] })
    const store = useAnimalsStore()

    await store.fetchAll()

    expect(api.get).toHaveBeenCalledTimes(1)
    expect(store.animals.map((a) => a.id)).toEqual(['c1'])
  })

  it('a late answer does not revert an animal saved here while the request was out (screen and IndexedDB)', async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    const server = hang()
    const store = useAnimalsStore()
    await store.fetchAll()

    api.put.mockResolvedValue({
      data: { ...herd[0], name: 'Renamed', updated_at: '2026-12-18T07:00:00Z' },
    })
    await store.update('c1', { name: 'Renamed' })
    await server.answer({ data: herd }) // read before the save

    await vi.waitFor(() => expect(store.loading).toBe(false))
    await new Promise((r) => setTimeout(r, 20))
    expect(store.animals.find((a) => a.id === 'c1')?.name).toBe('Renamed')
    expect((await db.animals.get('c1'))?.name).toBe('Renamed')
  })

  it('a late answer does not bring back an animal deleted here, nor drop one created here', async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    const server = hang()
    const store = useAnimalsStore()
    await store.fetchAll()

    api.delete.mockResolvedValue({ data: {} })
    await store.remove('c2')
    api.post.mockResolvedValue({
      data: { id: 'n1', tag_number: '003', updated_at: new Date().toISOString() },
    })
    await store.create({ tag_number: '003' })
    await server.answer({ data: herd }) // knows neither

    await new Promise((r) => setTimeout(r, 50))
    expect(store.animals.map((a) => a.id).sort()).toEqual(['c1', 'n1'])
    expect((await db.animals.toArray()).map((a) => a.id).sort()).toEqual(['c1', 'n1'])
  })

  it('an animal created offline (queued) is kept when the server does not list it yet', async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    connection.value = 'weak'
    api.get.mockResolvedValue({ data: herd })
    const store = useAnimalsStore()
    await store.create({ tag_number: '009' }) // queued at once
    connection.value = 'online'

    await store.fetchAll()
    await vi.waitFor(() => expect(store.animals).toHaveLength(3))
    await new Promise((r) => setTimeout(r, 30))

    expect(store.animals.some((a) => a.tag_number === '009')).toBe(true)
    expect((await db.animals.toArray()).some((a) => a.tag_number === '009')).toBe(true)
  })

  it("a queued animal edit keeps the phone's version on screen when the server answers", async () => {
    await db.animals.bulkPut(herd)
    await markDownloaded()
    await db.animals.put({ ...herd[0], name: 'Phone edit' })
    await db.syncQueue.add({
      id: 'c1',
      entityType: 'animals',
      action: 'update',
      data: { name: 'Phone edit' },
      attempts: 0,
      createdAt: OLD,
    })
    api.get.mockResolvedValue({ data: herd })
    const store = useAnimalsStore()

    await store.fetchAll()
    await vi.waitFor(() => expect(store.loading).toBe(false))
    await new Promise((r) => setTimeout(r, 30))

    expect(store.animals.find((a) => a.id === 'c1')?.name).toBe('Phone edit')
    expect((await db.animals.get('c1'))?.name).toBe('Phone edit')
  })
})

describe('animalsStore.fetchOne — saved data first', () => {
  it('online: asks the server with the short timeout', async () => {
    api.get.mockResolvedValue({ data: { id: 'a1', name: 'Server' } })
    await useAnimalsStore().fetchOne('a1')
    expect(api.get).toHaveBeenCalledWith('/animals/a1', { timeout: 8000 })
  })

  it("not online: the phone's copy at once, no request", async () => {
    await db.animals.put({ id: 'a1', name: 'Phone' })
    connection.value = 'weak'
    const result = await useAnimalsStore().fetchOne('a1')
    expect(result.name).toBe('Phone')
    expect(api.get).not.toHaveBeenCalled()
  })

  it('not online and not on the phone: the server is tried', async () => {
    connection.value = 'weak'
    api.get.mockResolvedValue({ data: { id: 'a1', name: 'Server' } })
    expect((await useAnimalsStore().fetchOne('a1')).name).toBe('Server')
  })

  it("an animal with unsent changes is not replaced by the server's copy", async () => {
    await db.animals.put({ id: 'a1', name: 'Phone edit', updated_at: '2026-01-01T00:00:00Z' })
    await db.syncQueue.add({
      id: 'a1',
      entityType: 'animals',
      action: 'update',
      data: { name: 'Phone edit' },
      attempts: 0,
      createdAt: 'x',
    })
    api.get.mockResolvedValue({
      data: { id: 'a1', name: 'Server', updated_at: '2026-02-01T00:00:00Z' },
    })

    const result = await useAnimalsStore().fetchOne('a1')

    expect(result.name).toBe('Phone edit')
    expect((await db.animals.get('a1'))?.name).toBe('Phone edit')
  })

  it('a copy saved here while the request was out is not replaced by the older answer', async () => {
    await db.animals.put({ id: 'a1', name: 'Old', updated_at: '2026-01-01T00:00:00Z' })
    let release!: (v: unknown) => void
    api.get.mockImplementation(() => new Promise((r) => (release = r)))
    const store = useAnimalsStore()

    const reading = store.fetchOne('a1')
    await vi.waitFor(() => expect(release).toBeDefined())
    api.put.mockResolvedValue({
      data: { id: 'a1', name: 'Saved', updated_at: '2026-12-18T07:00:00Z' },
    })
    await store.update('a1', { name: 'Saved' })
    release({ data: { id: 'a1', name: 'Old', updated_at: '2026-01-01T00:00:00Z' } })

    expect((await reading).name).toBe('Saved')
    expect((await db.animals.get('a1'))?.name).toBe('Saved')
  })
})

// A worker without can_manage_animals: the server refuses the herd, sync delivers it
describe('animalsStore — a worker who may not ask the server for animals', () => {
  const COW = { id: 'c1', tag_number: '001', name: 'One', sex: 'female', status: 'active' }
  const loginAs = (role: string, permissions: string[]) => {
    useAuthStore().user = { id: 'u1', username: 'w', role, permissions } as any
  }

  it('the herd and one animal come from the phone, without a request', async () => {
    loginAs('worker', ['can_record_milk'])
    await db.animals.put(COW as any)
    await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-01T00:00:00.000Z' })

    const store = useAnimalsStore()
    await store.fetchAll()

    expect(store.animals.map((a) => a.id)).toEqual(['c1'])
    expect(store.fullHerd).toBe(true)
    expect(store.partialHerd).toBe(false)
    expect(store.error).toBeNull()
    expect(await store.fetchOne('c1')).toMatchObject({ tag_number: '001' })
    expect(api.get).not.toHaveBeenCalled()
  })

  it('before the first sync finished it says animals may be missing, not "no permission"', async () => {
    loginAs('worker', ['can_record_milk'])
    const store = useAnimalsStore()
    await store.fetchAll()

    expect(store.partialHerd).toBe(true)
    expect(store.error).toBeNull()
    expect(store.loading).toBe(false)
    expect(api.get).not.toHaveBeenCalled()
  })

  it.each([
    ['worker', ['can_manage_animals']],
    ['admin', []],
  ])('%s with access still asks the server', async (role, permissions) => {
    loginAs(role, permissions)
    api.get.mockResolvedValue({ data: [COW] })
    await useAnimalsStore().fetchAll()
    expect(api.get).toHaveBeenCalledTimes(1)
  })
})
