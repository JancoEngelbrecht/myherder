// Phase 26.3: a screen that only shows one animal gets her from the phone first; the
// server's copy follows. Real IndexedDB and sync queue, only the API is mocked.
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAnimalsStore } from '../stores/animals'
import { useAuthStore } from '../stores/auth'
import _api from '../services/api'
import type { MockedApi } from './helpers/mockedApi'
import db from '../db/indexedDB'
import { connection, enqueue, destroyListeners } from '../services/syncManager'

const api = _api as unknown as MockedApi

vi.mock('../services/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

const noAnswer = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })
const refused = (status: number) => Object.assign(new Error('refused'), { response: { status } })

function defer<T = any>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const OLD = '2026-03-01T05:00:00.000Z'
const NEWER = '2026-03-01T06:30:00.000Z'

const animal = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  tag_number: `T-${id}`,
  name: null,
  sex: 'female',
  status: 'active',
  updated_at: OLD,
  ...extra,
})

async function markPulled() {
  await db.syncMeta.put({ key: 'lastPullTimestamp', value: '2026-03-01T04:00:00Z' })
}

let store: ReturnType<typeof useAnimalsStore>

beforeEach(async () => {
  vi.clearAllMocks()
  for (const m of [api.get, api.post, api.put, api.patch, api.delete]) m.mockReset()
  api.get.mockImplementation(() => new Promise(() => {}))
  connection.value = 'online'
  setActivePinia(createPinia())
  store = useAnimalsStore()
  if (!db.isOpen()) await db.open()
  for (const t of db.tables) await t.clear()
})

afterEach(async () => {
  await new Promise((r) => setTimeout(r, 20))
  destroyListeners()
})

describe('animals.fetchForView', () => {
  it('resolves with the phone’s copy while the server has not answered', async () => {
    await db.animals.put(animal('a1'))

    const view = await store.fetchForView('a1')

    expect(view.state).toBe('found')
    expect(view.animal.tag_number).toBe('T-a1')
  })

  it('fills the sire, dam and breed names from the phone (display only)', async () => {
    await db.animals.bulkPut([
      animal('a1', { sire_id: 's1', dam_id: 'd1', breed_type_id: 'b1' }),
      animal('s1', { name: 'Max' }),
      animal('d1', { name: null }),
    ])
    await db.breedTypes.put({ id: 'b1', code: 'jersey', name: 'Jersey', is_active: true })
    const { useBreedTypesStore } = await import('../stores/breedTypes')
    useBreedTypesStore().types = [{ id: 'b1', code: 'jersey', name: 'Jersey' }] as any

    const { animal: a } = await store.fetchForView('a1')

    expect(a).toMatchObject({ sire_name: 'Max', dam_name: 'T-d1', breed_type_name: 'Jersey' })
    // Nothing joined is written back
    expect((await db.animals.get('a1')).sire_name).toBeUndefined()
  })

  it('the server’s copy follows through onLater and is stored', async () => {
    await db.animals.put(animal('a1'))
    const answer = defer()
    api.get.mockReturnValue(answer.promise)
    const later = vi.fn()

    await store.fetchForView('a1', later)
    answer.resolve({ data: animal('a1', { name: 'Daisy', updated_at: NEWER, sire_name: 'Max' }) })
    await vi.waitFor(() => expect(later).toHaveBeenCalled())

    expect(later.mock.calls[0][0]).toMatchObject({ state: 'found', animal: { name: 'Daisy' } })
    expect((await db.animals.get('a1')).name).toBe('Daisy')
    expect(api.get).toHaveBeenCalledWith('/animals/a1', { timeout: 8000 })
  })

  it('an animal changed on the phone meanwhile is not replaced by the older answer', async () => {
    await db.animals.put(animal('a1', { name: 'Mine' }))
    await enqueue('animals', 'update', 'a1', { name: 'Mine' })
    api.get.mockResolvedValue({ data: animal('a1', { name: 'Server', updated_at: NEWER }) })
    const later = vi.fn()

    await store.fetchForView('a1', later)
    await vi.waitFor(() => expect(later).toHaveBeenCalled())

    expect(later.mock.calls[0][0].animal.name).toBe('Mine')
    expect((await db.animals.get('a1')).name).toBe('Mine')
  })

  it('nothing on the phone: waits for the server and resolves with its animal', async () => {
    api.get.mockResolvedValue({ data: animal('a1') })

    const view = await store.fetchForView('a1')

    expect(view).toMatchObject({ state: 'found', animal: { id: 'a1' } })
  })

  it('weak signal: the phone’s copy and no request', async () => {
    connection.value = 'weak'
    await db.animals.put(animal('a1'))

    const view = await store.fetchForView('a1')
    await new Promise((r) => setTimeout(r, 10))

    expect(view.state).toBe('found')
    expect(api.get).not.toHaveBeenCalled()
  })

  it('a worker without can_manage_animals never asks the server for her', async () => {
    useAuthStore().user = { id: 'w', role: 'worker', permissions: ['can_log_breeding'] } as any
    await db.animals.put(animal('a1'))

    const view = await store.fetchForView('a1')
    await new Promise((r) => setTimeout(r, 10))

    expect(view.state).toBe('found')
    expect(api.get).not.toHaveBeenCalled()
  })

  it('deleted elsewhere (404): shown as not found after the phone’s copy', async () => {
    await db.animals.put(animal('a1'))
    api.get.mockRejectedValue(refused(404))
    const later = vi.fn()

    const view = await store.fetchForView('a1', later)
    await vi.waitFor(() => expect(later).toHaveBeenCalled())

    expect(view.state).toBe('found')
    expect(later.mock.calls[0][0]).toMatchObject({ state: 'notFound', animal: null })
  })

  it('404 for an animal whose creation is still unsent: the phone’s copy stays', async () => {
    await db.animals.put(animal('a1'))
    await enqueue('animals', 'create', 'a1', { id: 'a1', tag_number: 'T-a1' })
    api.get.mockRejectedValue(refused(404))
    const later = vi.fn()

    const view = await store.fetchForView('a1', later)
    await new Promise((r) => setTimeout(r, 30))

    expect(view.state).toBe('found')
    expect(later).not.toHaveBeenCalled()
  })

  it('404 and nothing on the phone: not found', async () => {
    api.get.mockRejectedValue(refused(404))
    expect((await store.fetchForView('a1')).state).toBe('notFound')
  })

  it('no animal on a phone that finished downloading: says so without waiting for signal (she may be new)', async () => {
    connection.value = 'weak'
    await markPulled()
    expect((await store.fetchForView('a1')).state).toBe('notOnPhone')
  })

  it('no animal, download unfinished, no answer: not on the phone yet', async () => {
    api.get.mockRejectedValue(noAnswer())
    expect((await store.fetchForView('a1')).state).toBe('notOnPhone')
  })

  it('a refusal other than 404 shows, beside the phone’s copy', async () => {
    await db.animals.put(animal('a1'))
    api.get.mockRejectedValue(refused(403))
    const later = vi.fn()

    await store.fetchForView('a1', later)
    await vi.waitFor(() => expect(later).toHaveBeenCalled())

    expect(later.mock.calls[0][0]).toMatchObject({ state: 'found', error: expect.any(String) })
    expect(later.mock.calls[0][0].animal.id).toBe('a1')
  })

  it('a deleted animal row on the phone is not shown', async () => {
    connection.value = 'weak'
    await markPulled()
    await db.animals.put(animal('a1', { deleted_at: OLD }))
    expect((await store.fetchForView('a1')).state).toBe('notFound')
  })
})
