// Phase 26.2 review fixes for the herd (reviewer round 1: I4, M1, M3, M4, M5, M8). Real
// IndexedDB and sync queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAnimalsStore } from '../stores/animals'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, destroyListeners, replaceFromServer } from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const OLD = '2026-01-01T00:00:00.000Z'
const NEWER = '2026-12-18T07:00:00.000Z'
const animal = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  tag_number: id.toUpperCase(),
  name: id,
  sex: 'female',
  status: 'active',
  updated_at: OLD,
  ...extra,
})

/** The herd answer is applied once the whole herd is marked as saved on the phone. */
const herdApplied = () =>
  vi.waitFor(async () => expect(await db.syncMeta.get('herdSavedAt')).toBeDefined())

function defer<T = any>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => (resolve = res))
  return { promise, resolve }
}

beforeEach(async () => {
  vi.clearAllMocks()
  api.get.mockReset()
  api.get.mockImplementation(() => new Promise(() => {}))
  api.put.mockReset()
  api.delete.mockReset()
  connection.value = 'online'
  setActivePinia(createPinia())
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-12-17T10:00:00Z' })
})

afterEach(() => destroyListeners())

describe('I4: a herd load never deletes an animal the server listed', () => {
  it('her queued edit was pushed (and answered) while the read was out', async () => {
    await db.animals.bulkPut([animal('c1'), animal('c2')])
    await db.syncQueue.add({
      id: 'c1',
      entityType: 'animals',
      action: 'update',
      data: { name: 'edited' },
      attempts: 0,
      createdAt: 'x',
    })
    const answer = defer()
    api.get.mockImplementation(() => answer.promise)
    const store = useAnimalsStore()
    await store.fetchAll()
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20)) // the read took its queue snapshot

    // The push lands: no longer queued, the stored row is the server's (old updated_at)
    await db.syncQueue.clear()
    answer.resolve({ data: [animal('c1'), animal('c2')] })
    await herdApplied()

    expect((await db.animals.toArray()).map((a) => a.id).sort()).toEqual(['c1', 'c2'])
    expect(store.animals.map((a) => a.id).sort()).toEqual(['c1', 'c2'])
  })

  it('replaceFromServer reconciles against every listed id and writes only what is not skipped', async () => {
    await db.animals.bulkPut([animal('c1', { name: 'phone' }), animal('gone')])

    await replaceFromServer('animals', [animal('c1', { name: 'server' }), animal('c2')], NEWER, {
      skip: new Set(['c1']),
    })

    expect((await db.animals.get('c1'))?.name).toBe('phone')
    expect(await db.animals.get('c2')).toBeDefined()
    expect(await db.animals.get('gone')).toBeUndefined()
  })
})

describe('M3: a row saved here is not overwritten by an older answer while it is written', () => {
  it('replaceFromServer with onlyNewer keeps a newer phone row', async () => {
    await db.animals.put(animal('c1', { name: 'saved', updated_at: NEWER }))

    await replaceFromServer('animals', [animal('c1', { name: 'older' })], NEWER, {
      onlyNewer: true,
    })

    expect((await db.animals.get('c1'))?.name).toBe('saved')
  })
})

describe('M1: an answer that cannot be applied does not leave the spinner on', () => {
  it('a non-JSON answer (captive portal) ends loading', async () => {
    // An empty phone: the spinner only ends with the server's answer
    api.get.mockResolvedValue({ data: '<html>log in to the wifi</html>', headers: {} })
    const store = useAnimalsStore()

    await store.fetchAll()
    await vi.waitFor(() => expect(store.loading).toBe(false))

    expect(store.error).toBeNull()
  })
})

describe('M4: a herd read started while a delete runs does not bring the animal back', () => {
  it('marks the animal again when the delete finishes', async () => {
    await db.animals.bulkPut([animal('c1'), animal('c2')])
    const store = useAnimalsStore()
    api.get.mockResolvedValue({ data: [animal('c1'), animal('c2')], headers: {} })
    await store.fetchAll()
    await vi.waitFor(() => expect(store.loading).toBe(false))

    const deletion = defer()
    api.delete.mockImplementation(() => deletion.promise)
    const removing = store.remove('c1')
    const answer = defer()
    api.get.mockImplementation(() => answer.promise)
    await store.fetchAll() // the read starts after remove marked the animal
    deletion.resolve({ data: {} })
    await removing
    await db.syncMeta.delete('herdSavedAt')
    answer.resolve({ data: [animal('c1'), animal('c2')], headers: {} }) // read before the delete
    await herdApplied()

    expect(store.animals.map((a) => a.id)).toEqual(['c2'])
    expect(await db.animals.get('c1')).toBeUndefined()
  })
})

describe('M5: the detail answer keeps its joined parent names', () => {
  it('an answer with the same updated_at still replaces the phone copy', async () => {
    await db.animals.put(animal('a1'))
    api.get.mockResolvedValue({ data: animal('a1', { sire_name: 'Bull', dam_name: 'Cow' }) })

    await useAnimalsStore().fetchOne('a1')

    expect(await db.animals.get('a1')).toMatchObject({ sire_name: 'Bull', dam_name: 'Cow' })
  })
})

describe('M8: only the whole-herd download gets the longer limit', () => {
  it('full herd 15 s, a page 8 s', async () => {
    await db.animals.put(animal('c1'))
    const store = useAnimalsStore()

    await store.fetchAll()
    await store.fetchAll({ page: 1, limit: 20 })

    await vi.waitFor(() => expect(api.get).toHaveBeenCalledTimes(2))
    const configs = api.get.mock.calls.map((c: any[]) => c[1])
    expect(configs[0]).toMatchObject({ timeout: 15000 })
    expect(configs[1]).toMatchObject({ timeout: 8000 })
  })
})
